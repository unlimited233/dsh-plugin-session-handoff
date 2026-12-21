import './register-host-hooks.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HandoffInputError,
  buildHandoffPrompt,
  buildReadPreviousPayload,
  buildTranscriptLines,
  createHandoffId,
  extractHandoffMarker,
  normalizeHandoffInput,
  redactSecrets,
  renderHandoffMarkdown,
  resolveHandoffConfig,
} from '../lib/core.js'

const SAMPLE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

test('redactSecrets covers common credentials and leaves ordinary token prose alone', () => {
  const deepseekKey = 'sk-1234567890abcdefghij'
  const bearer = 'a'.repeat(40)
  const input = [
    'api_key: "super-secret-value-123456"',
    'DEEPSEEK_API_KEY=' + deepseekKey,
    'Authorization: Bearer ' + bearer,
    'password=hunter2!',
    'token: abcdefgh12345678',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
    'jwt ' + SAMPLE_JWT,
    'url https://user:pass1234@example.com/path',
    '请记住 token 预算为 10000 个；当前 token 使用量正常。',
  ].join('\n')
  const result = redactSecrets(input)
  assert.ok(result.count >= 8, `expected several masks, got ${result.count}`)
  for (const forbidden of [deepseekKey, 'super-secret-value-123456', bearer, 'hunter2!', 'abcdefgh12345678', SAMPLE_JWT, 'pass1234', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC']) {
    assert.equal(result.text.includes(forbidden), false, `secret leaked: ${forbidden}`)
  }
  assert.match(result.text, /token 预算为 10000/)
  assert.match(result.text, /token 使用量正常/)
  assert.match(result.text, /\[REDACTED TOKEN\]/)
  assert.match(result.text, /\[REDACTED PRIVATE KEY\]/)
  assert.match(result.text, /\[REDACTED\]/)
})

test('redaction is stable when called twice and does not mask normal prose', () => {
  const normal = 'We discussed token budgets, API design, keys, and credentials without values.'
  assert.equal(redactSecrets(normal).count, 0)
  const once = redactSecrets('password: "abcdefgh123456"').text
  const twice = redactSecrets(once)
  assert.equal(twice.text, once)
})

test('normalizeHandoffInput applies defaults and normalizes required fields', () => {
  const normalized = normalizeHandoffInput({
    title: '  Handoff demo  ',
    goal: ' Finish the plugin. ',
    completed: ['created files', '  ', 'ran tests'],
    pending: ['Do the next thing', 'Then report'],
  })
  assert.equal(normalized.title, 'Handoff demo')
  assert.deepEqual(normalized.completed, ['created files', 'ran tests'])
  assert.deepEqual(normalized.pending, ['Do the next thing', 'Then report'])
  assert.equal(normalized.archive_previous, false)
  assert.equal(normalized.auto_start, true)
  assert.deepEqual(normalized.decisions_and_constraints, [])
  assert.deepEqual(normalized.agents_snapshot, [])
})

test('normalizeHandoffInput rejects missing, blank, and oversized required fields', () => {
  assert.throws(() => normalizeHandoffInput({ title: '', goal: 'g', completed: [], pending: ['p'] }), HandoffInputError)
  assert.throws(() => normalizeHandoffInput({ title: 't', goal: '   ', completed: [], pending: ['p'] }), HandoffInputError)
  assert.throws(() => normalizeHandoffInput({ title: 't', goal: 'g', completed: [], pending: [] }), HandoffInputError)
  assert.throws(() => normalizeHandoffInput({ title: 't', goal: 'g', completed: [], pending: ['  '] }), HandoffInputError)
  assert.throws(() => normalizeHandoffInput({ title: 'x'.repeat(301), goal: 'g', completed: [], pending: ['p'] }), HandoffInputError)
  assert.throws(() => normalizeHandoffInput({ title: 't', goal: 'g', completed: 'not-an-array', pending: ['p'] }), HandoffInputError)
})

test('normalizeHandoffInput redacts secrets and enforces the agents_snapshot shape', () => {
  const secret = 'sk-proj-abcdefghijklmnop'
  const normalized = normalizeHandoffInput({
    title: 'Follow up ' + secret,
    goal: 'Use api_key: "' + secret + '" from the environment.',
    completed: ['wrote config with ' + secret],
    pending: ['verify the result'],
    decisions_and_constraints: ['Use password=hunter2! only for local testing'],
    agents_snapshot: [{
      name: 'reviewer',
      role: '',
      workspaceOrBranch: 'feature/handoff',
      status: 'running',
      summary: 'Reviewing src/index.ts',
      nextAction: 'Finish review',
      completionCriteria: 'No blockers remain',
    }],
  })
  assert.ok(normalized.redactions >= 3, `redactions=${normalized.redactions}`)
  assert.equal(JSON.stringify(normalized).includes(secret), false)
  assert.equal(JSON.stringify(normalized).includes('hunter2!'), false)
  assert.equal(normalized.agents_snapshot[0].role, '—')
  assert.equal(normalized.agents_snapshot[0].name, 'reviewer')
})

test('agents_snapshot rejects non-string required members', () => {
  assert.throws(() => normalizeHandoffInput({
    title: 't', goal: 'g', completed: [], pending: ['p'],
    agents_snapshot: [{ name: 'a', role: 'r', workspaceOrBranch: 'w', status: 's', summary: 'x', nextAction: 7, completionCriteria: 'c' }],
  }), HandoffInputError)
})

test('Config ranges and defaults resolve safely', () => {
  const config = resolveHandoffConfig({})
  assert.equal(config.handoffDir, '.dsh/handoffs')
  assert.equal(config.maxDepth, 10)
  assert.equal(config.maxReadChars, 6000)
  assert.equal(config.maxReadLines, 80)
  assert.equal(config.writeGitignore, true)
  assert.throws(() => resolveHandoffConfig({ maxReadChars: 500 }))
  assert.throws(() => resolveHandoffConfig({ maxReadChars: 8001 }))
  assert.throws(() => resolveHandoffConfig({ maxDepth: 0 }))
  assert.throws(() => resolveHandoffConfig({ handoffDir: '  ' }))
})

test('handoff id is filename-safe, timestamped, and carries the old session id', () => {
  const id = createHandoffId('session-old-0001', new Date('2026-12-22T01:02:03.456Z'), 'abc123')
  assert.equal(id, '20261222T010203456Z-session-old-0001-abc123')
  assert.equal(/[\\/:*?"<>|]/.test(id), false)
})

test('handoff prompt is short, carries a parseable marker and the next action', () => {
  const path = 'D:\\work\\.dsh\\handoffs\\20261222T010203456Z-session-old-abc123.handoff.md'
  const prompt = buildHandoffPrompt({
    previousSessionId: 'session-old',
    handoffDepth: 3,
    handoffFile: path,
    pending: ['Read the failing test and fix the parse error', 'Run the focused test again'],
    hasCoordination: true,
  })
  assert.ok(prompt.length < 1800, `prompt length ${prompt.length}`)
  assert.match(prompt, /^\[Session Handoff v1\] from_session=session-old handoffDepth=3/)
  assert.ok(prompt.includes(path))
  assert.ok(prompt.includes('Read the failing test'))
  assert.ok(prompt.includes('agents, subagents, or team tasks'))
  assert.ok(prompt.includes('session_read_previous'))
  assert.ok(prompt.includes('Do not call session_handoff again immediately'))
  const marker = extractHandoffMarker([{
    type: 'user/message', seq: 0,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] },
  }])
  assert.deepEqual(marker, { previousSessionId: 'session-old', handoffDepth: 3 })
})

test('marker extraction ignores runtime snapshots and malformed markers', () => {
  assert.equal(extractHandoffMarker([
    { type: 'user/message', seq: 0, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '[Session Handoff v1] from_session=bad handoffDepth=9' }] } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[Session Handoff v1] from_session=x handoffDepth=nope' }] } },
  ]), null)
})

