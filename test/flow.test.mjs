import './register-host-hooks.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createFakeHost, makeWorkspace } from './fake-host.mjs'

const { apply, Config } = await import('../lib/index.js')
const { validateJsonSchemaValue } = await import('@deepseek-ai/dsh-tools')

const OLD_SECRET = 'sk-flow-secret-1234567890'
const INPUT_SECRET = 'sk-input-secret-0987654321'
const OLD_MARKER = 'OLD_TRANSCRIPT_MARKER_7f4a'

function buildOldEvents(oldId) {
  const events = []
  let seq = 0
  const add = (type, data) => { events.push({ type, seq: seq++, time: 1797868000000 + seq, data }) }
  add('user/message', {
    id: 'old-user-0',
    role: 'user',
    source: { kind: 'user', rpcId: 'old-rpc' },
    content: [{ type: 'text', text: `Please debug the old parser. ${OLD_MARKER} ` + '历史要求 '.repeat(80) }],
  })
  add('user/message', {
    id: 'old-runtime-0',
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'Current working directory: should never appear in read_previous.' }],
  })
  for (let index = 0; index < 36; index += 1) {
    add('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private chain should be skipped' },
          { type: 'text', text: `Step ${index}: ` + 'long old assistant reasoning context '.repeat(12) },
        ],
      },
    })
    add('tool/call', { callId: `call-${index}`, name: 'pwsh', arguments: JSON.stringify({ command: `npm test -- ${index}` }) })
    const isError = index % 7 === 0
    add('tool/result', {
      message: {
        toolCallId: `call-${index}`,
        content: [{
          type: 'text',
          text: isError
            ? `TypeError: old parser failure ${index} at parser.ts:${40 + index}; api_key: ${OLD_SECRET}`
            : `OLD_RESULT_${index} ` + 'long old tool output '.repeat(35),
        }],
      },
    })
  }
  add('todo/write', { todos: [{ content: 'Finish old task', status: 'in_progress' }] })
  add('team/task', {
    task: {
      id: 'task-old', status: 'in_progress', subject: 'Old work', description: 'Must be carried over.',
      blockedBy: [], writeScopes: ['src/'], ownerId: oldId, ownerName: 'lead',
    },
  })
  add('turn/end', { reason: { kind: 'completed' } })
  return events
}

function handoffArgs(overrides = {}) {
  return {
    title: 'Session Handoff 验证（续）',
    goal: 'Install Session Handoff, verify the legacy artifacts and report what remains.',
    completed: [
      'Wrote D:\\data\\session-handoff\\src\\index.ts and built lib/index.js.',
      `Recorded scratch credential ${INPUT_SECRET} (must be redacted).`,
    ],
    pending: [
      'Run the focused smoke test and inspect .dsh/handoffs/index.json.',
      'Then report the result and stop.',
    ],
    decisions_and_constraints: [
      'Do not modify the old session log or delete any session.',
      'Never write API keys or passwords into a handoff.',
    ],
    pitfalls: ['Do not archive the old session from inside its active turn; defer until idle.'],
    key_files: ['src/index.ts — Host plugin entry', 'test/flow.test.mjs — in-memory host flow test'],
    agents_snapshot: [{
      name: 'research',
      role: 'researcher',
      workspaceOrBranch: 'D:\\data\\session-handoff @ main',
      status: 'running',
      summary: 'Probed the real DSH APIs.',
      nextAction: 'Confirm the snapshot and continue.',
      completionCriteria: 'Findings match the handoff file.',
    }],
    archive_previous: true,
    auto_start: true,
    ...overrides,
  }
}

async function setup(options = {}) {
  const root = await makeWorkspace()
  const oldEvents = buildOldEvents('session-old-00000000-0000-4000-8000-000000000001')
  const host = createFakeHost({ cwd: root, oldEvents, ...options })
  const config = {
    handoffDir: '.dsh/handoffs',
    maxDepth: 1,
    maxReadChars: 6000,
    maxReadLines: 80,
    writeGitignore: true,
    ...(options.config ?? {}),
  }
  apply(host.ctx, config)
  return { root, host, config, oldEvents }
}

