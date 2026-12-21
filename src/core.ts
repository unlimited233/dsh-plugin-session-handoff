/**
 * Pure values and presentation helpers for Session Handoff.
 *
 * This module has no DSH service dependencies: it validates and redacts the
 * handoff payload, renders the Markdown/JSON artifacts and the clean-session
 * prompt, extracts bounded transcript pages, and recognizes handoff markers.
 */

import { randomBytes } from 'node:crypto'
import type { ModelSelection } from './host-types.js'

/* -------------------------------------------------------------------------- */
/* Configuration and limits                                                    */
/* -------------------------------------------------------------------------- */

export interface HandoffConfig {
  handoffDir: string
  maxDepth: number
  maxReadChars: number
  maxReadLines: number
  writeGitignore: boolean
}

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = {
  handoffDir: '.dsh/handoffs',
  maxDepth: 10,
  maxReadChars: 6000,
  maxReadLines: 80,
  writeGitignore: true,
}

export interface RawHandoffConfig {
  handoffDir?: unknown
  maxDepth?: unknown
  maxReadChars?: unknown
  maxReadLines?: unknown
  writeGitignore?: unknown
}

/** Validate Loader-supplied values again so direct callers get the same bounds. */
export function resolveHandoffConfig(raw: RawHandoffConfig = {}): HandoffConfig {
  const handoffDir = raw.handoffDir ?? DEFAULT_HANDOFF_CONFIG.handoffDir
  if (typeof handoffDir !== 'string' || handoffDir.trim().length === 0 || /[\0\r\n]/.test(handoffDir)) {
    throw new Error('session-handoff: handoffDir must be a non-empty single-line string')
  }
  const readInteger = (name: 'maxDepth' | 'maxReadChars' | 'maxReadLines', min: number, max: number): number => {
    const value = raw[name] ?? DEFAULT_HANDOFF_CONFIG[name]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`session-handoff: ${name} must be an integer from ${min} through ${max}`)
    }
    return value
  }
  const writeGitignore = raw.writeGitignore ?? DEFAULT_HANDOFF_CONFIG.writeGitignore
  if (typeof writeGitignore !== 'boolean') {
    throw new Error('session-handoff: writeGitignore must be a boolean')
  }
  return {
    handoffDir: handoffDir.trim(),
    maxDepth: readInteger('maxDepth', 1, 100),
    maxReadChars: readInteger('maxReadChars', 1000, 8000),
    maxReadLines: readInteger('maxReadLines', 1, 200),
    writeGitignore,
  }
}

export const INPUT_LIMITS = {
  titleChars: 300,
  goalChars: 4000,
  listItems: 60,
  listItemChars: 3000,
  keyFileItems: 80,
  keyFileChars: 1200,
  agentItems: 30,
  agentFieldChars: 1000,
  modelChars: 200,
  totalJsonChars: 256 * 1024,
} as const

export const READ_LIMITS = {
  defaultTailLines: 300,
  maxTailLines: 5000,
  defaultLimit: 20,
  maxLineChars: 700,
  maxSearchTextChars: 8000,
  maxKeywordChars: 200,
  maxSessionIdChars: 200,
} as const

/* -------------------------------------------------------------------------- */
/* Secret redaction                                                            */
/* -------------------------------------------------------------------------- */

export interface RedactionResult {
  readonly text: string
  readonly count: number
}

const SECRET_KEY_NAMES = new Set([
  'password', 'passwd', 'pwd', 'secret', 'api_key', 'apikey', 'access_key',
  'secret_key', 'private_key', 'client_secret', 'access_token', 'refresh_token',
  'auth_token', 'id_token', 'authorization', 'credential', 'credentials',
  'x-api-key', 'cookie', 'set-cookie', '密码', '令牌', '密钥', '口令',
])

const STRONG_SECRET_KEY_NAMES = new Set([
  'password', 'passwd', 'pwd', 'secret', 'api_key', 'apikey', 'access_key',
  'secret_key', 'private_key', 'client_secret', 'access_token', 'refresh_token',
  'auth_token', 'id_token', 'authorization', 'credential', 'credentials',
  'x-api-key', 'cookie', 'set-cookie', '密码', '令牌', '密钥', '口令',
])