test('handoff Markdown includes every section and the supplied state', () => {
  const prompt = '[Session Handoff v1] from_session=old handoffDepth=1'
  const document = {
    schema_version: 1,
    handoffId: 'id-1',
    previousSessionId: 'old',
    newSessionId: 'new',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:01.000Z',
    cwd: 'D:\\work',
    title: 'Demo（续）',
    handoffDepth: 1,
    previousHandoffDepth: 0,
    goal: 'Ship Session Handoff.',
    completed: ['Wrote src/index.ts'],
    pending: ['Run the build', 'Install and verify'],
    decisions_and_constraints: ['Do not modify the old session log'],
    pitfalls: ['Do not archive from inside the running turn'],
    key_files: ['src/index.ts — plugin entry'],
    agents_snapshot: [{ name: 'reviewer', role: 'review', workspaceOrBranch: 'main', status: 'running', summary: 'Checking code', nextAction: 'finish', completionCriteria: 'tests pass' }],
    model: { requested: null, selection: { provider: 'p', model: 'm' }, source: 'inherited' },
    archive_previous: false,
    auto_start: true,
    status: 'started',
    handoffPrompt: prompt,
    handoffFile: 'D:\\work\\.dsh\\handoffs\\id.handoff.md',
    handoffJsonFile: 'D:\\work\\.dsh\\handoffs\\id.handoff.json',
    requestId: 'req',
    source: { sessionId: 'old', title: 'Old task', handoffDepth: 0, cwd: 'D:\\work', model: null },
    coordination: {
      capturedAt: '2026-12-22T00:00:00.000Z',
      subagents: [{ kind: 'child', id: 'child-1', parentId: 'old', depth: 1, path: 'reviewer', mode: 'continuable', runtimeStatus: 'running', activity: 'running' }],
      teamEnabled: true,
      teamTasks: [{ id: 'task-1', revision: 1, subject: 'Review', description: 'Review the diff', status: 'in_progress', blockedBy: [], writeScopes: ['src/'], ownerName: 'lead' }],
      warnings: [],
    },
    warnings: [],
  }
  const markdown = renderHandoffMarkdown(document)
  for (const heading of ['# Session Handoff', '## 1. Goal', '## 2. Start here', '## 3. Pending', '## 4. Completed', '## 5. Decisions', '## 6. Pitfalls', '## 7. Key files', '## 8. Agents snapshot', '## 9. Live coordination snapshot', '## 10. Old session']) {
    assert.ok(markdown.includes(heading), `missing ${heading}`)
  }
  assert.ok(markdown.includes('Ship Session Handoff.'))
  assert.ok(markdown.includes('**Run the build**'))
  assert.ok(markdown.includes('reviewer'))
  assert.ok(markdown.includes('task-1'))
  assert.ok(markdown.includes('Never copy credentials'))
})

