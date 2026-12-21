/**
 * Project-local handoff artifacts and the durable ledger.
 *
 * Files are written with "write a sibling temporary file, fsync, rename" so
 * readers never observe a half-written handoff or index. The ledger is a
 * plugin-owned marker keyed by session id; DSH 0.3.0-rc.4 has no first-class
 * session tag/metadata field. Old session logs are never modified here.
 */

import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { renderHandoffMarkdown } from './core.js'
import type { HandoffDocument, HandoffStatus } from './core.js'

export interface HandoffLedgerEntry {
  handoffId: string
  previousSessionId: string
  newSessionId: string | null
  title: string
  createdAt: string
  updatedAt: string
  handoffDepth: number
  handoffFile: string
  handoffJsonFile: string
  status: HandoffStatus | 'already_handed_off'
  archiveRequested: boolean
  archivedPrevious: boolean
  archiveState: string
}

export interface HandoffLedger {
  version: 1
  updatedAt: string
  handoffs: HandoffLedgerEntry[]
}

const INDEX_FILE = 'index.json'
const GITIGNORE_FILE = '.gitignore'
const GITIGNORE_BODY = [
  '# Created by dsh-plugin-session-handoff: generated handoffs stay out of git.',
  '*',
  '!.gitignore',
  '',
].join('\n')

const locks = new Map<string, Promise<void>>()

/** Serialize ledger read-modify-write for one directory within this process. */
export async function withStoreLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(directory).toLowerCase()
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => gate)
  locks.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

export function handoffArtifactPaths(directory: string, handoffId: string): { handoffFile: string; handoffJsonFile: string } {
  const resolved = path.resolve(directory)
  return {
    handoffFile: path.join(resolved, `${handoffId}.handoff.md`),
    handoffJsonFile: path.join(resolved, `${handoffId}.handoff.json`),
  }
}

export function ledgerPath(directory: string): string {
  return path.join(path.resolve(directory), INDEX_FILE)
}

export function emptyLedger(now = new Date()): HandoffLedger {
  return { version: 1, updatedAt: now.toISOString(), handoffs: [] }
}

