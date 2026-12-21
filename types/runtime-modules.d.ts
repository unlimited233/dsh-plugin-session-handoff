/**
 * Minimal declarations for the three DSH packages this plugin imports at runtime.
 *
 * DSH 0.3.0-rc.4 ships JavaScript without its `lib/types/*.d.ts` files inside
 * the Desktop ASAR. These declarations mirror the runtime contracts used by
 * this plugin and exist only so `tsc --noEmit` can check the plugin itself.
 */

declare module '@deepseek-ai/dsh-tools' {
  export class ToolArgsError extends Error {
    readonly violations: readonly string[]
    constructor(violations: readonly string[])
  }
  export class ToolContextUnavailableError extends Error {
    constructor(message?: string)
  }
  export function defineTool(options: Record<string, any>): Record<string, any>
}

declare module '@deepseek-ai/dsh-llm' {
  export function createUserMessage<T extends {
    content: readonly Record<string, unknown>[]
    source: { kind: string }
  }>(input: T): T & { readonly role: 'user'; readonly id: string }
}

declare module '@deepseek-ai/schemastery' {
  export interface Schema<T = unknown> {
    default(value: unknown): Schema<T>
    description(text: string): Schema<T>
    step(value: number): Schema<T>
    min(value: number): Schema<T>
    max(value: number): Schema<T>
    role(role: string): Schema<T>
    required(): Schema<T>
  }
  export interface Schemastery {
    object(shape: Record<string, Schema<any>>): Schema<any>
    string(): Schema<string>
    number(): Schema<number>
    boolean(): Schema<boolean>
  }
  const z: Schemastery
  export default z
}