const TOKEN_PREFIX_RE = /\b(?:sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g

/**
 * Redact text that looks like credentials before it is saved or returned.
 *
 * The rules cover private keys, common provider token shapes, auth headers,
 * env-style secrets and key/value assignments in text/JSON/YAML. This is
 * deliberately conservative: it may mask prose such as `token: abc12345`.
 */
export function redactSecrets(input: string): RedactionResult {
  let text = input
  let count = 0
  const apply = (pattern: RegExp, replace: (...args: any[]) => string): void => {
    text = text.replace(pattern, (...args: any[]) => {
      const replacement = replace(...args)
      if (replacement !== args[0]) count += 1
      return replacement
    })
  }

  apply(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => '[REDACTED PRIVATE KEY]')
  apply(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => '[REDACTED JWT]')
  apply(TOKEN_PREFIX_RE, () => '[REDACTED TOKEN]')

  // Authorization/Cookie header or JSON field value. Quoted JSON values end at
  // their closing quote; an unquoted header value consumes the rest of the line.
  apply(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi, (_match, prefix: string) => `${prefix}[REDACTED]`)

  // Environment-assignment style, including names such as DEEPSEEK_API_KEY.
  apply(/\b([A-Z][A-Z0-9_]*(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_PRIVATE_KEY|_ACCESS_KEY))\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s#\r\n]+)/g, (match: string, key: string) => {
    if (/\[REDACTED/i.test(match.slice(key.length))) return match
    return `${key}=[REDACTED]`
  })

  // Generic key: value / key=value assignments. Quoted values are always
  // masked; bare values of strong keys are masked as well. A weak "token"
  // value needs to look non-numeric and long enough to be a credential.
  apply(
    /((?:\b(?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|secret|token|authorization|credential|credentials|x-api-key)\b|密码|令牌|密钥|口令)\s*["']?\s*[:=：]\s*)(?:"([^"\r\n]{1,4096})"|'([^'\r\n]{1,4096})'|([^\s,;，；}\]\r\n]{1,4096}))/gi,
    (match: string, prefix: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const value = doubleQuoted ?? singleQuoted ?? bare ?? ''
      if (/\[REDACTED/i.test(value)) return match
      const key = prefix.replace(/["'\s:=：]/g, '').toLowerCase()
      const strong = STRONG_SECRET_KEY_NAMES.has(key)
      const quoted = doubleQuoted !== undefined || singleQuoted !== undefined
      const weakLooksSecret = value.length >= 8 && !/^\d+$/.test(value) && /[A-Za-z_\-./+=]/.test(value)
      if (!strong && !quoted && !weakLooksSecret) return match
      if (!strong && !quoted && value.length < 8) return match
      return `${prefix}[REDACTED]`
    },
  )

  // Remaining bare auth schemes outside a header.
  apply(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, (_match, scheme: string) => `${scheme} [REDACTED]`)

  // URL userinfo: scheme://user:password@host
  apply(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, (_match, scheme: string) => `${scheme}[REDACTED]@`)

  return { text, count }
}

/** Strip control characters while keeping ordinary line breaks and tabs. */
export function stripUnsafeControls(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
}

/** Collapse all whitespace (including newlines) into single spaces. */
export function oneLine(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

/** Clip by UTF-16 length and make the omission visible. */
export function clipText(input: string, maxChars: number, suffix = ' …'): string {
  if (input.length <= maxChars) return input
  if (maxChars <= suffix.length) return suffix.slice(0, Math.max(0, maxChars))
  return input.slice(0, maxChars - suffix.length) + suffix
}

function safeSegment(input: string, maxChars: number): string {
  const cleaned = input.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[.]+/, '_')
  return clipText(cleaned || 'session', maxChars, '').replace(/[._-]+$/g, '') || 'session'
}

function utcStamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, '')
}

/** A sortable, filesystem-safe handoff id carrying a timestamp and source id. */
export function createHandoffId(previousSessionId: string, now: Date, suffix?: string): string {
  const tail = suffix ?? randomBytes(3).toString('hex')
  return `${utcStamp(now)}-${safeSegment(previousSessionId, 80)}-${safeSegment(tail, 12)}`
}

/* -------------------------------------------------------------------------- */
/* Handoff input                                                               */
/* -------------------------------------------------------------------------- */

export interface AgentSnapshot {
  name: string
  role: string
  workspaceOrBranch: string
  status: string
  summary: string
  nextAction: string
  completionCriteria: string
}

export interface SessionHandoffArgs {
  title: string
  goal: string
  completed: readonly string[]
  pending: readonly string[]
  decisions_and_constraints?: readonly string[]
  pitfalls?: readonly string[]
  key_files?: readonly string[]
  agents_snapshot?: readonly AgentSnapshot[]
  model?: string
  archive_previous?: boolean
  auto_start?: boolean
}

export interface NormalizedHandoff {
  title: string
  goal: string
  completed: string[]
  pending: string[]
  decisions_and_constraints: string[]
  pitfalls: string[]
  key_files: string[]
  agents_snapshot: AgentSnapshot[]
  model: string | null
  archive_previous: boolean
  auto_start: boolean
  redactions: number
}

export class HandoffInputError extends Error {
  readonly violations: readonly string[]

  constructor(violations: readonly string[]) {
    super(`invalid session_handoff arguments: ${violations.join('; ')}`)
    this.name = 'HandoffInputError'
    this.violations = violations
  }
}

function validateString(value: unknown, label: string, maxChars: number, violations: string[], redactions: { count: number }): string | null {
  if (typeof value !== 'string') {
    violations.push(`${label} must be a string`)
    return null
  }
  const redacted = redactSecrets(stripUnsafeControls(value))
  redactions.count += redacted.count
  const result = redacted.text.trim()
  if (result.length === 0) {
    violations.push(`${label} must not be empty`)
    return null
  }
  if (result.length > maxChars) {
    violations.push(`${label} must be at most ${maxChars} characters (got ${result.length})`)
    return null
  }
  return result
}

function normalizeList(
  value: unknown,
  label: string,
  options: { required: boolean; maxItems: number; maxItemChars: number; minItems?: number; oneLineItems?: boolean },
  violations: string[],
  redactions: { count: number },
): string[] {
  if (value === undefined) {
    if (options.required) violations.push(`${label} is required`)
    return []
  }
  if (!Array.isArray(value)) {
    violations.push(`${label} must be an array of strings`)
    return []
  }
  const result: string[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      violations.push(`${label}[${index}] must be a string`)
      continue
    }
    const stripped = stripUnsafeControls(entry)
    const sanitized = redactSecrets(stripped)
    redactions.count += sanitized.count
    const text = options.oneLineItems ? oneLine(sanitized.text) : sanitized.text.trim()
    if (text.length === 0) continue
    if (text.length > options.maxItemChars) {
      violations.push(`${label}[${index}] must be at most ${options.maxItemChars} characters (got ${text.length})`)
      continue
    }
    result.push(text)
  }
  if (result.length > options.maxItems) {
    violations.push(`${label} must contain at most ${options.maxItems} items (got ${result.length})`)
  }
  if (options.minItems !== undefined && result.length < options.minItems) {
    violations.push(`${label} must contain at least ${options.minItems} non-empty item`)
  }
  return result
}

/**
 * Validate, redact and normalize a model tool call.
 *
 * The task's required fields are enforced here as well as by the model schema;
 * redacted values are what get written, returned and counted.
 */
export function normalizeHandoffInput(raw: SessionHandoffArgs): NormalizedHandoff {
  const violations: string[] = []
  const redactions = { count: 0 }

  const title = validateString(raw.title, 'title', INPUT_LIMITS.titleChars, violations, redactions) ?? ''
  const goal = validateString(raw.goal, 'goal', INPUT_LIMITS.goalChars, violations, redactions) ?? ''

  const completed = normalizeList(raw.completed, 'completed', {
    required: true, maxItems: INPUT_LIMITS.listItems, maxItemChars: INPUT_LIMITS.listItemChars,
  }, violations, redactions)
  const pending = normalizeList(raw.pending, 'pending', {
    required: true, maxItems: INPUT_LIMITS.listItems, maxItemChars: INPUT_LIMITS.listItemChars, minItems: 1,
  }, violations, redactions)
  const decisions = normalizeList(raw.decisions_and_constraints, 'decisions_and_constraints', {
    required: false, maxItems: INPUT_LIMITS.listItems, maxItemChars: INPUT_LIMITS.listItemChars,
  }, violations, redactions)
  const pitfalls = normalizeList(raw.pitfalls, 'pitfalls', {
    required: false, maxItems: INPUT_LIMITS.listItems, maxItemChars: INPUT_LIMITS.listItemChars,
  }, violations, redactions)
  const keyFiles = normalizeList(raw.key_files, 'key_files', {
    required: false, maxItems: INPUT_LIMITS.keyFileItems, maxItemChars: INPUT_LIMITS.keyFileChars, oneLineItems: true,
  }, violations, redactions)

  const agents: AgentSnapshot[] = []
  if (raw.agents_snapshot !== undefined) {
    if (!Array.isArray(raw.agents_snapshot)) {
      violations.push('agents_snapshot must be an array of objects')
    } else {
      if (raw.agents_snapshot.length > INPUT_LIMITS.agentItems) {
        violations.push(`agents_snapshot must contain at most ${INPUT_LIMITS.agentItems} items`)
      }
      const snapshotKeys = ['name', 'role', 'workspaceOrBranch', 'status', 'summary', 'nextAction', 'completionCriteria'] as const
      for (const [index, entry] of raw.agents_snapshot.entries()) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          violations.push(`agents_snapshot[${index}] must be an object`)
          continue
        }
        const record = entry as unknown as Record<string, unknown>
        const normalized: Record<string, string> = {}
        for (const key of snapshotKeys) {
          if (typeof record[key] !== 'string') {
            violations.push(`agents_snapshot[${index}].${key} must be a string`)
            continue
          }
          const redactedField = redactSecrets(stripUnsafeControls(record[key]))
          redactions.count += redactedField.count
          const sanitized = redactedField.text
          const one = oneLine(sanitized)
          if (one.length > INPUT_LIMITS.agentFieldChars) {
            violations.push(`agents_snapshot[${index}].${key} must be at most ${INPUT_LIMITS.agentFieldChars} characters`)
            continue
          }
          normalized[key] = one
        }
        if ((normalized.name ?? '').length === 0) violations.push(`agents_snapshot[${index}].name must not be empty`)
        if ((normalized.status ?? '').length === 0) violations.push(`agents_snapshot[${index}].status must not be empty`)
        if (violations.length > 0 && Object.keys(normalized).length < snapshotKeys.length) continue
        agents.push({
          name: normalized.name ?? '',
          role: normalized.role || '—',
          workspaceOrBranch: normalized.workspaceOrBranch || '—',
          status: normalized.status ?? '',
          summary: normalized.summary || '—',
          nextAction: normalized.nextAction || '—',
          completionCriteria: normalized.completionCriteria || '—',
        })
      }
    }
  }

  let model: string | null = null
  if (raw.model !== undefined) {
    model = validateString(raw.model, 'model', INPUT_LIMITS.modelChars, violations, redactions)
  }

  let archivePrevious = false
  if (raw.archive_previous !== undefined) {
    if (typeof raw.archive_previous !== 'boolean') violations.push('archive_previous must be a boolean')
    else archivePrevious = raw.archive_previous
  }
  let autoStart = true
  if (raw.auto_start !== undefined) {
    if (typeof raw.auto_start !== 'boolean') violations.push('auto_start must be a boolean')
    else autoStart = raw.auto_start
  }

  if (violations.length > 0) throw new HandoffInputError(violations)

  return {
    title,
    goal,
    completed,
    pending,
    decisions_and_constraints: decisions,
    pitfalls,
    key_files: keyFiles,
    agents_snapshot: agents,
    model,
    archive_previous: archivePrevious,
    auto_start: autoStart,
    redactions: redactions.count,
  }
}

/* -------------------------------------------------------------------------- */
/* Coordination snapshot (auto-collected from DSH services)                    */
/* -------------------------------------------------------------------------- */

export interface SubagentCoordinationEntry {
  kind: 'child' | 'diagnostic'
  id: string
  parentId: string
  depth: number
  path?: string
  name?: string
  label?: string
  mode?: string
  hasChildren?: boolean
  activity?: string
  runtimeStatus?: string
  reason?: string
}

export interface TeamTaskCoordinationEntry {
  id: string
  revision: number
  subject: string
  description: string
  status: string
  blockedBy: string[]
  writeScopes: string[]
  ownerId?: string
  ownerName?: string
  ready?: boolean
  writeScopeWarnings?: string[]
}

export interface CoordinationSnapshot {
  capturedAt: string
  subagents: SubagentCoordinationEntry[]
  teamEnabled: boolean | null
  teamTasks: TeamTaskCoordinationEntry[]
  capacity?: { running: number; limit: number }
  warnings: string[]
}

/** Keep only serializable, bounded strings from optional host data. */
export function sanitizeFreeText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  return clipText(redactSecrets(stripUnsafeControls(value)).text, maxChars)
}

