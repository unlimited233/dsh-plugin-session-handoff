/**
 * Narrow host contracts used by Session Handoff.
 *
 * These shapes were transcribed from the shipping 0.3.0-rc.4 packages in
 * `app.asar` because that build does not include `.d.ts` files. They are the
 * contract this plugin is tested against; they are intentionally limited to
 * the services the plugin actually calls.
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | {
    [key: string]: JsonValue;
};
export interface ModelSelection {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
export interface AgentSessionHeader {
    readonly cwd?: string;
    readonly origin?: string;
    readonly agentPreset?: string;
}
export interface AgentSession {
    readonly id: string;
    readonly header: AgentSessionHeader;
}
export interface AgentModel {
    current(): Readonly<ModelSelection> | undefined;
    select(selection: Readonly<ModelSelection>): void;
}
export interface Agent {
    readonly id: string;
    readonly session: AgentSession;
    readonly status: 'idle' | 'running';
    readonly model: AgentModel;
    followup(message: unknown): void;
    whenIdle(): Promise<void>;
}
export interface SessionCreateRequest {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly sessionId?: string;
    readonly agentPreset?: string;
}
export interface SessionPromptRequest {
    readonly requestId: string;
    readonly sessionId: string;
    readonly mode: 'queue' | 'steer';
    readonly content: readonly {
        readonly type: 'text';
        readonly text: string;
    }[];
    readonly clientTimeZone?: string;
}
export interface SessionController {
    create(request: SessionCreateRequest): Promise<{
        readonly sessionId: string;
        readonly agentPreset?: string;
    }>;
    prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<{
        readonly accepted: true;
    }>;
    rename(request: {
        readonly sessionId: string;
        readonly title: string;
    }): Promise<{
        readonly title: string;
        readonly seq: number;
    }>;
}
export interface Workspace {
    readonly id: string;
    readonly path: string;
    readonly sessionIds: readonly string[];
}
export interface WorkspaceRegistry {
    list(): readonly Workspace[];
    resolveByPath(path: string): Promise<Workspace | undefined>;
    archiveSession(sessionId: string, options?: {
        readonly stopActivity?: boolean;
    }): Promise<void>;
    unarchiveSession(sessionId: string): Promise<void>;
}
export interface WorkingDirectory {
    get(session: AgentSession): string;
    host?(session: AgentSession): {
        readonly id: string;
        readonly cwd: string;
    } | undefined;
}
export interface SessionEventLike {
    readonly type: string;
    readonly seq: number;
    readonly time?: number;
    readonly data?: Record<string, any>;
}
export interface SessionLogSnapshotLike {
    readonly session: {
        readonly id: string;
        readonly cwd?: string;
        readonly title?: string;
    };
    readonly events: readonly SessionEventLike[];
}
export interface SessionQuery {
    readSession(sessionId: string): Promise<SessionLogSnapshotLike>;
}
export interface LlmRuntime {
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<unknown>;
    listModels?(provider: string): Promise<readonly {
        readonly id: string;
    }[]>;
}
export interface SubagentListEntry {
    readonly kind: 'child' | 'diagnostic';
    readonly id: string;
    readonly parentId: string;
    readonly depth: number;
    readonly path?: string;
    readonly name?: string;
    readonly label?: string;
    readonly mode?: 'one-shot' | 'continuable' | 'external' | 'unknown';
    readonly hasChildren?: boolean;
    readonly activity?: 'running' | 'inactive';
    readonly reason?: 'corrupt' | 'unsupported' | 'unavailable';
}
export interface SubagentRuntime {
    listDescendants(rootSessionId: string, signal?: AbortSignal): Promise<readonly SubagentListEntry[]>;
    capacityOf?(caller: Agent): {
        readonly running: number;
        readonly limit: number;
    };
}
export interface TeamTask {
    readonly id: string;
    readonly revision: number;
    readonly subject: string;
    readonly description: string;
    readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted';
    readonly blockedBy: readonly string[];
    readonly writeScopes: readonly string[];
    readonly ownerId?: string;
    readonly ownerName?: string;
    readonly ready?: boolean;
    readonly writeScopeWarnings?: readonly string[];
}
export interface AgentTeams {
    isEnabled(caller: Agent): boolean;
    listTasks(caller: Agent): readonly TeamTask[];
}
export interface AgentPresets {
    presetForSession(session: AgentSession): string | null | undefined;
}
export interface SessionTitle {
    get(session: AgentSession): {
        readonly title: string;
    } | undefined;
}
export interface SessionProjections {
    getProjections(session: AgentSession, keys?: readonly string[]): {
        readonly values: Record<string, unknown>;
    };
}
export interface WebApp {
    getAdvertisedUrl(): string;
}
export interface CommandInvocation {
    readonly agent: Agent;
    readonly rawInput: string;
    readonly signal: AbortSignal;
}
export interface CommandResult {
    readonly kind: 'success' | 'error';
    readonly text?: string;
}
export interface CommandDefinition {
    readonly definitionId?: string;
    readonly name: string;
    readonly description: string;
    readonly input?: {
        readonly hint: string;
        readonly attachments?: boolean;
    };
    readonly recordInput?: boolean;
    readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>;
}
export interface Commands {
    register(definition: CommandDefinition): () => void;
}
export interface SystemPrompt {
    section(section: {
        readonly name: string;
        readonly order: number;
        readonly text: string | ((context: unknown) => string);
        readonly interpolate?: boolean;
        readonly retirement?: string;
    }): () => void;
    getSectionOrder(name: string): number;
}
export interface ToolRunContext {
    readonly agent?: Agent;
    readonly signal: AbortSignal;
    readonly callId: string;
}
export interface HostLogger {
    warn?(message: string): void;
    info?(message: string): void;
}
export interface HostContext {
    readonly tools: {
        register(tool: Record<string, any>): () => void;
    };
    readonly systemPrompt: SystemPrompt;
    readonly sessionController: SessionController;
    readonly sessionQuery: SessionQuery;
    readonly workspaceRegistry: WorkspaceRegistry;
    readonly workingDirectory: WorkingDirectory;
    readonly agents: {
        get(id: string): Agent | undefined;
    };
    readonly llm: LlmRuntime;
    readonly commands?: Commands;
    readonly logger?: HostLogger;
    get(name: string): any;
    inject(names: readonly string[], callback: (ctx: HostContext) => void): unknown;
    effect(callback: () => void | (() => void), label?: string): void;
    on(event: string, listener: (...args: any[]) => unknown): () => void;
}