async function atomicWriteFile(file: string, content: string): Promise<void> {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true })
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`,
  )
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    handle = await fs.open(temporary, 'wx', 0o600)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temporary, file)
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {})
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

async function ensureGitignore(directory: string, cwd: string): Promise<void> {
  if (path.resolve(directory).toLowerCase() === path.resolve(cwd).toLowerCase()) return
  const target = path.join(directory, GITIGNORE_FILE)
  try {
    await fs.writeFile(target, GITIGNORE_BODY, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Create the handoff directory and (by default) a local .gitignore. */
export async function ensureHandoffDirectory(directory: string, cwd: string, writeGitignore: boolean): Promise<void> {
  await fs.mkdir(directory, { recursive: true })
  const stat = await fs.stat(directory)
  if (!stat.isDirectory()) throw new Error(`handoffDir is not a directory: ${directory}`)
  if (writeGitignore) await ensureGitignore(directory, cwd)
}

function toTimestamp(value: unknown, fallback: string): string {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  return fallback
}

function entryFromDocument(document: Record<string, any>, fallbackNow: string): HandoffLedgerEntry | null {
  if (typeof document.handoffId !== 'string' || document.handoffId.length === 0) return null
  if (typeof document.previousSessionId !== 'string' || document.previousSessionId.length === 0) return null
  if (typeof document.newSessionId !== 'string' && document.newSessionId !== null) return null
  if (document.newSessionId === null) return null
  const createdAt = toTimestamp(document.createdAt, fallbackNow)
  return {
    handoffId: document.handoffId,
    previousSessionId: document.previousSessionId,
    newSessionId: document.newSessionId,
    title: typeof document.title === 'string' ? document.title : '',
    createdAt,
    updatedAt: toTimestamp(document.updatedAt, createdAt),
    handoffDepth: Number.isSafeInteger(document.handoffDepth) ? document.handoffDepth : 0,
    handoffFile: typeof document.handoffFile === 'string' ? document.handoffFile : '',
    handoffJsonFile: typeof document.handoffJsonFile === 'string' ? document.handoffJsonFile : '',
    status: typeof document.status === 'string' ? document.status as HandoffStatus : 'prepared',
    archiveRequested: document.archive_previous === true,
    archivedPrevious: document.archived_previous === true,
    archiveState: typeof document.archive_state === 'string' ? document.archive_state : 'unknown',
  }
}

/** Rebuild ledger records from the primary JSON artifacts (also used for crash recovery). */
async function ledgerFromArtifactFiles(directory: string, fallbackNow: string): Promise<HandoffLedgerEntry[]> {
  let names: string[]
  try {
    names = await fs.readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const entries: HandoffLedgerEntry[] = []
  for (const name of names.filter(name => name.endsWith('.handoff.json'))) {
    try {
      const raw = await fs.readFile(path.join(directory, name), 'utf8')
      const document = JSON.parse(raw)
      if (document !== null && typeof document === 'object') {
        const entry = entryFromDocument(document, fallbackNow)
        if (entry !== null) entries.push(entry)
      }
    } catch {
      // A corrupt/unrelated artifact must not hide the other handoffs.
    }
  }
  entries.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.handoffId.localeCompare(right.handoffId))
  return entries
}

/**
 * Load the index, merging in any artifact records missing from it.
 *
 * The artifact JSON is the primary durable record; the index makes listing and
 * depth lookup cheap and holds archive progress. Missing/corrupt index data is
 * recovered from the `.handoff.json` files instead of being treated as fatal.
 */
export async function readLedger(directory: string, now = new Date()): Promise<HandoffLedger> {
  const resolved = path.resolve(directory)
  const fallbackNow = now.toISOString()
  const fromFiles = await ledgerFromArtifactFiles(resolved, fallbackNow)
  let fromIndex: HandoffLedgerEntry[] = []
  let indexUpdatedAt = fallbackNow
  try {
    const raw = await fs.readFile(ledgerPath(resolved), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.version === 1 && Array.isArray(parsed.handoffs)) {
      fromIndex = parsed.handoffs.filter((entry: unknown) => entry !== null && typeof entry === 'object' && typeof (entry as HandoffLedgerEntry).handoffId === 'string')
      if (typeof parsed.updatedAt === 'string') indexUpdatedAt = parsed.updatedAt
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }

  const byId = new Map<string, HandoffLedgerEntry>()
  for (const entry of fromIndex) byId.set(entry.handoffId, entry)
  for (const entry of fromFiles) {
    if (!byId.has(entry.handoffId)) byId.set(entry.handoffId, entry)
  }
  const handoffs = [...byId.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.handoffId.localeCompare(right.handoffId))
  return { version: 1, updatedAt: indexUpdatedAt, handoffs }
}

export async function writeLedger(directory: string, ledger: HandoffLedger): Promise<void> {
  const next: HandoffLedger = { version: 1, updatedAt: ledger.updatedAt, handoffs: ledger.handoffs }
  await atomicWriteFile(ledgerPath(directory), `${JSON.stringify(next, null, 2)}\n`)
}

export async function writeHandoffArtifacts(document: HandoffDocument): Promise<void> {
  // JSON goes last: its successful rename is the commit point for the pair.
  await atomicWriteFile(document.handoffFile, `${renderHandoffMarkdown(document)}\n`)
  await atomicWriteFile(document.handoffJsonFile, `${JSON.stringify(document, null, 2)}\n`)
}

export async function readHandoffDocument(file: string): Promise<HandoffDocument | undefined> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.handoffId === 'string') return parsed as HandoffDocument
    return undefined
  } catch {
    return undefined
  }
}

export function latestHandoffForSource(ledger: HandoffLedger, previousSessionId: string): HandoffLedgerEntry | undefined {
  for (let index = ledger.handoffs.length - 1; index >= 0; index -= 1) {
    const entry = ledger.handoffs[index]
    if (entry?.previousSessionId === previousSessionId && typeof entry.newSessionId === 'string' && entry.newSessionId.length > 0 && entry.status !== 'failed') {
      return entry
    }
  }
  return undefined
}

export function latestHandoffForTarget(ledger: HandoffLedger, targetSessionId: string): HandoffLedgerEntry | undefined {
  for (let index = ledger.handoffs.length - 1; index >= 0; index -= 1) {
    const entry = ledger.handoffs[index]
    if (entry?.newSessionId === targetSessionId && entry.status !== 'failed') return entry
  }
  return undefined
}

/** Current depth of a session in the chain: the depth it received as a target, else 0. */
export function depthForSession(ledger: HandoffLedger, sessionId: string): number {
  let depth = 0
  for (const entry of ledger.handoffs) {
    if (entry.newSessionId === sessionId && entry.status !== 'failed') {
      depth = Math.max(depth, Number.isSafeInteger(entry.handoffDepth) ? entry.handoffDepth : 0)
    }
  }
  return depth
}

export async function updateLedgerEntry(
  directory: string,
  handoffId: string,
  update: (entry: HandoffLedgerEntry) => HandoffLedgerEntry,
  now = new Date(),
): Promise<HandoffLedgerEntry | undefined> {
  return withStoreLock(directory, async () => {
    const ledger = await readLedger(directory, now)
    const index = ledger.handoffs.findIndex(entry => entry.handoffId === handoffId)
    if (index < 0) return undefined
    const current = ledger.handoffs[index]!
    const next = update(current)
    ledger.handoffs[index] = next
    ledger.updatedAt = now.toISOString()
    await writeLedger(directory, ledger)
    return next
  })
}

export function entryFromHandoffDocument(document: HandoffDocument): HandoffLedgerEntry {
  return {
    handoffId: document.handoffId,
    previousSessionId: document.previousSessionId,
    newSessionId: document.newSessionId,
    title: document.title,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    handoffDepth: document.handoffDepth,
    handoffFile: document.handoffFile,
    handoffJsonFile: document.handoffJsonFile,
    status: document.status,
    archiveRequested: document.archive_previous,
    archivedPrevious: document.archived_previous === true,
    archiveState: document.archive_state ?? (document.archive_previous ? 'pending' : 'not_requested'),
  }
}

/** Persist one ledger entry by id (insert or replace) under the directory lock. */
export async function upsertLedgerEntry(directory: string, entry: HandoffLedgerEntry, now = new Date()): Promise<void> {
  await withStoreLock(directory, async () => {
    const ledger = await readLedger(directory, now)
    const index = ledger.handoffs.findIndex(item => item.handoffId === entry.handoffId)
    if (index < 0) ledger.handoffs.push(entry)
    else ledger.handoffs[index] = entry
    ledger.handoffs.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.handoffId.localeCompare(right.handoffId))
    ledger.updatedAt = now.toISOString()
    await writeLedger(directory, ledger)
  })
}

/** Synchronous read count convenience for tests without exposing fs details. */
export async function countHandoffArtifacts(directory: string): Promise<{ markdown: number; json: number; index: boolean; gitignore: boolean }> {
  try {
    const names = await fs.readdir(directory)
    return {
      markdown: names.filter(name => name.endsWith('.handoff.md')).length,
      json: names.filter(name => name.endsWith('.handoff.json')).length,
      index: names.includes(INDEX_FILE),
      gitignore: names.includes(GITIGNORE_FILE),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { markdown: 0, json: 0, index: false, gitignore: false }
    throw error
  }
}