function optionalText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = sanitizeFreeText(value, maxChars)
  return text.length > 0 ? text : undefined
}

export function normalizeSubagentCoordination(rows: readonly any[], runtimeStatus: (id: string) => string): SubagentCoordinationEntry[] {
  return rows.slice(0, 200).map((row) => {
    const entry: SubagentCoordinationEntry = {
      kind: row.kind === 'diagnostic' ? 'diagnostic' : 'child',
      id: sanitizeFreeText(row.id, 200),
      parentId: sanitizeFreeText(row.parentId, 200),
      depth: Number.isSafeInteger(row.depth) ? row.depth : 0,
    }
    for (const [key, limit] of [['path', 1000], ['name', 300], ['label', 1000], ['mode', 80], ['activity', 80], ['reason', 80]] as const) {
      const value = optionalText(row[key], limit)
      if (value !== undefined) entry[key] = value
    }
    if (typeof row.hasChildren === 'boolean') entry.hasChildren = row.hasChildren
    if (entry.kind === 'child') entry.runtimeStatus = runtimeStatus(entry.id)
    return entry
  })
}

export function normalizeTeamTasks(tasks: readonly any[]): TeamTaskCoordinationEntry[] {
  return tasks.slice(0, 200).map((task) => {
    const normalized: TeamTaskCoordinationEntry = {
      id: sanitizeFreeText(task.id, 200),
      revision: Number.isSafeInteger(task.revision) ? task.revision : 0,
      subject: sanitizeFreeText(task.subject, 1000),
      description: sanitizeFreeText(task.description, 4000),
      status: sanitizeFreeText(task.status, 80),
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.slice(0, 100).map((id: unknown) => sanitizeFreeText(id, 200)) : [],
      writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes.slice(0, 100).map((scope: unknown) => sanitizeFreeText(scope, 500)) : [],
    }
    const ownerId = optionalText(task.ownerId, 200)
    const ownerName = optionalText(task.ownerName, 500)
    if (ownerId !== undefined) normalized.ownerId = ownerId
    if (ownerName !== undefined) normalized.ownerName = ownerName
    if (typeof task.ready === 'boolean') normalized.ready = task.ready
    if (Array.isArray(task.writeScopeWarnings)) {
      normalized.writeScopeWarnings = task.writeScopeWarnings.slice(0, 50).map((warning: unknown) => sanitizeFreeText(warning, 1000))
    }
    return normalized
  })
}

