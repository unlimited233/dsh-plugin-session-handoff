/**
 * Pure values and presentation helpers for Session Handoff.
 *
 * This module has no DSH service dependencies: it validates and redacts the
 * handoff payload, renders the Markdown/JSON artifacts and the clean-session
 * prompt, extracts bounded transcript pages, and recognizes handoff markers.
 */
import type { ModelSelection } from './host-types.js';
export interface HandoffConfig {
    handoffDir: string;
    maxDepth: number;
    maxReadChars: number;
    maxReadLines: number;
    writeGitignore: boolean;
}
export declare const DEFAULT_HANDOFF_CONFIG: HandoffConfig;
export interface RawHandoffConfig {
    handoffDir?: unknown;
    maxDepth?: unknown;
    maxReadChars?: unknown;
    maxReadLines?: unknown;
    writeGitignore?: unknown;
}
/** Validate Loader-supplied values again so direct callers get the same bounds. */
export declare function resolveHandoffConfig(raw?: RawHandoffConfig): HandoffConfig;
export declare const INPUT_LIMITS: {
    readonly titleChars: 300;
    readonly goalChars: 4000;
    readonly listItems: 60;
    readonly listItemChars: 3000;
    readonly keyFileItems: 80;
    readonly keyFileChars: 1200;
    readonly agentItems: 30;
    readonly agentFieldChars: 1000;
    readonly modelChars: 200;
    readonly totalJsonChars: number;
};
export declare const READ_LIMITS: {
    readonly defaultTailLines: 300;
    readonly maxTailLines: 5000;
    readonly defaultLimit: 20;
    readonly maxLineChars: 700;
    readonly maxSearchTextChars: 8000;
    readonly maxKeywordChars: 200;
    readonly maxSessionIdChars: 200;
};
export interface RedactionResult {
    readonly text: string;
    readonly count: number;
}
/**
 * Redact text that looks like credentials before it is saved or returned.
 *
 * The rules cover private keys, common provider token shapes, auth headers,
 * env-style secrets and key/value assignments in text/JSON/YAML. This is
 * deliberately conservative: it may mask prose such as `token: abc12345`.
 */
export declare function redactSecrets(input: string): RedactionResult;
/** Strip control characters while keeping ordinary line breaks and tabs. */
export declare function stripUnsafeControls(input: string): string;
/** Collapse all whitespace (including newlines) into single spaces. */
export declare function oneLine(input: string): string;
/** Clip by UTF-16 length and make the omission visible. */
export declare function clipText(input: string, maxChars: number, suffix?: string): string;
/** A sortable, filesystem-safe handoff id carrying a timestamp and source id. */
export declare function createHandoffId(previousSessionId: string, now: Date, suffix?: string): string;
export interface AgentSnapshot {
    name: string;
    role: string;
    workspaceOrBranch: string;
    status: string;
    summary: string;
    nextAction: string;
    completionCriteria: string;
}
export interface SessionHandoffArgs {
    title: string;
    goal: string;
    completed: readonly string[];
    pending: readonly string[];
    decisions_and_constraints?: readonly string[];
    pitfalls?: readonly string[];
    key_files?: readonly string[];
    agents_snapshot?: readonly AgentSnapshot[];
    model?: string;
    archive_previous?: boolean;
    auto_start?: boolean;
}
export interface NormalizedHandoff {
    title: string;
    goal: string;
    completed: string[];
    pending: string[];
    decisions_and_constraints: string[];
    pitfalls: string[];
    key_files: string[];
    agents_snapshot: AgentSnapshot[];
    model: string | null;
    archive_previous: boolean;
    auto_start: boolean;
    redactions: number;
}
export declare class HandoffInputError extends Error {
    readonly violations: readonly string[];
    constructor(violations: readonly string[]);
}
/**
 * Validate, redact and normalize a model tool call.
 *
 * The task's required fields are enforced here as well as by the model schema;
 * redacted values are what get written, returned and counted.
 */
