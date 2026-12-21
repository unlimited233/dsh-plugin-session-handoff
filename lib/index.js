/**
 * Session Handoff — a Host-only Cordis plugin for DeepSeek Harness 0.3.0-rc.4.
 *
 * The plugin treats the new session as a clean consumer of two artifacts: a
 * human/model-readable Markdown handoff and a machine-readable JSON one. It
 * writes an atomic project-local ledger for depth/idempotency/association,
 * asks DSH to create a fresh ordinary session, applies the title and model,
 * and sends a short prompt that starts the new session's first turn. The old
 * session is never deleted and may be archived after its current turn ends.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools';
import { DEFAULT_HANDOFF_CONFIG, HANDOFF_MARKER_PREFIX, INPUT_LIMITS, READ_LIMITS, HandoffInputError, buildHandoffPrompt, buildReadPreviousPayload, buildTranscriptLines, clipText, createHandoffId, extractHandoffMarker, normalizeHandoffInput, normalizeSubagentCoordination, normalizeTeamTasks, redactSecrets, resolveHandoffConfig, safeError, sanitizeFreeText, stripUnsafeControls, } from './core.js';
import { depthForSession, ensureHandoffDirectory, entryFromHandoffDocument, handoffArtifactPaths, latestHandoffForSource, latestHandoffForTarget, ledgerPath, readHandoffDocument, readLedger, updateLedgerEntry, upsertLedgerEntry, writeHandoffArtifacts, } from './store.js';
export const name = 'session-handoff';
/** Services required for the complete, non-degraded operation. */
export const inject = [
    'tools',
    'systemPrompt',
    'sessionController',
    'sessionQuery',
    'workspaceRegistry',
    'workingDirectory',
    'agents',
    'llm',
];
/** Loader-owned tunables; defaults mirror DEFAULT_HANDOFF_CONFIG. */
export const Config = z.object({
    handoffDir: z.string().default(DEFAULT_HANDOFF_CONFIG.handoffDir)
        .description('Directory for handoff artifacts and index.json, relative to the session cwd or absolute.'),
    maxDepth: z.number().step(1).min(1).max(100).default(DEFAULT_HANDOFF_CONFIG.maxDepth)
        .description('Maximum handoffDepth a chain may reach. A call at or above this depth is refused.'),
    maxReadChars: z.number().step(1).min(1000).max(8000).default(DEFAULT_HANDOFF_CONFIG.maxReadChars)
        .description('Hard maximum characters returned by one session_read_previous call (1000–8000).'),
    maxReadLines: z.number().step(1).min(1).max(200).default(DEFAULT_HANDOFF_CONFIG.maxReadLines)
        .description('Maximum candidate lines a caller may request via limit (1–200).'),
    writeGitignore: z.boolean().default(DEFAULT_HANDOFF_CONFIG.writeGitignore)
        .description('Create a local .gitignore inside handoffDir when it does not exist.'),
});
const GUIDANCE = `## Session handoff
Call \`session_handoff\` only when the user explicitly asks to hand off / transfer to a new session, or when the context is clearly bloated and the work naturally splits into a new stage. Do not use it for an ordinary summary or for small tasks.

A handoff passes facts and a resumable breakpoint — never the chat transcript. Summarize the goal, concrete completed results (paths, commands, commits), ordered pending work (pending[0] is the immediate next action), decisions and constraints, pitfalls, key files, and subagent/Agent Teams state (workspace or branch, status, next action, completion criteria). Do not copy long code or logs, and never include API keys, tokens, passwords or other secrets.

After a successful handoff, reply briefly in the old session: "已转移到新会话 <newSessionId>，交接文件位于 <path>", list the first pending action, then end the turn immediately. Do not keep working in the old session and do not call session_handoff again.

In a session created by handoff, read the handoff file first, verify the working tree/key files (for example \`git status\`) and any agent/team state, then continue from pending[0] without redoing completed work. Do not bulk-read the old session log; only if a specific detail is missing, call \`session_read_previous\` (read-only, bounded: keyword, tailLines, offset, limit). The user can also trigger this flow with \`/handoff [note]\`.`;
const GUIDANCE_RETIREMENT = 'Session handoff is no longer available. Its instructions no longer apply.';
const SESSION_HANDOFF_DESCRIPTION = [
    'Create a brand-new ordinary DSH session from a concise, structured handoff.',
    'Persists a Markdown + JSON handoff under the session working directory, creates the new session with the same project/cwd and current model, applies the title, sends one short read-the-file prompt and starts its first turn by default.',
    'Use only when the user explicitly asks to hand off / transfer to a new session, or when context bloat makes a clean stage continuation the right move.',
    'The old session is preserved (never deleted); a ledger entry marks old -> new, and the old session is archived after this turn only when archive_previous=true. Never pass raw chat logs, large code, or secrets: pass facts, ordered pending work, and coordination state. Repeated calls from the same session return the existing handoff instead of creating another session.',
    'This Host tool cannot switch the browser view; the new session appears in the sidebar and uiLinkOrHint tells the user how to open it.',
].join(' ');
const READ_PREVIOUS_DESCRIPTION = [
    'Read-only, bounded lookup of a previous DSH session transcript for one missing detail (for example an exact error message or a decision that was not written into the handoff).',
    'Only human user messages, assistant text, tool calls/results, latest todo snapshots, team task updates, and abnormal turn ends are indexed; runtime/context snapshots and reasoning are skipped.',
    'Use keyword to filter inside the last tailLines lines, and offset/limit to paginate. The whole response is hard-capped by the configured maxReadChars (default 6000) and suspected secrets are redacted.',
    'Never use this to reload old history wholesale. Omit sessionId to read the predecessor recorded for the current handoff-created session.',
].join(' ');
const LIST_HANDOFFS_DESCRIPTION = 'List the handoff chain for the current working directory (old session -> new session, handoff file paths, time, depth, status, archive state). Read-only; reads only the plugin ledger and never modifies a session.';
const AGENT_SNAPSHOT_SCHEMA = {
    type: 'array',
    description: 'If subagents, parallel work, or Agent Teams tasks exist, one object per item with its current status and ownership facts. Match this with the auto-captured coordination snapshot in the handoff file.',
    items: {
        type: 'object',
        additionalProperties: false,
        properties: {
            name: { type: 'string', required: true, description: 'Agent or task name/path (for example "reviewer" or "research/docs").' },
            role: { type: 'string', required: true, description: 'Short role or task type; use "—" when not applicable.' },
            workspaceOrBranch: { type: 'string', required: true, description: 'Workspace directory and/or git branch/worktree this item owns; use "—" if none.' },
            status: { type: 'string', required: true, description: 'Current status (for example pending, running, blocked, completed, unknown).' },
            summary: { type: 'string', required: true, description: 'What it has done or is doing, with verifiable facts.' },
            nextAction: { type: 'string', required: true, description: 'What the new session should do next for this item; use "—" if none.' },
            completionCriteria: { type: 'string', required: true, description: 'How the new session can verify this item is complete.' },
        },
    },
};
const SESSION_HANDOFF_OUTPUT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        newSessionId: { type: 'string', required: true },
        previousSessionId: { type: 'string', required: true },
        handoffFile: { type: 'string', required: true },
        status: { type: 'string', required: true, enum: ['started', 'created', 'start_failed', 'already_handed_off'] },
        uiLinkOrHint: { type: 'string', required: true },
        handoffId: { type: 'string', required: true },
        handoffJsonFile: { type: 'string', required: true },
        handoffDepth: { type: 'integer', required: true },
        nextAction: { type: 'string', required: true },
        archive: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
                requested: { type: 'boolean', required: true },
                state: { type: 'string', required: true },
                warning: { type: 'string' },
            },
        },
        warnings: { type: 'array', required: true, items: { type: 'string' } },
        handoffPrompt: { type: 'string' },
        previousStatus: { type: 'string' },
    },
};
const READ_PREVIOUS_OUTPUT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        sessionId: { type: 'string', required: true },
        keyword: { type: 'string' },
        tailLines: { type: 'integer', required: true },
        offset: { type: 'integer', required: true },
        limit: { type: 'integer', required: true },
        totalCandidates: { type: 'integer', required: true },
        windowLines: { type: 'integer', required: true },
        returnedLines: { type: 'integer', required: true },
        hasMore: { type: 'boolean', required: true },
        nextOffset: { type: 'integer' },
        truncatedByCharLimit: { type: 'boolean', required: true },
        maxChars: { type: 'integer', required: true },
        redactions: { type: 'integer', required: true },
        text: { type: 'string', required: true },
    },
};
const LIST_HANDOFFS_OUTPUT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        directory: { type: 'string', required: true },
        total: { type: 'integer', required: true },
        returned: { type: 'integer', required: true },
        entries: {
            type: 'array',
            required: true,
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    handoffId: { type: 'string', required: true },
                    previousSessionId: { type: 'string', required: true },
                    newSessionId: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    createdAt: { type: 'string', required: true },
                    handoffDepth: { type: 'integer', required: true },
                    status: { type: 'string', required: true },
                    handoffFile: { type: 'string', required: true },
                    handoffJsonFile: { type: 'string', required: true },
                    archivedPrevious: { type: 'boolean', required: true },
                    archiveState: { type: 'string', required: true },
                },
            },
        },
        text: { type: 'string', required: true },
    },
};
/* -------------------------------------------------------------------------- */
/* Small host-facing helpers                                                   */
/* -------------------------------------------------------------------------- */
function samePath(left, right) {
    const a = path.resolve(left);
    const b = path.resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function isAbort(error) {
    if (!(error instanceof Error))
        return false;
    return error.name === 'AbortError' || error.code === 'ABORT_ERR';
}
async function resolveCurrentCwd(ctx, agent) {
    const remote = ctx.workingDirectory.host?.(agent.session);
    if (remote !== undefined) {
        throw new Error('session_handoff supports local-host sessions only; this session runs on execution host ' + remote.id);
    }
    const raw = ctx.workingDirectory.get(agent.session) || agent.session.header.cwd || '';
    if (raw.trim().length === 0) {
        throw new Error('session_handoff requires a session with a working directory');
    }
    const cwd = path.resolve(raw);
    try {
        const stat = await fs.stat(cwd);
        if (!stat.isDirectory())
            throw new Error(`working directory is not a directory: ${cwd}`);
    }
    catch (error) {
        if (error instanceof Error && !error.code)
            throw error;
        throw new Error(`working directory is unavailable: ${cwd} (${safeError(error)})`);
    }
    return cwd;
}
async function resolveTargetWorkspace(ctx, cwd, sourceSessionId) {
    let sourceWorkspace;
    try {
        sourceWorkspace = ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(sourceSessionId));
        if (sourceWorkspace !== undefined && samePath(sourceWorkspace.path, cwd))
            return { workspace: sourceWorkspace };
    }
    catch {
        // Continue to path lookup; a registry failure must not block the handoff.
    }
    try {
        const byPath = await ctx.workspaceRegistry.resolveByPath(cwd);
        if (byPath !== undefined && samePath(byPath.path, cwd))
            return { workspace: byPath };
    }
    catch {
        // An unregistered local directory is valid; the new session will be ungrouped.
    }
    if (sourceWorkspace !== undefined) {
        return {
            warning: `The current working directory (${cwd}) differs from the source Workspace root (${sourceWorkspace.path}), so the new session inherits the current directory but will not join that Workspace group.`,
        };
    }
    return {};
}
function sourcePreset(ctx, agent) {
    try {
        const presets = ctx.get('agentPresets');
        const preset = presets?.presetForSession?.(agent.session);
        return typeof preset === 'string' && preset.length > 0 ? preset : undefined;
    }
    catch {
        return undefined;
    }
}
function sourceTitle(ctx, agent) {
    try {
        const service = ctx.get('sessionTitle');
        const title = service?.get?.(agent.session)?.title;
        if (typeof title !== 'string')
            return null;
        return sanitizeFreeText(title, 300) || null;
    }
    catch {
        return null;
    }
}
async function planModel(ctx, current, requested, signal) {
    signal.throwIfAborted();
    if (requested === null) {
        if (current !== null) {
            return {
                selection: {
                    provider: current.provider,
                    model: current.model,
                    ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
                },
                source: 'inherited',
            };
        }
        return { selection: null, source: 'default' };
    }
    const raw = requested.trim();
    const candidates = [];
    const slash = raw.indexOf('/');
    if (slash > 0 && slash < raw.length - 1)
        candidates.push({ provider: raw.slice(0, slash), model: raw.slice(slash + 1) });
    if (current !== null && !candidates.some(candidate => candidate.provider === current.provider && candidate.model === raw)) {
        candidates.push({ provider: current.provider, model: raw });
    }
    let lastError;
    for (const candidate of candidates) {
        try {
            await ctx.llm.resolveModelInfo(candidate.provider, candidate.model, signal);
            const sameRoute = current !== null && current.provider === candidate.provider && current.model === candidate.model;
            return {
                selection: {
                    provider: candidate.provider,
                    model: candidate.model,
                    ...(sameRoute && current.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
                },
                source: 'requested',
            };
        }
        catch (error) {
            lastError = error;
            if (signal.aborted)
                throw error;
        }
    }
    throw new HandoffInputError([
        `model "${requested}" is not available${current === null ? '' : ` on the current provider "${current.provider}"`}; use a model id available there or the explicit form "<provider>/<model>"` +
            (lastError === undefined ? '' : ` (last check: ${safeError(lastError, 200)})`),
    ]);
}
function abortableSignal(signal, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('snapshot timed out')), timeoutMs);
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted)
        controller.abort(signal.reason);
    else
        signal.addEventListener('abort', onAbort, { once: true });
    return {
        combined: controller.signal,
        clear: () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        },
    };
}
async function collectCoordination(ctx, agent, signal) {
    const warnings = [];
    const capturedAt = new Date().toISOString();
    let subagentsRaw = [];
    let subagentsSnapshot = [];
    const subagents = ctx.get('subagents');
    if (subagents !== undefined) {
        const { combined, clear } = abortableSignal(signal, 2500);
        try {
            const rows = await subagents.listDescendants(agent.id, combined);
            subagentsRaw = rows;
            subagentsSnapshot = normalizeSubagentCoordination(rows, (id) => {
                try {
                    return ctx.agents.get(id)?.status ?? 'not-live';
                }
                catch {
                    return 'unknown';
                }
            });
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            warnings.push(`subagent tree could not be captured: ${safeError(error, 300)}`);
        }
        finally {
            clear();
        }
    }
    let teamEnabled = null;
    let rawTasks = [];
    const projections = ctx.get('sessionProjections');
    if (projections !== undefined) {
        try {
            const snapshot = projections.getProjections(agent.session, ['agentTeam']);
            const team = snapshot?.values?.agentTeam;
            if (team !== null && typeof team === 'object') {
                if (typeof team.enabled === 'boolean')
                    teamEnabled = team.enabled;
                if (Array.isArray(team.tasks))
                    rawTasks = team.tasks;
            }
        }
        catch {
            // Projection may be absent when Agent Teams is not composed; this is optional data.
        }
    }
    const teams = ctx.get('agentTeams');
    if (teams !== undefined) {
        try {
            const enabled = teams.isEnabled(agent);
            teamEnabled = enabled;
            if (enabled) {
                const liveTasks = teams.listTasks(agent);
                if (Array.isArray(liveTasks))
                    rawTasks = liveTasks;
            }
        }
        catch (error) {
            warnings.push(`team task board could not be captured: ${safeError(error, 300)}`);
        }
    }
    let capacity;
    if (subagents?.capacityOf !== undefined) {
        try {
            const value = subagents.capacityOf(agent);
            if (value !== undefined && Number.isFinite(value.running) && Number.isFinite(value.limit)) {
                capacity = { running: value.running, limit: value.limit };
            }
        }
        catch {
            // Capacity is optional metadata.
        }
    }
    void subagentsRaw;
    const snapshot = {
        capturedAt,
        subagents: subagentsSnapshot,
        teamEnabled,
        teamTasks: normalizeTeamTasks(rawTasks),
        warnings,
    };
    if (capacity !== undefined)
        snapshot.capacity = capacity;
    return snapshot;
}
function uiHint(ctx, title, newSessionId, status) {
    let base;
    try {
        const web = ctx.get('webApp');
        const advertised = web?.getAdvertisedUrl?.();
        if (typeof advertised === 'string' && advertised.length > 0)
            base = advertised;
    }
    catch {
        // Optional UI helper; no effect on the handoff.
    }
    const open = base === undefined ? '' : ` Web 界面：${base}。`;
    const stage = status === 'started'
        ? '首条交接指令已被接受，正在启动它的第一轮。'
        : status === 'created'
            ? '未自动启动（auto_start=false）：新会话是空白会话，可能需先在侧栏/新建会话处选中它，再手动发送 handoffPrompt。'
            : status === 'start_failed'
                ? '新会话已创建，但自动启动失败；请手动发送 handoffPrompt。'
                : '此前已交接，本次没有再次创建会话。';
    return `新会话「${title}」(${newSessionId}) ${status === 'already_handed_off' ? '已存在' : '已创建'}；${stage}${open} DSH 0.3.0-rc.4 没有会话 URL 深链，Host 插件也不能切换浏览器视图；请从侧栏点选该会话（标题：${title}）。`;
}
function listText(cwd, directory, total, entries) {
    const lines = [
        `Session handoffs for ${cwd}`,
        `Directory: ${directory}`,
        `Index: ${ledgerPath(directory)}`,
        `Showing latest ${entries.length} of ${total} recorded handoff(s).`,
        '---',
    ];
    if (entries.length === 0) {
        lines.push('No handoffs have been recorded for this working directory yet.');
        return lines.join('\n');
    }
    for (const [index, entry] of entries.entries()) {
        lines.push(`${index + 1}. ${entry.createdAt} | depth ${entry.handoffDepth} | status ${entry.status} | archived=${entry.archivedPrevious}`);
        lines.push(`   ${entry.previousSessionId} -> ${entry.newSessionId}`);
        lines.push(`   title: ${entry.title}`);
        lines.push(`   file: ${entry.handoffFile}`);
        lines.push(`   json: ${entry.handoffJsonFile}`);
        lines.push(`   handoffId: ${entry.handoffId}; archive: ${entry.archiveState}`);
    }
    return lines.join('\n');
}
function listEntryFromLedger(entry) {
    if (typeof entry.newSessionId !== 'string' || entry.newSessionId.length === 0)
        return null;
    return {
        handoffId: entry.handoffId,
        previousSessionId: entry.previousSessionId,
        newSessionId: entry.newSessionId,
        title: entry.title,
        createdAt: entry.createdAt,
        handoffDepth: entry.handoffDepth,
        status: entry.status,
        handoffFile: entry.handoffFile,
        handoffJsonFile: entry.handoffJsonFile,
        archivedPrevious: entry.archivedPrevious,
        archiveState: entry.archiveState,
    };
}
function parseReadArgs(args, maxReadLines) {
    const violations = [];
    let sessionId;
    if (args.sessionId !== undefined) {
        if (typeof args.sessionId !== 'string')
            violations.push('sessionId must be a string');
        else {
            const value = stripUnsafeControls(args.sessionId).trim();
            if (value.length === 0)
                violations.push('sessionId must not be empty when supplied');
            else if (value.length > READ_LIMITS.maxSessionIdChars)
                violations.push(`sessionId must be at most ${READ_LIMITS.maxSessionIdChars} characters`);
            else if (/[\r\n\0]/.test(value))
                violations.push('sessionId must be a single line');
            else
                sessionId = value;
        }
    }
    let keyword;
    if (args.keyword !== undefined) {
        if (typeof args.keyword !== 'string')
            violations.push('keyword must be a string');
        else {
            const value = stripUnsafeControls(args.keyword).trim();
            if (value.length > READ_LIMITS.maxKeywordChars)
                violations.push(`keyword must be at most ${READ_LIMITS.maxKeywordChars} characters`);
            else if (value.length > 0)
                keyword = value;
        }
    }
    const integer = (name, fallback, min, max) => {
        const value = args[name] ?? fallback;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
            violations.push(`${name} must be an integer from ${min} through ${max}`);
            return fallback;
        }
        return value;
    };
    const tailLines = integer('tailLines', READ_LIMITS.defaultTailLines, 1, READ_LIMITS.maxTailLines);
    const offset = integer('offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = integer('limit', Math.min(READ_LIMITS.defaultLimit, maxReadLines), 1, maxReadLines);
    if (violations.length > 0)
        throw new ToolArgsError(violations);
    return { ...(sessionId === undefined ? {} : { sessionId }), ...(keyword === undefined ? {} : { keyword }), tailLines, offset, limit };
}
/* -------------------------------------------------------------------------- */
/* Plugin entry                                                                */
/* -------------------------------------------------------------------------- */
export function apply(ctx, rawConfig = {}) {
    const config = resolveHandoffConfig(rawConfig);
    let disposed = false;
    const active = new Map();
    ctx.effect(() => () => { disposed = true; }, 'session-handoff disposal flag');
    ctx.effect(() => ctx.systemPrompt.section({
        name: 'session-handoff:guidance',
        order: 4500,
        interpolate: false,
        text: GUIDANCE,
        retirement: GUIDANCE_RETIREMENT,
    }), 'session-handoff guidance');
    async function currentMarker(sessionId) {
        try {
            const snapshot = await ctx.sessionQuery.readSession(sessionId);
            return extractHandoffMarker(snapshot.events);
        }
        catch {
            return null;
        }
    }
    async function alreadyResult(entry, directory, sourceAgent) {
        const document = await readHandoffDocument(entry.handoffJsonFile);
        const newSessionId = entry.newSessionId;
        const title = document?.title ?? entry.title;
        const nextAction = clipText(document?.pending?.[0] ?? 'Read the handoff file to continue.', 1000);
        const warnings = [...(document?.warnings ?? [])];
        const archive = {
            requested: entry.archiveRequested,
            state: entry.archiveState,
        };
        if (archive.state === 'scheduled_after_turn_end' || archive.state === 'pending') {
            archive.warning = 'The previous-session archive is still pending or was interrupted; check the ledger/archive manually if it does not complete.';
        }
        else if (archive.state === 'failed') {
            archive.warning = 'The previous-session archive failed; the old session remains intact and unarchived.';
        }
        const result = {
            newSessionId,
            previousSessionId: entry.previousSessionId,
            handoffFile: entry.handoffFile,
            status: 'already_handed_off',
            uiLinkOrHint: uiHint(ctx, title, newSessionId, 'already_handed_off'),
            handoffId: entry.handoffId,
            handoffJsonFile: entry.handoffJsonFile,
            handoffDepth: entry.handoffDepth,
            nextAction,
            archive,
            warnings,
            previousStatus: entry.status,
        };
        if (document?.handoffPrompt !== undefined && entry.status !== 'started')
            result.handoffPrompt = document.handoffPrompt;
        void sourceAgent;
        void directory;
        return result;
    }
    function scheduleArchive(sourceAgent, sourceId, handoffId, directory) {
        if (disposed)
            return;
        void (async () => {
            try {
                await sourceAgent.whenIdle();
                if (disposed)
                    return;
                await ctx.workspaceRegistry.archiveSession(sourceId, { stopActivity: true });
                if (disposed)
                    return;
                const now = new Date();
                const documentFile = handoffArtifactPaths(directory, handoffId).handoffJsonFile;
                const document = await readHandoffDocument(documentFile);
                if (document !== undefined) {
                    document.archived_previous = true;
                    document.archive_state = 'archived';
                    document.updatedAt = now.toISOString();
                    await writeHandoffArtifacts(document).catch(() => undefined);
                }
                await updateLedgerEntry(directory, handoffId, entry => ({
                    ...entry,
                    archivedPrevious: true,
                    archiveState: 'archived',
                    updatedAt: now.toISOString(),
                }), now).catch(() => undefined);
            }
            catch (error) {
                if (disposed)
                    return;
                const failure = safeError(error, 400);
                try {
                    ctx.logger?.warn?.(`session-handoff: failed to archive previous session ${sourceId}: ${failure}`);
                }
                catch { }
                const now = new Date();
                const documentFile = handoffArtifactPaths(directory, handoffId).handoffJsonFile;
                try {
                    const document = await readHandoffDocument(documentFile);
                    if (document !== undefined) {
                        document.archived_previous = false;
                        document.archive_state = 'failed';
                        document.updatedAt = now.toISOString();
                        document.warnings.push(`Archive of the previous session failed; it remains intact and unarchived. ${failure}`);
                        await writeHandoffArtifacts(document);
                    }
                    await updateLedgerEntry(directory, handoffId, entry => ({
                        ...entry,
                        archivedPrevious: false,
                        archiveState: 'failed',
                        updatedAt: now.toISOString(),
                    }), now);
                }
                catch {
                    // Best effort: the session and primary handoff artifacts already exist.
                }
            }
        })();
    }
    async function performHandoff(args, exec) {
        if (disposed)
            throw new Error('session-handoff is unloading; retry after the plugin reloads');
        const agent = exec.agent;
        if (agent === undefined)
            throw new ToolContextUnavailableError('session_handoff requires a calling agent');
        exec.signal.throwIfAborted();
        const sourceId = agent.session.id;
        const cwd = await resolveCurrentCwd(ctx, agent);
        const directory = path.resolve(cwd, config.handoffDir);
        // Same-process serialization for one source session. A second call waits,
        // re-reads the ledger and returns the already-created handoff.
        const previous = active.get(sourceId);
        if (previous !== undefined)
            await previous;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        active.set(sourceId, gate);
        let abortedAfterCreate = false;
        try {
            exec.signal.throwIfAborted();
            const currentLedger = await readLedger(directory);
            const existing = latestHandoffForSource(currentLedger, sourceId);
            if (existing !== undefined)
                return await alreadyResult(existing, directory, agent);
            let currentDepth = depthForSession(currentLedger, sourceId);
            if (currentDepth === 0) {
                const marker = await currentMarker(sourceId);
                if (marker !== null)
                    currentDepth = Math.max(currentDepth, marker.handoffDepth);
            }
            if (currentDepth >= config.maxDepth) {
                throw new Error(`session_handoff refused: handoffDepth limit reached (${currentDepth}/${config.maxDepth}). No new session was created. Confirm with the user; they may raise the session-handoff maxDepth config before trying again.`);
            }
            let normalized;
            try {
                normalized = normalizeHandoffInput(args);
            }
            catch (error) {
                if (error instanceof HandoffInputError)
                    throw new ToolArgsError([...error.violations]);
                throw error;
            }
            exec.signal.throwIfAborted();
            const requestedModel = normalized.model;
            const sourceSelection = agent.model.current() ?? null;
            const modelPlan = await planModel(ctx, sourceSelection, requestedModel, exec.signal);
            const workspaceInfo = await resolveTargetWorkspace(ctx, cwd, sourceId);
            const preset = sourcePreset(ctx, agent);
            const titleAtSource = sourceTitle(ctx, agent);
            const coordination = await collectCoordination(ctx, agent, exec.signal);
            exec.signal.throwIfAborted();
            const warnings = [];
            if (normalized.redactions > 0)
                warnings.push(`Redacted ${normalized.redactions} suspected secret(s) before saving.`);
            if (workspaceInfo.warning !== undefined)
                warnings.push(workspaceInfo.warning);
            for (const warning of coordination.warnings)
                warnings.push(`Coordination snapshot: ${warning}`);
            const now = new Date();
            let handoffId = '';
            let handoffFile = '';
            let handoffJsonFile = '';
            for (let attempt = 0; attempt < 8; attempt += 1) {
                const candidate = createHandoffId(sourceId, now);
                const paths = handoffArtifactPaths(directory, candidate);
                let occupied = false;
                try {
                    await fs.access(paths.handoffFile);
                    occupied = true;
                }
                catch { }
                try {
                    await fs.access(paths.handoffJsonFile);
                    occupied = true;
                }
                catch { }
                if (!occupied) {
                    handoffId = candidate;
                    handoffFile = paths.handoffFile;
                    handoffJsonFile = paths.handoffJsonFile;
                    break;
                }
            }
            if (handoffId.length === 0)
                throw new Error('session_handoff could not allocate a unique handoff id in ' + directory);
            const hasCoordination = normalized.agents_snapshot.length > 0
                || coordination.subagents.length > 0
                || coordination.teamTasks.length > 0;
            const handoffPrompt = buildHandoffPrompt({
                previousSessionId: sourceId,
                handoffDepth: currentDepth + 1,
                handoffFile,
                pending: normalized.pending,
                hasCoordination,
            });
            const requestId = randomUUID();
            const createdAt = now.toISOString();
            const normalizedTitle = normalized.title;
            const document = {
                schema_version: 1,
                handoffId,
                previousSessionId: sourceId,
                newSessionId: null,
                createdAt,
                updatedAt: createdAt,
                cwd,
                title: normalizedTitle,
                handoffDepth: currentDepth + 1,
                previousHandoffDepth: currentDepth,
                goal: normalized.goal,
                completed: normalized.completed,
                pending: normalized.pending,
                decisions_and_constraints: normalized.decisions_and_constraints,
                pitfalls: normalized.pitfalls,
                key_files: normalized.key_files,
                agents_snapshot: normalized.agents_snapshot,
                model: { requested: normalized.model, selection: modelPlan.selection, source: modelPlan.source },
                archive_previous: normalized.archive_previous,
                auto_start: normalized.auto_start,
                status: 'prepared',
                handoffPrompt,
                handoffFile,
                handoffJsonFile,
                requestId,
                source: {
                    sessionId: sourceId,
                    title: titleAtSource,
                    handoffDepth: currentDepth,
                    cwd,
                    model: sourceSelection === null ? null : {
                        provider: sourceSelection.provider,
                        model: sourceSelection.model,
                        ...(sourceSelection.reasoningEffort === undefined ? {} : { reasoningEffort: sourceSelection.reasoningEffort }),
                    },
                },
                coordination,
                warnings,
            };
            await ensureHandoffDirectory(directory, cwd, config.writeGitignore);
            await writeHandoffArtifacts(document);
            exec.signal.throwIfAborted();
            let createdNewSessionId;
            try {
                const request = workspaceInfo.workspace !== undefined
                    ? {
                        workspaceId: workspaceInfo.workspace.id,
                        ...(preset === undefined ? {} : { agentPreset: preset }),
                    }
                    : {
                        cwd,
                        ...(preset === undefined ? {} : { agentPreset: preset }),
                    };
                const created = await ctx.sessionController.create(request);
                createdNewSessionId = created.sessionId;
            }
            catch (error) {
                const failure = safeError(error, 800);
                document.status = 'failed';
                document.error = failure;
                document.updatedAt = new Date().toISOString();
                document.warnings = [...warnings, 'New-session creation failed. The handoff files were kept and the old session was not changed.'];
                await writeHandoffArtifacts(document).catch(() => undefined);
                throw new Error(`session_handoff failed to create a new session; handoff files were kept at ${handoffFile}: ${failure}`);
            }
            document.newSessionId = createdNewSessionId;
            document.status = 'created';
            document.updatedAt = new Date().toISOString();
            await writeHandoffArtifacts(document);
            let ledgerFailure;
            try {
                await upsertLedgerEntry(directory, entryFromHandoffDocument(document), new Date());
            }
            catch (error) {
                ledgerFailure = safeError(error, 300);
                ctx.logger?.warn?.(`session-handoff: could not write ledger entry: ${ledgerFailure}`);
            }
            // Title: DSH may normalize or truncate it (the shipped title budget is 80 bytes).
            let acceptedTitle = normalizedTitle;
            try {
                const renamed = await ctx.sessionController.rename({ sessionId: createdNewSessionId, title: normalizedTitle });
                acceptedTitle = renamed.title;
                if (acceptedTitle !== normalizedTitle) {
                    warnings.push(`New-session title was normalized/truncated by DSH to: ${acceptedTitle}`);
                }
            }
            catch (error) {
                warnings.push(`Could not set the new-session title; DSH may show an automatic title instead. ${safeError(error, 300)}`);
            }
            document.title = acceptedTitle;
            // Model: select directly on the new Agent, never through selectModel() which
            // also saves the global default. The requested/inherited route was checked above.
            let preflightError;
            if (modelPlan.selection !== null) {
                const newAgent = ctx.agents.get(createdNewSessionId);
                if (newAgent === undefined) {
                    preflightError = 'The new session Agent was not available for model selection.';
                }
                else {
                    try {
                        newAgent.model.select(modelPlan.selection);
                    }
                    catch (error) {
                        preflightError = `The new session could not use the requested model: ${safeError(error, 300)}`;
                    }
                }
            }
            let resultStatus;
            if (preflightError !== undefined) {
                resultStatus = 'start_failed';
                document.error = preflightError;
                warnings.push(preflightError);
            }
            else if (!normalized.auto_start) {
                resultStatus = 'created';
            }
            else {
                try {
                    const receipt = await ctx.sessionController.prompt({
                        requestId,
                        sessionId: createdNewSessionId,
                        mode: 'queue',
                        content: [{ type: 'text', text: handoffPrompt }],
                    }, exec.signal);
                    if (receipt.accepted !== true)
                        throw new Error('DSH did not acknowledge the handoff prompt');
                    resultStatus = 'started';
                }
                catch (error) {
                    resultStatus = 'start_failed';
                    document.error = safeError(error, 500);
                    warnings.push(`Automatic start failed: ${safeError(error, 400)}. Send the returned handoffPrompt manually or open the new session and paste it.`);
                    if (exec.signal.aborted)
                        abortedAfterCreate = true;
                }
            }
            const canArchive = normalized.archive_previous && (resultStatus === 'started' || resultStatus === 'created');
            if (normalized.archive_previous && !canArchive) {
                warnings.push('The previous session was not archived because automatic start did not complete.');
            }
            if (ledgerFailure !== undefined)
                warnings.push(`Ledger update failed (the handoff files remain recoverable): ${ledgerFailure}`);
            document.status = resultStatus;
            document.warnings = warnings;
            document.archived_previous = false;
            document.archive_state = normalized.archive_previous
                ? (canArchive ? 'scheduled_after_turn_end' : 'not_scheduled')
                : 'not_requested';
            document.updatedAt = new Date().toISOString();
            await writeHandoffArtifacts(document).catch((error) => {
                ctx.logger?.warn?.(`session-handoff: final handoff write failed: ${safeError(error, 300)}`);
            });
            try {
                await upsertLedgerEntry(directory, entryFromHandoffDocument(document), new Date());
            }
            catch (error) {
                ctx.logger?.warn?.(`session-handoff: final ledger write failed: ${safeError(error, 300)}`);
            }
            if (canArchive)
                scheduleArchive(agent, sourceId, handoffId, directory);
            const archive = {
                requested: normalized.archive_previous,
                state: document.archive_state,
            };
            if (normalized.archive_previous && !canArchive) {
                archive.warning = 'Previous session was left intact and unarchived because automatic start did not complete.';
            }
            const finalStatus = resultStatus;
            const result = {
                newSessionId: createdNewSessionId,
                previousSessionId: sourceId,
                handoffFile,
                status: finalStatus,
                uiLinkOrHint: uiHint(ctx, acceptedTitle, createdNewSessionId, finalStatus),
                handoffId,
                handoffJsonFile,
                handoffDepth: document.handoffDepth,
                nextAction: clipText(document.pending[0] ?? '', 1000),
                archive,
                warnings,
            };
            if (resultStatus !== 'started')
                result.handoffPrompt = handoffPrompt;
            if (abortedAfterCreate)
                throw exec.signal.reason ?? new Error('session_handoff was cancelled after the new session was created');
            return result;
        }
        finally {
            release();
            if (active.get(sourceId) === gate)
                active.delete(sourceId);
        }
    }
    ctx.effect(() => ctx.tools.register(defineTool({
        name: 'session_handoff',
        host: 'independent',
        description: SESSION_HANDOFF_DESCRIPTION,
        parameters: {
            title: {
                type: 'string', required: true,
                description: 'Title for the new session (for example the original task name plus "（续）"). DSH enforces its own byte limit, so a long title may be truncated.',
            },
            goal: {
                type: 'string', required: true,
                description: 'Current overall goal in one to three sentences.',
            },
            completed: {
                type: 'array', required: true, items: { type: 'string' },
                description: 'Completed key results with verifiable facts (file paths, commands, commits). No chat transcripts, long code, or secrets.',
            },
            pending: {
                type: 'array', required: true, items: { type: 'string' },
                description: 'Ordered next steps. The first item is the action the new session must take first.',
            },
            decisions_and_constraints: {
                type: 'array', items: { type: 'string' },
                description: 'Settled technical decisions, user preferences, and explicit prohibitions.',
            },
            pitfalls: {
                type: 'array', items: { type: 'string' },
                description: 'Pitfalls and failed attempts the new session should not repeat.',
            },
            key_files: {
                type: 'array', items: { type: 'string' },
                description: 'Key file path and a one-line purpose for each; do not paste source code.',
            },
            agents_snapshot: AGENT_SNAPSHOT_SCHEMA,
            model: {
                type: 'string',
                description: 'Optional model for the new session: "<provider>/<model>" or a model id accepted by the current provider. Omit to inherit the current session model (without changing the global default).',
            },
            archive_previous: {
                type: 'boolean', default: false,
                description: 'Archive (hide, never delete) the old session after this turn ends. Defaults to false. DSH stops any remaining old-session jobs/subagents when archiving.',
            },
            auto_start: {
                type: 'boolean', default: true,
                description: 'Send the short handoff prompt to the new session and start its first turn immediately. Defaults to true. When false, paste the returned handoffPrompt manually.',
            },
        },
        output: {
            schema: SESSION_HANDOFF_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
            try {
                return await performHandoff(args, exec);
            }
            catch (error) {
                if (error instanceof HandoffInputError)
                    throw new ToolArgsError([...error.violations]);
                throw error;
            }
        },
    })), 'session-handoff: session_handoff');
    ctx.effect(() => ctx.tools.register(defineTool({
        name: 'session_read_previous',
        host: 'independent',
        isConcurrencySafe: () => true,
        description: READ_PREVIOUS_DESCRIPTION,
        parameters: {
            sessionId: { type: 'string', description: 'Target session id. Omit to use the predecessor recorded by the current handoff-created session.' },
            keyword: { type: 'string', description: 'Case-insensitive literal filter applied inside the selected tailLines window.' },
            tailLines: {
                type: 'integer', default: READ_LIMITS.defaultTailLines,
                description: `Search only the most recent N rendered transcript lines (default ${READ_LIMITS.defaultTailLines}, max ${READ_LIMITS.maxTailLines}). Increase it to look further back.`,
            },
            offset: { type: 'integer', default: 0, description: 'Zero-based offset into the candidate lines after the keyword filter.' },
            limit: {
                type: 'integer', default: READ_LIMITS.defaultLimit,
                description: `Maximum candidate lines to return (default ${Math.min(READ_LIMITS.defaultLimit, config.maxReadLines)}, max ${config.maxReadLines}). Output characters are still hard-capped at ${config.maxReadChars}.`,
            },
        },
        output: {
            schema: READ_PREVIOUS_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute(args, exec) {
            if (exec.agent === undefined)
                throw new ToolContextUnavailableError('session_read_previous requires a calling agent');
            exec.signal.throwIfAborted();
            const parsed = parseReadArgs(args, config.maxReadLines);
            const agent = exec.agent;
            const cwd = await resolveCurrentCwd(ctx, agent);
            const directory = path.resolve(cwd, config.handoffDir);
            let targetSessionId = parsed.sessionId;
            if (targetSessionId === undefined) {
                const ledger = await readLedger(directory);
                const previousEntry = latestHandoffForTarget(ledger, agent.id);
                if (previousEntry !== undefined)
                    targetSessionId = previousEntry.previousSessionId;
                else {
                    const marker = await currentMarker(agent.id);
                    if (marker !== null)
                        targetSessionId = marker.previousSessionId;
                }
            }
            if (targetSessionId === undefined) {
                throw new Error('session_read_previous: no predecessor is recorded for this session in the current workspace ledger. Pass sessionId explicitly to read a specific prior session.');
            }
            exec.signal.throwIfAborted();
            let snapshot;
            try {
                snapshot = await ctx.sessionQuery.readSession(targetSessionId);
            }
            catch (error) {
                throw new Error(`session_read_previous: cannot read session "${targetSessionId}": ${safeError(error, 400)}`);
            }
            exec.signal.throwIfAborted();
            const extracted = buildTranscriptLines(snapshot.events);
            return buildReadPreviousPayload(extracted.lines, extracted.redactions, {
                sessionId: targetSessionId,
                ...(parsed.keyword === undefined ? {} : { keyword: parsed.keyword }),
                tailLines: parsed.tailLines,
                offset: parsed.offset,
                limit: parsed.limit,
                maxChars: config.maxReadChars,
            });
        },
    })), 'session-handoff: session_read_previous');
    ctx.effect(() => ctx.tools.register(defineTool({
        name: 'session_list_handoffs',
        host: 'independent',
        isConcurrencySafe: () => true,
        description: LIST_HANDOFFS_DESCRIPTION,
        parameters: {
            limit: { type: 'integer', default: 20, description: 'Maximum number of newest handoff entries to return (1-100, default 20).' },
        },
        output: {
            schema: LIST_HANDOFFS_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute(args, exec) {
            if (exec.agent === undefined)
                throw new ToolContextUnavailableError('session_list_handoffs requires a calling agent');
            let limit = args.limit ?? 20;
            if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
                throw new ToolArgsError(['limit must be an integer from 1 through 100']);
            }
            const cwd = await resolveCurrentCwd(ctx, exec.agent);
            const directory = path.resolve(cwd, config.handoffDir);
            const ledger = await readLedger(directory);
            const all = ledger.handoffs
                .map(listEntryFromLedger)
                .filter((entry) => entry !== null)
                .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.handoffId.localeCompare(left.handoffId));
            const entries = all.slice(0, limit);
            return {
                directory,
                total: all.length,
                returned: entries.length,
                entries,
                text: listText(cwd, directory, all.length, entries),
            };
        },
    })), 'session-handoff: session_list_handoffs');
    const commandDefinition = {
        definitionId: 'dsh-plugin-session-handoff',
        name: 'handoff',
        description: '把当前任务精炼交接给一个全新会话',
        input: { hint: '[可选备注]' },
        handler: (invocation) => {
            if (disposed)
                return { kind: 'error', text: 'Session handoff is unloading; try again after it reloads.' };
            if (invocation.signal.aborted)
                return { kind: 'error', text: '交接已取消。' };
            const note = stripUnsafeControls(invocation.rawInput).trim();
            if (note.length > 2000)
                return { kind: 'error', text: '备注过长（最多 2000 个字符）。' };
            const text = [
                '<session_handoff_request>',
                '用户通过 /handoff 请求把当前会话交接给一个全新会话。请先整理状态，然后调用一次 session_handoff 工具完成交接。',
                '要求：title 清晰；goal 用 1-3 句；completed 与 pending 具体可核验，pending[0] 必须是新会话立刻要做的第一件事；写清 decisions_and_constraints、pitfalls 和 key_files；如果有子代理或 Agent Teams 任务，请填写 agents_snapshot（name / role / workspaceOrBranch / status / summary / nextAction / completionCriteria）。',
                '只传事实与断点，不复制聊天流水账、大段代码或任何密钥、Token、密码。',
                '工具返回后：若 status 为 started / created / start_failed，只简洁告诉用户新会话 ID、标题、交接文件路径与下一步首项动作，然后立即结束本回合，不要在旧会话继续干活；若 status 为 already_handed_off，同样立即结束。',
                note.length === 0 ? '用户没有附加备注。' : `用户备注：${redactSecrets(note).text}`,
                '</session_handoff_request>',
            ].join('\n');
            try {
                invocation.agent.followup(createUserMessage({
                    content: [{ type: 'text', text }],
                    source: { kind: 'user' },
                }));
            }
            catch (error) {
                return { kind: 'error', text: `无法启动交接：${safeError(error, 400)}` };
            }
            return { kind: 'success', text: '已请求交接：正在根据当前会话、待办与子代理状态生成交接并创建新会话…' };
        },
    };
    const commands = ctx.get('commands');
    if (commands !== undefined) {
        ctx.effect(() => commands.register(commandDefinition), 'session-handoff: /handoff command');
    }
    else {
        ctx.inject(['commands'], (commandCtx) => {
            const late = commandCtx.get('commands');
            if (late !== undefined)
                commandCtx.effect(() => late.register(commandDefinition), 'session-handoff: /handoff command');
        });
    }
}
export { DEFAULT_HANDOFF_CONFIG, INPUT_LIMITS, READ_LIMITS, HANDOFF_MARKER_PREFIX };