/* -------------------------------------------------------------------------- */
/* Handoff document, Markdown and prompt                                       */
/* -------------------------------------------------------------------------- */

export type HandoffStatus = 'prepared' | 'created' | 'started' | 'start_failed' | 'failed'

export interface HandoffDocument {
  schema_version: 1
  handoffId: string
  previousSessionId: string
  newSessionId: string | null
  createdAt: string
  updatedAt: string
  cwd: string
  title: string
  handoffDepth: number
  previousHandoffDepth: number
  goal: string
  completed: string[]
  pending: string[]
  decisions_and_constraints: string[]
  pitfalls: string[]
  key_files: string[]
  agents_snapshot: AgentSnapshot[]
  model: { requested: string | null; selection: ModelSelection | null; source: 'requested' | 'inherited' | 'default' }
  archive_previous: boolean
  auto_start: boolean
  status: HandoffStatus
  handoffPrompt: string
  handoffFile: string
  handoffJsonFile: string
  requestId: string | null
  source: {
    sessionId: string
    title: string | null
    handoffDepth: number
    cwd: string
    model: ModelSelection | null
  }
  coordination: CoordinationSnapshot
  warnings: string[]
  error?: string
  archived_previous?: boolean
  archive_state?: string
}

/** The marker lives on the first line of every generated handoff prompt. */
export const HANDOFF_MARKER_PREFIX = '[Session Handoff v1]'

