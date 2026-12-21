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
import { DEFAULT_HANDOFF_CONFIG, HANDOFF_MARKER_PREFIX, INPUT_LIMITS, READ_LIMITS, type AgentSnapshot, type HandoffDocument, type RawHandoffConfig, type SessionHandoffArgs } from './core.js';
import type { HostContext } from './host-types.js';
export declare const name = "session-handoff";
/** Services required for the complete, non-degraded operation. */
export declare const inject: readonly ["tools", "systemPrompt", "sessionController", "sessionQuery", "workspaceRegistry", "workingDirectory", "agents", "llm"];
/** Loader-owned tunables; defaults mirror DEFAULT_HANDOFF_CONFIG. */
export declare const Config: import("@deepseek-ai/schemastery").Schema<any>;
export declare function apply(ctx: HostContext, rawConfig?: RawHandoffConfig): void;
export { DEFAULT_HANDOFF_CONFIG, INPUT_LIMITS, READ_LIMITS, HANDOFF_MARKER_PREFIX };
export type { AgentSnapshot, HandoffDocument, SessionHandoffArgs };