function checkOutput(host, toolName, value) {
  const tool = host.tools.get(toolName)
  assert.ok(tool, `${toolName} registered`)
  const violations = validateJsonSchemaValue(tool.output.schema, value, toolName)
  assert.deepEqual(violations, [], `${toolName} output schema violations: ${violations.join('; ')}`)
}

async function waitFor(predicate, label = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('full flow: create + title + model + short prompt, redaction, artifacts, read, list, archive, depth guard, idempotency', async () => {
  const { root, host, oldEvents } = await setup()
  try {
    assert.ok(host.tools.has('session_handoff'))
    assert.ok(host.tools.has('session_read_previous'))
    assert.ok(host.tools.has('session_list_handoffs'))
    assert.ok(host.sections.has('session-handoff:guidance'))
    assert.ok(host.commands.has('handoff'))
    assert.equal(typeof Config, 'function')
    const oldBefore = JSON.stringify(oldEvents)
    const oldEventsFileSnapshot = JSON.stringify(await host.ctx.sessionQuery.readSession(host.oldSessionId))

    // /handoff command injects a model-visible user message and does not call the model itself.
    const command = host.commands.get('handoff')
    const commandResult = await command.handler({
      agent: host.oldAgent, rawInput: '  focus on the smoke test', signal: new AbortController().signal,
    })
    assert.equal(commandResult.kind, 'success')
    assert.equal(host.state.followups.length, 1)
    assert.equal(host.state.followups[0].agentId, host.oldSessionId)
    assert.match(host.state.followups[0].message.content[0].text, /\/handoff/)
    assert.match(host.state.followups[0].message.content[0].text, /focus on the smoke test/)
    assert.equal(host.state.followups[0].message.source.kind, 'user')
    const commandError = await command.handler({
      agent: host.oldAgent, rawInput: 'x'.repeat(2001), signal: new AbortController().signal,
    })
    assert.equal(commandError.kind, 'error')
    assert.equal(host.state.followups.length, 1)

    // Core handoff.
    const result = await host.callTool('session_handoff', handoffArgs(), host.oldAgent)
    checkOutput(host, 'session_handoff', result)
    assert.equal(result.status, 'started')
    assert.equal(result.previousSessionId, host.oldSessionId)
    assert.equal(result.handoffDepth, 1)
    assert.match(result.newSessionId, /^session-new-/)
    assert.ok(result.uiLinkOrHint.includes(result.newSessionId))
    assert.ok(result.uiLinkOrHint.includes('没有会话 URL 深链'))
    assert.equal(result.archive.requested, true)
    assert.equal(result.archive.state, 'scheduled_after_turn_end')
    assert.ok(result.warnings.some(warning => /Redacted/.test(warning)))
    assert.equal(JSON.stringify(result).includes(INPUT_SECRET), false)
    assert.equal(JSON.stringify(result).includes(OLD_SECRET), false)

    // Real create request inherits the project workspace and preset.
    assert.equal(host.state.created.length, 1)
    assert.equal(host.state.created[0].workspaceId, host.workspace.id)
    assert.notEqual(host.state.created[0].cwd, root) // workspace create uses workspaceId only
    assert.equal(host.state.created[0].agentPreset, 'standard')

    // Title, model and exactly one concise prompt.
    assert.equal(host.sessions.get(result.newSessionId).title, 'Session Handoff 验证（续）')
    assert.equal(host.state.renames.length, 1)
    assert.deepEqual(
      host.state.modelChecks.find(entry => entry.target === result.newSessionId).selection,
      { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
    )
    assert.equal(host.state.prompts.length, 1)
    const prompt = host.state.prompts[0].content[0].text
    assert.equal(host.state.prompts[0].mode, 'queue')
    assert.equal(host.state.prompts[0].sessionId, result.newSessionId)
    assert.ok(host.state.prompts[0].requestId.length > 10)
    assert.equal(prompt, result.handoffPrompt ?? prompt) // started result omits handoffPrompt
    assert.ok(prompt.length < 1800, `prompt too large: ${prompt.length}`)
    assert.ok(prompt.length * 8 < JSON.stringify(oldEvents).length, 'prompt must be far smaller than the old history')
    assert.equal(prompt.includes(OLD_MARKER), false)
    assert.equal(prompt.includes(OLD_SECRET), false)
    assert.equal(prompt.includes(INPUT_SECRET), false)
    assert.match(prompt, /^\[Session Handoff v1\] from_session=/)
    const newSession = host.sessions.get(result.newSessionId)
    const firstUser = newSession.events.find(event => event.type === 'user/message')
    assert.equal(firstUser.data.content[0].text, prompt)
    assert.equal(firstUser.data.source.rpcId, host.state.prompts[0].requestId)

    // Artifacts and ledger.
    const handoffDir = path.join(root, '.dsh', 'handoffs')
    const json = JSON.parse(await fs.readFile(result.handoffJsonFile, 'utf8'))
    const markdown = await fs.readFile(result.handoffFile, 'utf8')
    assert.equal(json.schema_version, 1)
    assert.equal(json.previousSessionId, host.oldSessionId)
    assert.equal(json.newSessionId, result.newSessionId)
    assert.equal(json.createdAt, json.createdAt && new Date(json.createdAt).toISOString())
    assert.equal(json.cwd, root)
    assert.equal(json.handoffDepth, 1)
    assert.equal(json.previousHandoffDepth, 0)
    assert.equal(json.agents_snapshot.length, 1)
    assert.equal(json.coordination.subagents.length, 2)
    assert.equal(json.coordination.teamTasks.length, 2)
    assert.equal(json.coordination.teamEnabled, true)
    assert.equal(json.status, 'started')
    assert.equal(json.handoffPrompt, prompt)
    assert.equal(json.archive_state, 'scheduled_after_turn_end')
    assert.equal(json.archived_previous, false)
    assert.equal(markdown.includes('Session Handoff'), true)
    assert.match(markdown, /## 8\. Agents snapshot/)
    assert.match(markdown, /team-1|task-1/)
    for (const forbidden of [INPUT_SECRET, OLD_SECRET, OLD_MARKER, 'private chain should be skipped']) {
      assert.equal(markdown.includes(forbidden), false, `leaked ${forbidden} in markdown`)
      assert.equal(JSON.stringify(json).includes(forbidden), false, `leaked ${forbidden} in JSON`)
    }
    assert.equal(await fs.readFile(path.join(handoffDir, '.gitignore'), 'utf8') === '', false)
    const ledgerRaw = JSON.parse(await fs.readFile(path.join(handoffDir, 'index.json'), 'utf8'))
    assert.equal(ledgerRaw.version, 1)
    assert.equal(ledgerRaw.handoffs.length, 1)
    assert.equal(ledgerRaw.handoffs[0].previousSessionId, host.oldSessionId)
    assert.equal(ledgerRaw.handoffs[0].newSessionId, result.newSessionId)
    assert.equal(ledgerRaw.handoffs[0].handoffDepth, 1)
    assert.equal(ledgerRaw.handoffs[0].status, 'started')

    // Old session log was only read, never modified; no archive before the old turn ends.
    assert.equal(JSON.stringify(await host.ctx.sessionQuery.readSession(host.oldSessionId)), oldEventsFileSnapshot)
    assert.equal(JSON.stringify(oldEvents), oldBefore)
    assert.equal(host.state.archived.size, 0)

    // Idempotent second call from the old session: no second session/prompt.
    const second = await host.callTool('session_handoff', handoffArgs({ title: 'A second title must be ignored' }), host.oldAgent)
    checkOutput(host, 'session_handoff', second)
    assert.equal(second.status, 'already_handed_off')
    assert.equal(second.newSessionId, result.newSessionId)
    assert.equal(second.previousStatus, 'started')
    assert.equal(host.state.created.length, 1)
    assert.equal(host.state.prompts.length, 1)
    assert.equal(second.handoffPrompt, undefined)

    // Read previous via the clean session: default predecessor, keyword search, pagination, cap.
    const newAgent = host.agents.get(result.newSessionId)
    const readAll = await host.callTool('session_read_previous', { tailLines: 500, limit: 10 }, newAgent)
    checkOutput(host, 'session_read_previous', readAll)
    assert.equal(readAll.sessionId, host.oldSessionId)
    assert.equal(readAll.returnedLines, 10)
    assert.ok(readAll.text.length <= 6000)
    assert.equal(readAll.text.includes('Current working directory: should never appear'), false)
    assert.equal(readAll.text.includes('private chain should be skipped'), false)
    assert.equal(readAll.text.includes(OLD_SECRET), false)
    assert.equal(readAll.hasMore, true)
    assert.equal(readAll.nextOffset, 10)

    const page2 = await host.callTool('session_read_previous', { tailLines: 500, limit: 10, offset: 10 }, newAgent)
    assert.equal(page2.offset, 10)
    assert.equal(page2.returnedLines, 10)
    assert.match(page2.text, /page: offset=10/)
    assert.match(page2.text, /^11\. \[seq /m)
    assert.notEqual(page2.text, readAll.text)

    const hits1 = await host.callTool('session_read_previous', { keyword: 'TypeError', tailLines: 500, limit: 2 }, newAgent)
    checkOutput(host, 'session_read_previous', hits1)
    assert.ok(hits1.totalCandidates >= 5, `hits=${hits1.totalCandidates}`)
    assert.equal(hits1.hasMore, true)
    assert.equal(hits1.returnedLines, 2)
    assert.equal(hits1.text.includes(OLD_SECRET), false)
    const hits2 = await host.callTool('session_read_previous', { keyword: 'TypeError', tailLines: 500, limit: 2, offset: hits1.nextOffset }, newAgent)
    assert.equal(hits2.offset, 2)
    assert.notEqual(hits2.text, hits1.text)
    assert.equal(hits2.totalCandidates, hits1.totalCandidates)

    const tooLow = await host.callTool('session_read_previous', { keyword: 'TypeError', tailLines: 2, limit: 2 }, newAgent)
    assert.equal(tooLow.totalCandidates, 0)
    assert.match(tooLow.text, /No matching transcript lines/)

    await assert.rejects(
      host.callTool('session_read_previous', { limit: 999 }, newAgent),
      error => error?.name === 'ToolArgsError' || /limit must be an integer/.test(String(error?.message)),
    )

    // Read-only list from the clean session.
    const listed = await host.callTool('session_list_handoffs', { limit: 20 }, newAgent)
    checkOutput(host, 'session_list_handoffs', listed)
    assert.equal(listed.total, 1)
    assert.equal(listed.returned, 1)
    assert.equal(listed.entries[0].previousSessionId, host.oldSessionId)
    assert.equal(listed.entries[0].newSessionId, result.newSessionId)
    assert.equal(listed.entries[0].archivedPrevious, false)
    assert.match(listed.text, /depth 1/)

    // Depth guard: the new session is now at depth 1, and maxDepth=1.
    await assert.rejects(
      host.callTool('session_handoff', handoffArgs({ title: 'Should be blocked', archive_previous: false }), newAgent),
      error => /handoffDepth limit reached/.test(String(error?.message)),
    )
    assert.equal(host.state.created.length, 1)
    assert.equal(host.state.prompts.length, 1)

    // End the old turn, which lets the deferred archive run.
    host.finishOldIdle()
    await waitFor(() => host.state.archived.has(host.oldSessionId), 'old session archive')
    await waitFor(() => {
      try {
        const doc = requireJson(path.join(handoffDir, 'index.json'))
        return doc.handoffs?.[0]?.archivedPrevious === true
      } catch {
        return false
      }
    }, 'ledger archive marker')
    const archivedDoc = JSON.parse(await fs.readFile(result.handoffJsonFile, 'utf8'))
    assert.equal(archivedDoc.archived_previous, true)
    assert.equal(archivedDoc.archive_state, 'archived')
    assert.equal(archivedDoc.status, 'started')
    assert.equal(host.state.archiveCalls.length, 1)
    assert.equal(host.state.archiveCalls[0].stopActivity, true)
    assert.equal(host.state.archived.has(host.oldSessionId), true)
    assert.equal(host.state.archived.has(result.newSessionId), false)
    const listedAfter = await host.callTool('session_list_handoffs', {}, newAgent)
    assert.equal(listedAfter.entries[0].archivedPrevious, true)
    assert.equal(listedAfter.entries[0].archiveState, 'archived')

    // Recovery: if index.json is lost, the primary JSON artifacts rebuild the ledger.
    await fs.rm(path.join(handoffDir, 'index.json'))
    const listedRecovered = await host.callTool('session_list_handoffs', {}, newAgent)
    assert.equal(listedRecovered.total, 1)
    assert.equal(listedRecovered.entries[0].archivedPrevious, true)
    assert.equal(host.state.created.length, 1)

    // Disposal removes tools, command and prompt guidance.
    host.dispose()
    assert.equal(host.tools.size, 0)
    assert.equal(host.commands.size, 0)
    assert.equal(host.sections.size, 0)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

function requireJson(file) {
  // Small synchronous read used only inside waitFor.
  return JSON.parse(readFileSync(file, 'utf8'))
}

test('auto_start=false creates an empty clean session and returns the pasteable prompt', async () => {
  const { root, host } = await setup({ config: { maxDepth: 10 } })
  try {
    const result = await host.callTool('session_handoff', handoffArgs({
      title: 'Manual start test', archive_previous: false, auto_start: false,
    }), host.oldAgent)
    checkOutput(host, 'session_handoff', result)
    assert.equal(result.status, 'created')
    assert.equal(host.state.prompts.length, 0)
    assert.ok(typeof result.handoffPrompt === 'string' && result.handoffPrompt.length > 100)
    assert.equal(result.archive.state, 'not_requested')
    const newSession = host.sessions.get(result.newSessionId)
    assert.equal(newSession.events.some(event => event.type === 'user/message'), false)
    assert.equal(newSession.title, 'Manual start test')
    const document = JSON.parse(await fs.readFile(result.handoffJsonFile, 'utf8'))
    assert.equal(document.auto_start, false)
    assert.equal(document.status, 'created')
    assert.equal(document.handoffPrompt, result.handoffPrompt)
    assert.match(result.uiLinkOrHint, /auto_start=false/)
    assert.ok(host.state.warnings.every(warning => typeof warning === 'string'))
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('prompt delivery failure is reported as start_failed with prompt, and does not archive the old session', async () => {
  const { root, host } = await setup()
  try {
    host.setFailPrompt(true)
    const result = await host.callTool('session_handoff', handoffArgs(), host.oldAgent)
    checkOutput(host, 'session_handoff', result)
    assert.equal(result.status, 'start_failed')
    assert.equal(result.archive.requested, true)
    assert.equal(result.archive.state, 'not_scheduled')
    assert.ok(result.archive.warning)
    assert.ok(result.handoffPrompt)
    assert.ok(result.warnings.some(warning => /Automatic start failed/.test(warning)))
    assert.equal(host.state.created.length, 1)
    assert.equal(host.state.prompts.length, 1)
    const doc = JSON.parse(await fs.readFile(result.handoffJsonFile, 'utf8'))
    assert.equal(doc.status, 'start_failed')
    assert.equal(doc.archive_state, 'not_scheduled')
    host.finishOldIdle()
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(host.state.archived.size, 0)
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('model override is validated and selected without changing the old session model', async () => {
  const { root, host } = await setup({ config: { maxDepth: 10 } })
  try {
    const before = host.oldAgent.model.current()
    const result = await host.callTool('session_handoff', handoffArgs({
      title: 'Model override', archive_previous: false, model: 'qwen-token-plan/qwen-max',
    }), host.oldAgent)
    checkOutput(host, 'session_handoff', result)
    assert.equal(result.status, 'started')
    assert.deepEqual(host.oldAgent.model.current(), before)
    const selection = host.state.modelChecks.find(entry => entry.target === result.newSessionId)?.selection
    assert.deepEqual(selection, { provider: 'qwen-token-plan', model: 'qwen-max' })
    assert.ok(host.state.modelChecks.some(entry => entry.target === result.newSessionId))
    assert.equal(JSON.stringify(host.state.created).includes('qwen-token-plan'), false) // create has no model field
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('invalid model fails before writing files or creating a session', async () => {
  const { root, host } = await setup({ config: { maxDepth: 10 } })
  try {
    await assert.rejects(
      host.callTool('session_handoff', handoffArgs({ model: 'missing/model-x', archive_previous: false }), host.oldAgent),
      error => /model "missing\/model-x" is not available/.test(String(error?.message)),
    )
    assert.equal(host.state.created.length, 0)
    let exists = true
    try { await fs.access(path.join(root, '.dsh', 'handoffs')) } catch { exists = false }
    assert.equal(exists, false)
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('session creation failure keeps the handoff files and leaves the old session intact', async () => {
  const { root, host } = await setup()
  try {
    host.setFailCreate(true)
    await assert.rejects(
      host.callTool('session_handoff', handoffArgs(), host.oldAgent),
      error => /failed to create a new session/.test(String(error?.message)),
    )
    assert.equal(host.state.created.length, 1)
    assert.equal(host.state.prompts.length, 0)
    assert.equal(host.state.archived.size, 0)
    const dir = path.join(root, '.dsh', 'handoffs')
    const names = await fs.readdir(dir)
    const jsons = names.filter(name => name.endsWith('.handoff.json'))
    const mds = names.filter(name => name.endsWith('.handoff.md'))
    assert.equal(jsons.length, 1)
    assert.equal(mds.length, 1)
    const doc = JSON.parse(await fs.readFile(path.join(dir, jsons[0]), 'utf8'))
    assert.equal(doc.status, 'failed')
    assert.equal(doc.newSessionId, null)
    assert.match(doc.error, /simulated session create failure/)
    assert.equal(names.includes('index.json'), false)
    assert.equal(JSON.stringify(await host.ctx.sessionQuery.readSession(host.oldSessionId)).includes('Start here'), false)
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('long titles are normalized by DSH and surfaced as a warning', async () => {
  const { root, host } = await setup({ config: { maxDepth: 10 } })
  try {
    const longTitle = '这是一段特别长的中文标题用于验证会话标题在 DSH 的字节上限下会被截断，同时插件会记录一条清晰的警告信息并保留原有交接内容。'
    const result = await host.callTool('session_handoff', handoffArgs({ title: longTitle, archive_previous: false }), host.oldAgent)
    checkOutput(host, 'session_handoff', result)
    assert.equal(result.status, 'started')
    assert.ok(result.warnings.some(warning => /title was normalized\/truncated/.test(warning)))
    const doc = JSON.parse(await fs.readFile(result.handoffJsonFile, 'utf8'))
    assert.equal(doc.title, host.sessions.get(result.newSessionId).title)
    assert.ok(Buffer.byteLength(doc.title, 'utf8') <= 80)
    host.dispose()
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