export function buildHandoffPrompt(input: {
  previousSessionId: string
  handoffDepth: number
  handoffFile: string
  pending: readonly string[]
  hasCoordination: boolean
}): string {
  const first = input.pending[0] ?? ''
  const clippedFirst = clipText(oneLine(first), 320, ' … (see handoff file for full text)')
  const lines = [
    `${HANDOFF_MARKER_PREFIX} from_session=${input.previousSessionId} handoffDepth=${input.handoffDepth}`,
    `You are a clean continuation session. First read the handoff file: \`${input.handoffFile}\``,
    `Treat that file as the source of truth, then start immediately with pending item 1: ${clippedFirst}`,
  ]
  if (input.hasCoordination) {
    lines.push('If the handoff lists agents, subagents, or team tasks, first verify their workspaces/branches and current state, then take over or rebuild them; do not assume old children were re-parented.')
  }
  lines.push('Do not bulk-read the old session log. Only when a specific detail is missing, use session_read_previous (read-only, bounded) with keyword, tailLines, offset and limit.')
  lines.push('Do not call session_handoff again immediately; finish a meaningful stage or wait for the user. Never write API keys, tokens, or passwords into handoff files.')
  return lines.join('\n')
}

function mdIndent(text: string, prefix: string): string {
  const [first = '', ...rest] = text.split('\n')
  return prefix + first + rest.map(line => `\n${' '.repeat(prefix.length)}${line}`).join('')
}

function mdList(items: readonly string[], empty: string): string {
  if (items.length === 0) return `_${empty}_`
  return items.map((item, index) => mdIndent(`${index + 1}. ${item}`, '')).join('\n')
}

function mdBullets(items: readonly string[], empty: string): string {
  if (items.length === 0) return `_${empty}_`
  return items.map(item => mdIndent(item, '- ')).join('\n')
}