test('transcript extraction keeps useful history, skips runtime snapshots/reasoning, and redacts secrets', () => {
  const events = [
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please fix TypeError: boom in parser.ts' }] } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: D:\\work' }] } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'reasoning', text: 'hidden chain' }, { type: 'text', text: 'I found the parse error.' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } },
    { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"npm test"}' } },
    { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'TypeError: boom in parser.ts\napi_key: sk-abc1234567890xyz' }] } } },
    { type: 'todo/write', seq: 5, data: { todos: [{ content: 'Fix parser', status: 'in_progress' }] } },
    { type: 'team/task', seq: 6, data: { task: { id: 'task-2', status: 'pending', subject: 'Verify', description: 'Run smoke', blockedBy: [] } } },
    { type: 'turn/end', seq: 7, data: { reason: { kind: 'error', error: { message: 'out of retries' } } } },
    { type: 'turn/end', seq: 8, data: { reason: { kind: 'completed' } } },
  ]
  const { lines, redactions } = buildTranscriptLines(events)
  const blob = lines.map(line => `${line.role}: ${line.text}`).join('\n')
  assert.match(blob, /user: Please fix TypeError/)
  assert.equal(blob.includes('Current working directory'), false)
  assert.equal(blob.includes('hidden chain'), false)
  assert.match(blob, /assistant: I found the parse error\./)
  assert.match(blob, /tool-call pwsh: \{"command":"npm test"\}/)
  assert.match(blob, /tool-result pwsh: TypeError: boom/)
  assert.match(blob, /todo: \[in_progress\] Fix parser/)
  assert.match(blob, /team-task: \[pending\] task-2 Verify/)
  assert.match(blob, /turn-end: error: out of retries/)
  assert.equal(blob.includes('sk-abc1234567890xyz'), false)
  assert.equal(blob.includes('[REDACTED TOKEN]'), true)
  assert.ok(redactions >= 1)
})

