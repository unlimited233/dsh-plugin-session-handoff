/**
 * Small in-memory DSH host double for Session Handoff tests.
 *
 * It mirrors the exact service calls the plugin makes (session create/prompt/
 * rename, querying logs, workspace archive, coordination reads) so the real
 * compiled plugin can be exercised without an LLM or a running Web host.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const DEFAULT_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    out += character
    used += bytes
  }
  return out
}

export async function makeWorkspace(prefix = 'session-handoff-') {
  const parent = path.join(process.cwd(), '.tmp-tests')
  await fs.mkdir(parent, { recursive: true })
  return fs.mkdtemp(path.join(parent, prefix))
}

function makeIdleController(initiallyIdle = false) {
  let idle = initiallyIdle
  let waiters = []
  return {
    whenIdle() {
      if (idle) return Promise.resolve()
      return new Promise(resolve => waiters.push(resolve))
    },
    finishIdle() {
      idle = true
      for (const resolve of waiters.splice(0)) resolve()
    },
    get isIdle() { return idle },
  }
}

export function createFakeHost(options = {}) {
  const cwd = path.resolve(options.cwd)
  const model = options.model ?? DEFAULT_MODEL
  const oldSessionId = options.oldSessionId ?? 'session-old-00000000-0000-4000-8000-000000000001'
  const preset = options.preset ?? 'standard'
  const oldTitle = options.oldTitle ?? 'Old task'

  const state = {
    cwd,
    created: [],
    prompts: [],
    renames: [],
    modelChecks: [],
    archiveCalls: [],
    followups: [],
    warnings: [],
    archived: new Set(),
    toolCalls: 0,
    sessionSeq: 0,
  }
  const sessions = new Map()
  const agents = new Map()
  const idleControllers = new Map()
  const tools = new Map()
  const sections = new Map()
  const commands = new Map()
  const effects = []
  const disposers = []
  let failCreate = options.failCreate ?? false
  let failPrompt = options.failPrompt ?? false
  let failRename = options.failRename ?? false

  function addSession(id, sessionCwd, events = [], title = undefined) {
    const record = { id, cwd: sessionCwd, title, events: [...events] }
    sessions.set(id, record)
    return record
  }

  function makeAgent(id, session, { idle = true, status = idle ? 'idle' : 'running' } = {}) {
    const controller = makeIdleController(idle)
    idleControllers.set(id, controller)
    let selected = null
    const agent = {
      id,
      session,
      status,
      model: {
        current() {
          return selected ?? { ...model }
        },
        select(selection) {
          selected = { ...selection }
          state.modelChecks.push({ target: id, selection: selected })
        },
      },
      followup(message) {
        state.followups.push({ agentId: id, message })
      },
      whenIdle: () => controller.whenIdle(),
    }
    agents.set(id, agent)
    return agent
  }

  // Old session and its log.
  const oldEvents = options.oldEvents ?? []
  addSession(oldSessionId, cwd, oldEvents, oldTitle)
  const oldAgent = makeAgent(oldSessionId, { id: oldSessionId, header: { cwd, agentPreset: preset } }, { idle: false, status: 'running' })

  // Fake workspace registry. Its effective workspace path is the project cwd.
  const workspace = {
    id: options.workspaceId ?? 'workspace-test-1',
    path: cwd,
    title: options.workspaceTitle ?? 'Test workspace',
    sessionIds: options.workspaceIncludesOld === false ? [] : [oldSessionId],
  }
  const workspaces = options.noWorkspace === true ? [] : [workspace]
  if (workspaces.length > 0 && options.workspaceIncludesOld !== false) {
    // already present
  }

  const commandsService = {
    register(definition) {
      commands.set(definition.name, definition)
      const dispose = () => { if (commands.get(definition.name) === definition) commands.delete(definition.name) }
      disposers.push(dispose)
      return dispose
    },
  }

  const subagentRows = options.subagents ?? [
    { kind: 'child', id: 'child-1', parentId: oldSessionId, depth: 1, path: 'research', name: 'research', label: 'Research API', mode: 'continuable', hasChildren: false, activity: 'running' },
    { kind: 'child', id: 'child-2', parentId: 'child-1', depth: 2, path: 'research/checker', name: 'checker', label: 'Verify API facts', mode: 'one-shot', hasChildren: false, activity: 'inactive' },
  ]
  const teamTasks = options.teamTasks ?? [
    { id: 'task-1', revision: 3, subject: 'Implement handoff core', description: 'Include atomic files and redaction.', status: 'in_progress', blockedBy: [], writeScopes: ['src/core.ts'], ownerId: oldSessionId, ownerName: 'lead', ready: true },
    { id: 'task-2', revision: 1, subject: 'Verify real host flow', description: 'Install and run a smoke handoff.', status: 'pending', blockedBy: ['task-1'], writeScopes: ['test/'], ready: false },
  ]

  const services = {
    commands: commandsService,
    sessionController: {
      async create(request) {
        state.created.push({ ...request })
        if (failCreate) throw new Error('simulated session create failure')
        let targetCwd = cwd
        let targetWorkspace
        if (request.workspaceId !== undefined) {
          targetWorkspace = workspaces.find(item => item.id === request.workspaceId)
          if (targetWorkspace === undefined) throw new Error(`workspace not found: ${request.workspaceId}`)
          targetCwd = targetWorkspace.path
        } else if (request.cwd !== undefined) {
          targetCwd = request.cwd
        }
        state.sessionSeq += 1
        const newId = `session-new-${String(state.sessionSeq).padStart(4, '0')}`
        addSession(newId, targetCwd, [], undefined)
        const newAgent = makeAgent(newId, {
          id: newId,
          header: { cwd: targetCwd, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) },
        }, { idle: true, status: 'idle' })
        if (targetWorkspace !== undefined) targetWorkspace.sessionIds.push(newId)
        return { sessionId: newId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
      },
      async prompt(request, signal) {
        state.prompts.push({ ...request, content: request.content.map(part => ({ ...part })) })
        if (signal.aborted) throw signal.reason ?? new Error('aborted')
        if (failPrompt) throw new Error('simulated prompt delivery failure')
        const session = sessions.get(request.sessionId)
        if (session === undefined) throw new Error(`session not found: ${request.sessionId}`)
        const nextSeq = session.events.reduce((max, event) => Math.max(max, event.seq ?? 0), -1) + 1
        session.events.push({
          type: 'user/message',
          seq: nextSeq,
          time: Date.now(),
          data: {
            id: randomUUID(),
            role: 'user',
            content: request.content.map(part => ({ ...part })),
            source: { kind: 'user', rpcId: request.requestId },
          },
        })
        const agent = agents.get(request.sessionId)
        if (agent !== undefined) agent.status = 'running'
        return { accepted: true }
      },
      async rename(request) {
        state.renames.push({ ...request })
        if (failRename) throw new Error('simulated rename failure')
        const session = sessions.get(request.sessionId)
        if (session === undefined) throw new Error(`session not found: ${request.sessionId}`)
        const cleaned = String(request.title).replace(/\s+/g, ' ').trim()
        if (cleaned.length === 0) throw new Error('session title must contain visible characters')
        const title = truncateUtf8(cleaned, options.titleMaxBytes ?? 80).trimEnd()
        if (title.length === 0) throw new Error('session title must contain visible characters')
        session.title = title
        const seq = session.events.reduce((max, event) => Math.max(max, event.seq ?? 0), -1) + 1
        session.events.push({ type: 'session/title', seq, time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } })
        return { title, seq }
      },
    },
    sessionQuery: {
      async readSession(id) {
        const session = sessions.get(id)
        if (session === undefined) throw new Error(`session not found: ${id}`)
        return {
          session: { id, cwd: session.cwd, ...(session.title === undefined ? {} : { title: session.title }) },
          events: session.events.map(event => structuredClone(event)),
        }
      },
    },
    workspaceRegistry: {
      list() { return workspaces },
      async resolveByPath(target) {
        return workspaces.find(item => path.resolve(item.path).toLowerCase() === path.resolve(target).toLowerCase())
      },
      async archiveSession(id, archiveOptions = {}) {
        state.archiveCalls.push({ id, ...archiveOptions })
        state.archived.add(id)
      },
      async unarchiveSession(id) { state.archived.delete(id) },
    },
    workingDirectory: {
      get(session) { return sessions.get(session.id)?.cwd ?? session.header?.cwd ?? cwd },
      host() { return undefined },
    },
    agents: { get(id) { return agents.get(id) } },
    llm: {
      async resolveModelInfo(provider, name) {
        const known = options.models ?? {
          'deepseek-account': ['deepseek-flash', 'deepseek-v4-pro'],
          'qwen-token-plan': ['qwen-max', 'qwen-plus'],
        }
        if (!Object.hasOwn(known, provider) || !known[provider].includes(name)) {
          throw new Error(`model not found: ${provider}/${name}`)
        }
        return { provider, id: name }
      },
    },
    sessionTitle: {
      get(session) {
        const title = sessions.get(session.id)?.title
        return title === undefined ? undefined : { title }
      },
    },
    agentPresets: {
      presetForSession(session) {
        return options.presetBySession?.[session.id] ?? preset
      },
    },
    sessionProjections: {
      getProjections(session, keys) {
        const values = {}
        if (keys === undefined || keys.includes('agentTeam')) {
          values.agentTeam = { enabled: options.teamEnabled ?? true, tasks: teamTasks }
        }
        return { values }
      },
    },
    webApp: { getAdvertisedUrl() { return 'http://127.0.0.1:64104' } },
  }
  if (options.subagents !== null && options.noSubagents !== true) {
    services.subagents = {
      async listDescendants() {
        if (options.failSubagents) throw new Error('simulated subagent listing failure')
        return subagentRows
      },
      capacityOf() { return { running: 1, limit: 4 } },
    }
  }
  if (options.noTeams !== true) {
    services.agentTeams = {
      isEnabled() { return options.teamEnabled ?? true },
      listTasks() {
        if (options.failTeams) throw new Error('simulated team listing failure')
        return teamTasks
      },
    }
  }

  const ctx = {
    tools: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`)
        tools.set(tool.name, tool)
        const dispose = () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) }
        disposers.push(dispose)
        return dispose
      },
    },
    systemPrompt: {
      section(section) {
        sections.set(section.name, section)
        const dispose = () => { if (sections.get(section.name) === section) sections.delete(section.name) }
        disposers.push(dispose)
        return dispose
      },
      getSectionOrder() { return 2300 },
    },
    commands: commandsService,
    logger: { warn(message) { state.warnings.push(String(message)) } },
    get(name) { return services[name] },
    effect(callback, label = 'effect') {
      const cleanup = callback()
      if (typeof cleanup === 'function') effects.push({ cleanup, label })
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    on() { return () => {} },
    inject(names, callback) {
      if (names.every(name => services[name] !== undefined)) callback(ctx)
      return () => {}
    },
  }
  // Direct service properties are convenient for tests and mirror real Cordis Context.
  Object.assign(ctx, services)

  const execFor = (agent, overrides = {}) => ({
    agent,
    signal: overrides.signal ?? new AbortController().signal,
    callId: overrides.callId ?? 'call-test',
  })

  async function callTool(toolName, args, agent = oldAgent, overrides = {}) {
    const tool = tools.get(toolName)
    if (tool === undefined) throw new Error(`tool is not registered: ${toolName}`)
    state.toolCalls += 1
    return tool.execute(args, execFor(agent, overrides))
  }

  function dispose() {
    for (const entry of effects.splice(0).reverse()) {
      try { entry.cleanup() } catch {}
    }
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch {}
    }
  }

  return {
    ctx,
    state,
    tools,
    sections,
    commands,
    sessions,
    agents,
    oldAgent,
    oldSessionId,
    workspace,
    subagentRows,
    teamTasks,
    execFor,
    callTool,
    dispose,
    addSession,
    makeAgent,
    setFailCreate(value) { failCreate = value },
    setFailPrompt(value) { failPrompt = value },
    setFailRename(value) { failRename = value },
    finishOldIdle() {
      oldAgent.status = 'idle'
      idleControllers.get(oldSessionId).finishIdle()
    },
    finishIdle(id) {
      const controller = idleControllers.get(id)
      if (controller !== undefined) controller.finishIdle()
      const agent = agents.get(id)
      if (agent !== undefined) agent.status = 'idle'
    },
  }
}

export const DEFAULT_FAKE_MODEL = DEFAULT_MODEL