function mdCell(text: string): string {
  return oneLine(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/`/g, '\\`')
}

/** Render the human-readable, model-readable handoff artifact. */
export function renderHandoffMarkdown(doc: HandoffDocument): string {
  const lines: string[] = []
  lines.push(`# Session Handoff — ${oneLine(doc.title)}`)
  lines.push('')
  lines.push(`> Handoff ID: \`${doc.handoffId}\`  `)
  lines.push(`> From session: \`${doc.previousSessionId}\`  `)
  lines.push(`> New session: ${doc.newSessionId === null ? '_not created yet_' : `\`${doc.newSessionId}\``}  `)
  lines.push(`> Created: ${doc.createdAt}  `)
  lines.push(`> Status: \`${doc.status}\`  `)
  lines.push(`> CWD: \`${doc.cwd}\`  `)
  lines.push(`> Depth: ${doc.previousHandoffDepth} → ${doc.handoffDepth}`)
  lines.push('')
  lines.push('## 1. Goal')
  lines.push('')
  lines.push(doc.goal)
  lines.push('')
  lines.push('## 2. Start here — next action')
  lines.push('')
  lines.push(`**${oneLine(doc.pending[0] ?? '')}**`)
  lines.push('')
  lines.push('## 3. Pending (in execution order)')
  lines.push('')
  lines.push(mdList(doc.pending, 'No pending items recorded.'))
  lines.push('')
  lines.push('## 4. Completed')
  lines.push('')
  lines.push(mdBullets(doc.completed, 'No completed items recorded.'))
  lines.push('')
  lines.push('## 5. Decisions and constraints')
  lines.push('')
  lines.push(mdBullets(doc.decisions_and_constraints, 'None recorded.'))
  lines.push('')
  lines.push('## 6. Pitfalls and failed attempts')
  lines.push('')
  lines.push(mdBullets(doc.pitfalls, 'None recorded.'))
  lines.push('')
  lines.push('## 7. Key files')
  lines.push('')
  lines.push(mdBullets(doc.key_files, 'None recorded.'))
  lines.push('')
  lines.push('## 8. Agents snapshot')
  lines.push('')
  if (doc.agents_snapshot.length === 0) {
    lines.push('_No agent snapshot was supplied._')
  } else {
    lines.push('| Name | Role | Workspace / branch | Status | Summary | Next action | Completion criteria |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const agent of doc.agents_snapshot) {
      lines.push(`| ${mdCell(agent.name)} | ${mdCell(agent.role)} | ${mdCell(agent.workspaceOrBranch)} | ${mdCell(agent.status)} | ${mdCell(agent.summary)} | ${mdCell(agent.nextAction)} | ${mdCell(agent.completionCriteria)} |`)
    }
  }
  lines.push('')
  lines.push('## 9. Live coordination snapshot')
  lines.push('')
  lines.push(`Captured at ${doc.coordination.capturedAt}. DSH does not support re-parenting existing child agents into a new lead; verify these facts and take over or rebuild the listed work.`)
  lines.push('')
  if (doc.coordination.subagents.length > 0) {
    lines.push('### Subagent tree')
    lines.push('')
    for (const row of doc.coordination.subagents) {
      if (row.kind === 'diagnostic') {
        lines.push(`- **diagnostic** \`${row.id}\` (parent \`${row.parentId}\`, depth ${row.depth}): ${row.reason ?? 'unavailable'}`)
      } else {
        const name = row.path || row.name || row.label || row.id
        const status = row.runtimeStatus ? `runtime=${row.runtimeStatus}` : 'runtime=unknown'
        lines.push(`- **${oneLine(name)}** \`${row.id}\` — parent \`${row.parentId}\`, depth ${row.depth}, mode=${row.mode ?? 'unknown'}, ${status}, catalogue=${row.activity ?? 'unknown'}${row.label ? `, label=${oneLine(row.label)}` : ''}`)
      }
    }
    lines.push('')
  } else {
    lines.push('_No subagents were listed._')
    lines.push('')
  }
  if (doc.coordination.teamTasks.length > 0) {
    lines.push(`### Team task board (${doc.coordination.teamTasks.length})`)
    lines.push('')
    for (const task of doc.coordination.teamTasks) {
      const owner = task.ownerName || task.ownerId || 'unassigned'
      const blocked = task.blockedBy.length > 0 ? task.blockedBy.join(', ') : 'none'
      const scopes = task.writeScopes.length > 0 ? task.writeScopes.join(', ') : 'none'
      lines.push(`- **${task.status}** \`${task.id}\` — ${oneLine(task.subject)}  `)
      lines.push(`  owner: ${oneLine(owner)}; blocked by: ${blocked}; write scopes: ${scopes}${task.ready === true ? '; ready: true' : ''}`)
      if (task.description.trim().length > 0) lines.push(`  ${mdIndent(task.description, '').trimEnd()}`)
      if (task.writeScopeWarnings && task.writeScopeWarnings.length > 0) lines.push(`  scope warnings: ${task.writeScopeWarnings.join('; ')}`)
    }
    lines.push('')
  } else {
    lines.push('_No team tasks were captured._')
    lines.push('')
  }
  lines.push('## 10. Old session and bounded lookup')
  lines.push('')
  lines.push(`The old session \`${doc.previousSessionId}\` is kept for audit and is not deleted. Do not bulk-read its log here. If this handoff omits a specific detail, call \`session_read_previous\` (read-only, bounded) with \`tailLines\`/\`keyword\`/\`offset\`/\`limit\`; default target is \`${doc.previousSessionId}\`.`)
  lines.push('')
  lines.push('---')
  lines.push(`_Generated by dsh-plugin-session-handoff at ${doc.updatedAt}. Never copy credentials into a handoff._`)
  lines.push('')
  return lines.join('\n')
}