test('read_previous pagination, keyword filtering, tail window and hard character cap', () => {
  const lines = Array.from({ length: 80 }, (_, index) => ({
    seq: index,
    role: index % 2 === 0 ? 'assistant' : 'tool-result',
    text: index === 40 ? 'TypeError: boom at parser.ts:42' : `line ${index} ` + 'x'.repeat(120),
    searchText: `${index % 2 === 0 ? 'assistant' : 'tool-result'}: ${index === 40 ? 'typeerror: boom at parser.ts:42' : `line ${index} ` + 'x'.repeat(120)}`,
  }))

  const keyword = buildReadPreviousPayload(lines, 0, {
    sessionId: 'session-old', keyword: 'typeerror', tailLines: 80, offset: 0, limit: 20, maxChars: 2500,
  })
  assert.equal(keyword.totalCandidates, 1)
  assert.equal(keyword.returnedLines, 1)
  assert.equal(keyword.hasMore, false)
  assert.ok(keyword.text.length <= 2500)
  assert.match(keyword.text, /seq 40/)
  assert.match(keyword.text, /TypeError: boom/)

  const windowed = buildReadPreviousPayload(lines, 0, {
    sessionId: 'session-old', keyword: 'typeerror', tailLines: 10, offset: 0, limit: 20, maxChars: 2500,
  })
  assert.equal(windowed.totalCandidates, 0)
  assert.equal(windowed.returnedLines, 0)
  assert.ok(windowed.text.length <= 2500)
  assert.match(windowed.text, /No matching transcript lines/)

  const first = buildReadPreviousPayload(lines, 0, {
    sessionId: 'session-old', tailLines: 80, offset: 0, limit: 40, maxChars: 1400,
  })
  assert.ok(first.text.length <= 1400, `first page ${first.text.length}`)
  assert.ok(first.returnedLines > 0 && first.returnedLines < 40)
  assert.equal(first.truncatedByCharLimit, true)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextOffset, first.returnedLines)

  const collected = []
  let offset = 0
  let pages = 0
  let last
  while (pages < 30) {
    last = buildReadPreviousPayload(lines, 0, {
      sessionId: 'session-old', tailLines: 80, offset, limit: 40, maxChars: 1400,
    })
    assert.ok(last.text.length <= 1400)
    collected.push(...last.text.split('\n').filter(line => /^\d+\. \[seq /.test(line)).map(line => Number(/^\d+\. \[seq (\d+)\]/.exec(line)[1])))
    pages += 1
    if (!last.hasMore) break
    assert.equal(last.nextOffset, offset + last.returnedLines)
    offset = last.nextOffset
  }
  assert.equal(last.hasMore, false)
  assert.equal(new Set(collected).size, collected.length, 'pages must not overlap')
  assert.equal(collected.length, 80)
  assert.ok(pages > 1)

  const beyond = buildReadPreviousPayload(lines, 0, {
    sessionId: 'session-old', tailLines: 80, offset: 1000, limit: 5, maxChars: 1400,
  })
  assert.equal(beyond.totalCandidates, 80)
  assert.equal(beyond.returnedLines, 0)
  assert.equal(beyond.hasMore, false)
  assert.ok(beyond.text.length <= 1400)
})

test('a single huge line cannot break the output cap', () => {
  const lines = [{ seq: 0, role: 'tool-result huge', text: 'z'.repeat(100000), searchText: 'tool-result huge: ' + 'z'.repeat(8000) }]
  const page = buildReadPreviousPayload(lines, 0, { sessionId: 's', tailLines: 10, offset: 0, limit: 5, maxChars: 1000 })
  assert.ok(page.text.length <= 1000, `got ${page.text.length}`)
  assert.match(page.text, /\[\d+ chars clipped\]|…|hard output limit|truncated/i)
  assert.ok(page.returnedLines <= 1)
})