export declare function normalizeHandoffInput(raw: SessionHandoffArgs): NormalizedHandoff;
export interface SubagentCoordinationEntry {
    kind: 'child' | 'diagnostic';
    id: string;
    parentId: string;
    depth: number;
    path?: string;
    name?: string;
    label?: string;
    mode?: string;
    hasChildren?: boolean;
    activity?: string;
    runtimeStatus?: string;
    reason?: string;
}
export interface TeamTaskCoordinationEntry {
    id: string;
    revision: number;
    subject: string;
    description: string;
    status: string;
    blockedBy: string[];
    writeScopes: string[];
    ownerId?: string;
    ownerName?: string;
    ready?: boolean;
    writeScopeWarnings?: string[];
}
export interface CoordinationSnapshot {
    capturedAt: string;
    subagents: SubagentCoordinationEntry[];
    teamEnabled: boolean | null;
    teamTasks: TeamTaskCoordinationEntry[];
    capacity?: {
        running: number;
        limit: number;
    };
    warnings: string[];
}
/** Keep only serializable, bounded strings from optional host data. */
export declare function sanitizeFreeText(value: unknown, maxChars: number): string;
export declare function normalizeSubagentCoordination(rows: readonly any[], runtimeStatus: (id: string) => string): SubagentCoordinationEntry[];
export declare function normalizeTeamTasks(tasks: readonly any[]): TeamTaskCoordinationEntry[];
export type HandoffStatus = 'prepared' | 'created' | 'started' | 'start_failed' | 'failed';
export interface HandoffDocument {
    schema_version: 1;
    handoffId: string;
    previousSessionId: string;
    newSessionId: string | null;
    createdAt: string;
    updatedAt: string;
    cwd: string;
    title: string;
    handoffDepth: number;
    previousHandoffDepth: number;
    goal: string;
    completed: string[];
    pending: string[];
    decisions_and_constraints: string[];
    pitfalls: string[];
    key_files: string[];
    agents_snapshot: AgentSnapshot[];
    model: {
        requested: string | null;
        selection: ModelSelection | null;
        source: 'requested' | 'inherited' | 'default';
    };
    archive_previous: boolean;
    auto_start: boolean;
    status: HandoffStatus;
    handoffPrompt: string;
    handoffFile: string;
    handoffJsonFile: string;
    requestId: string | null;
    source: {
        sessionId: string;
        title: string | null;
        handoffDepth: number;
        cwd: string;
        model: ModelSelection | null;
    };
    coordination: CoordinationSnapshot;
    warnings: string[];
    error?: string;
    archived_previous?: boolean;
    archive_state?: string;
}
/** The marker lives on the first line of every generated handoff prompt. */
export declare const HANDOFF_MARKER_PREFIX = "[Session Handoff v1]";
export declare function buildHandoffPrompt(input: {
    previousSessionId: string;
    handoffDepth: number;
    handoffFile: string;
    pending: readonly string[];
    hasCoordination: boolean;
}): string;
/** Render the human-readable, model-readable handoff artifact. */
export declare function renderHandoffMarkdown(doc: HandoffDocument): string;
/** Read the marker our prompt places on the first line of a new session's first message. */
export declare function extractHandoffMarker(events: readonly any[]): {
    previousSessionId: string;
    handoffDepth: number;
} | null;
interface TranscriptLine {
    seq: number;
    role: string;
    text: string;
    searchText: string;
}
/**
 * Render raw session events into compact, searchable lines.
 *
 * Only human user messages (not runtime/system snapshots), visible assistant
 * text, tool calls/results, todo snapshots, team tasks and abnormal turn ends
 * become lines. Reasoning blocks and raw streams are deliberately excluded.
 */
export declare function buildTranscriptLines(events: readonly any[]): {
    lines: TranscriptLine[];
    redactions: number;
};
export interface ReadPreviousOptions {
    sessionId: string;
    keyword?: string;
    tailLines?: number;
    offset?: number;
    limit?: number;
    maxChars: number;
}
export interface ReadPreviousPayload {
    sessionId: string;
    keyword?: string;
    tailLines: number;
    offset: number;
    limit: number;
    totalCandidates: number;
    windowLines: number;
    returnedLines: number;
    hasMore: boolean;
    nextOffset?: number;
    truncatedByCharLimit: boolean;
    maxChars: number;
    redactions: number;
    text: string;
}
/**
 * Select, paginate and strictly bound one read_previous response.
 *
 * Returned text (including headers and footer) never exceeds `maxChars`.
 * Individual transcript lines are clipped to READ_LIMITS.maxLineChars.
 */
export declare function buildReadPreviousPayload(lines: readonly TranscriptLine[], redactions: number, options: ReadPreviousOptions): ReadPreviousPayload;
export declare function errorMessage(error: unknown): string;
export declare function safeError(error: unknown, maxChars?: number): string;
export {};