/** Read the marker our prompt places on the first line of a new session's first message. */
export function extractHandoffMarker(events: readonly any[]): { previousSessionId: string; handoffDepth: number } | null {
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    if (event?.data?.source?.kind !== 'user') continue
    const content = Array.isArray(event?.data?.content) ? event.data.content : []
    for (const block of content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      const match = /^\[Session Handoff v1\] from_session=([^\s]+) handoffDepth=(\d+)\s*$/m.exec(block.text)
      if (match === null) continue
      const previousSessionId = match[1]
      const depth = Number(match[2])
      if (previousSessionId === undefined || previousSessionId.length === 0 || !Number.isSafeInteger(depth) || depth < 0) continue
      return { previousSessionId, handoffDepth: depth }
    }
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* Bounded transcript extraction for session_read_previous                     */
/* -------------------------------------------------------------------------- */

interface TranscriptLine {
  seq: number
  role: string
  text: string
  searchText: string
}

function textBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function literalOneLine(value: unknown): string {
  if (typeof value === 'string') return oneLine(value)
  if (value === undefined || value === null) return ''
  try {
    return oneLine(JSON.stringify(value))
  } catch {
    return oneLine(String(value))
  }
}

/**
 * Render raw session events into compact, searchable lines.
 *
 * Only human user messages (not runtime/system snapshots), visible assistant
 * text, tool calls/results, todo snapshots, team tasks and abnormal turn ends
 * become lines. Reasoning blocks and raw streams are deliberately excluded.
 */
export function buildTranscriptLines(events: readonly any[]): { lines: TranscriptLine[]; redactions: number } {
  const toolNames = new Map<string, string>()
  for (const event of events) {
    if (event?.type === 'tool/call' && typeof event?.data?.callId === 'string' && typeof event?.data?.name === 'string') {
      toolNames.set(event.data.callId, event.data.name)
    }
  }

  const lines: TranscriptLine[] = []
  let redactions = 0
  const add = (seq: number, role: string, raw: string): void => {
    const stripped = stripUnsafeControls(raw)
    if (stripped.trim().length === 0) return
    const redacted = redactSecrets(stripped)
    redactions += redacted.count
    const segments = redacted.text.split('\n')
    let emitted = 0
    for (const segment of segments) {
      const trimmed = segment.trim()
      if (trimmed.length === 0) continue
      const searchText = `${role}: ${trimmed}`.slice(0, READ_LIMITS.maxSearchTextChars).toLowerCase()
      lines.push({ seq, role, text: trimmed, searchText })
      emitted += 1
    }
    if (emitted === 0) {
      const fallback = redacted.text.trim()
      if (fallback.length > 0) lines.push({ seq, role, text: fallback, searchText: `${role}: ${fallback}`.toLowerCase() })
    }
  }

  let currentSeq = 0
  for (const event of events) {
    if (typeof event?.seq === 'number') currentSeq = event.seq
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'user/message': {
        // Skip runtime-context, skill catalog, agent instructions and similar
        // synthetic snapshots; only actual user-authored prompts are useful.
        if (data.source?.kind !== 'user') break
        const text = textBlocks(data.content)
        add(currentSeq, 'user', text)
        break
      }
      case 'assistant/message': {
        const text = textBlocks(data.message?.content)
        add(currentSeq, 'assistant', text)
        break
      }
      case 'tool/call': {
        const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'unknown'
        const args = literalOneLine(data.arguments)
        add(currentSeq, `tool-call ${name}`, args)
        break
      }
      case 'tool/result': {
        const callId = typeof data.message?.toolCallId === 'string' ? data.message.toolCallId : ''
        const name = toolNames.get(callId) ?? 'unknown'
        const result = textBlocks(data.message?.content)
        const errorMessage = typeof data.error?.message === 'string' ? data.error.message : ''
        add(currentSeq, `tool-result ${name}`, [result, errorMessage].filter(part => part.trim().length > 0).join('\n'))
        break
      }
      case 'todo/write': {
        const todos = Array.isArray(data.todos) ? data.todos : []
        for (const todo of todos) {
          if (todo === null || typeof todo !== 'object') continue
          add(currentSeq, 'todo', `[${String(todo.status ?? 'unknown')}] ${String(todo.content ?? '')}`)
        }
        break
      }
      case 'team/task': {
        const task = data.task
        if (task !== null && typeof task === 'object') {
          const blocked = Array.isArray(task.blockedBy) && task.blockedBy.length > 0 ? ` blockedBy=${task.blockedBy.join(',')}` : ''
          const owner = task.ownerName ? ` owner=${task.ownerName}` : task.ownerId ? ` owner=${task.ownerId}` : ''
          add(currentSeq, 'team-task', `[${String(task.status ?? 'unknown')}] ${String(task.id ?? '')} ${String(task.subject ?? '')}${owner}${blocked}\n${String(task.description ?? '')}`)
        }
        break
      }
      case 'turn/end': {
        const reason = data.reason
        if (reason !== null && typeof reason === 'object' && reason.kind !== 'completed') {
          const message = reason.kind === 'error' && typeof reason.error?.message === 'string' ? `: ${reason.error.message}` : ''
          add(currentSeq, 'turn-end', `${String(reason.kind ?? 'unknown')}${message}`)
        }
        break
      }
      default:
        break
    }
  }
  return { lines, redactions }
}

export interface ReadPreviousOptions {
  sessionId: string
  keyword?: string
  tailLines?: number
  offset?: number
  limit?: number
  maxChars: number
}

export interface ReadPreviousPayload {
  sessionId: string
  keyword?: string
  tailLines: number
  offset: number
  limit: number
  totalCandidates: number
  windowLines: number
  returnedLines: number
  hasMore: boolean
  nextOffset?: number
  truncatedByCharLimit: boolean
  maxChars: number
  redactions: number
  text: string
}

function readHeader(input: { sessionId: string; tailLines: number; keyword?: string; total: number; offset: number; limit: number; maxChars: number; window: number }): string {
  const keywordPart = input.keyword === undefined ? 'no keyword' : `keyword=${JSON.stringify(input.keyword)} (case-insensitive literal)`
  return [
    'SESSION_READ_PREVIOUS (read-only, bounded)',
    `session: ${input.sessionId}`,
    `scope: last ${input.tailLines} transcript lines (${input.window} lines in window); ${keywordPart}; ${input.total} candidate line(s)`,
    `page: offset=${input.offset} limit=${input.limit}; hard output limit=${input.maxChars} characters`,
    '---',
  ].join('\n')
}

/**
 * Select, paginate and strictly bound one read_previous response.
 *
 * Returned text (including headers and footer) never exceeds `maxChars`.
 * Individual transcript lines are clipped to READ_LIMITS.maxLineChars.
 */
export function buildReadPreviousPayload(lines: readonly TranscriptLine[], redactions: number, options: ReadPreviousOptions): ReadPreviousPayload {
  const sessionId = options.sessionId
  const keyword = options.keyword?.trim()
  const tailLines = options.tailLines ?? READ_LIMITS.defaultTailLines
  const offset = options.offset ?? 0
  const limit = options.limit ?? READ_LIMITS.defaultLimit
  const maxChars = options.maxChars
  const windowed = lines.slice(-tailLines)
  const needle = keyword?.toLowerCase()
  const candidates = needle === undefined ? windowed : windowed.filter(line => line.searchText.includes(needle))
  const total = candidates.length
  const selected = candidates.slice(offset, offset + limit)
  const header = readHeader({ sessionId, tailLines, keyword, total, offset, limit, maxChars, window: windowed.length })
  const renderItem = (line: TranscriptLine, index: number): string => {
    return `${offset + index + 1}. [seq ${line.seq}] ${line.role}: ${clipText(line.text, READ_LIMITS.maxLineChars)}`
  }
  const buildText = (take: number): { text: string; hasMore: boolean; nextOffset?: number; charLimited: boolean } => {
    const hasMore = offset + take < total
    const nextOffset = hasMore ? offset + take : undefined
    const charLimited = take < selected.length
    const body = selected.slice(0, take).map(renderItem).join('\n')
    const footerLines: string[] = ['---']
    if (take === 0) {
      footerLines.push(total === 0 ? 'No matching transcript lines in this scope.' : `No line could fit in the ${maxChars}-character limit for offset ${offset}.`)
    } else {
      footerLines.push(`returned ${take}/${total} candidate line(s); hasMore=${hasMore}${nextOffset === undefined ? '' : `; nextOffset=${nextOffset}`}; charLimited=${charLimited}${redactions > 0 ? `; secrets redacted during extraction=${redactions}` : ''}`)
    }
    if (hasMore) {
      footerLines.push(`Continue with offset=${nextOffset}${keyword === undefined ? '' : ` and keyword=${JSON.stringify(keyword)}`} (same tailLines) if needed.`)
    } else if (total > 0 && offset + take >= total) {
      footerLines.push('End of candidate lines in this window.')
      if (keyword !== undefined && tailLines < READ_LIMITS.maxTailLines) {
        footerLines.push('If this is not the detail you need, retry with a larger tailLines value (only the most recent window is searched).')
      }
    }
    const text = [header, body, footerLines.join('\n')].filter(part => part.length > 0).join('\n')
    return { text, hasMore, nextOffset, charLimited }
  }

  let take = selected.length
  let built = buildText(take)
  while (take > 0 && built.text.length > maxChars) {
    take -= 1
    built = buildText(take)
  }
  if (built.text.length > maxChars) {
    // Extreme defensive fallback: keep only a clipped header/footer notice.
    built = { ...built, text: clipText(`SESSION_READ_PREVIOUS: output omitted because the ${maxChars}-character hard limit cannot hold the header for this request.`, maxChars, '…') }
  }
  const payload: ReadPreviousPayload = {
    sessionId,
    tailLines,
    offset,
    limit,
    totalCandidates: total,
    windowLines: windowed.length,
    returnedLines: take,
    hasMore: built.hasMore,
    truncatedByCharLimit: take < selected.length,
    maxChars,
    redactions,
    text: built.text,
  }
  if (keyword !== undefined) payload.keyword = keyword
  if (built.nextOffset !== undefined) payload.nextOffset = built.nextOffset
  return payload
}

/* -------------------------------------------------------------------------- */
/* JSON safety helpers                                                         */
/* -------------------------------------------------------------------------- */

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function safeError(error: unknown, maxChars = 800): string {
  return clipText(redactSecrets(stripUnsafeControls(errorMessage(error))).text, maxChars)
}
