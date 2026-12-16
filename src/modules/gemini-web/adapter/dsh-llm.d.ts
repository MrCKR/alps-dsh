// Host-only peer, DSH 0.2.2-rc.5. Mirror just this adapter's part of the SDK.
// The offline Host fixture loads the installed implementation, including its assembler.
declare module '@deepseek-ai/dsh-llm' {
  export type ToolSchema = { name: string, description: string, parameters: Record<string, unknown> }
  export type ToolCallBlock = { type: 'tool-call', id: string, name: string, arguments: string }
  export type TextBlock = { type: 'text', text: string }
  export type RequestMessage = {
    role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
    content: readonly (TextBlock | ToolCallBlock | { type: 'reasoning', text: string } | { type: 'file' | 'image' | 'tool-addition' | 'tool-removal' })[]
    source?: { provider?: string, model?: string, callId?: string }
    toolCallId?: string, isError?: boolean
  }
  export type GenerateOptions = {
    provider: string, model: string, messages: RequestMessage[], system?: string, tools?: ToolSchema[],
    signal?: AbortSignal, sessionId?: string, purpose?: string, reasoningEffort?: string,
    maxTokens?: number, temperature?: number, stop?: string[]
  }
  type Reason = { kind: 'stop' | 'tool-calls' | 'max-tokens' } | { kind: 'error' | 'aborted', failure: { code: string, message: string } }
  export type StreamChunk =
    | { type: 'block-start', index: number, blockType: 'text' | 'tool-call' }
    | { type: 'text-delta', index: number, text: string }
    | { type: 'tool-call-delta', index: number, id: string, name: string, argumentsDelta: string }
    | { type: 'block-end', index: number, block: TextBlock | ToolCallBlock }
    | { type: 'finish', reason: Reason }
  export type LlmModelInfo = { provider: string, id: string, name: string, inputModalities: readonly ['text'] }
  export type LlmResolvedModelInfo = LlmModelInfo & { reasoning?: { efforts: { id: string, name: string }[], defaultEffort: string } }
  export type PreparedAdapterCall = { model: LlmResolvedModelInfo, stream(options: GenerateOptions): AsyncIterable<StreamChunk> }
  export function attributionHeaders(): Record<string, string>
  export function resolveRetryPolicy(config: { mode: 'normal', maxRetries: number }, path: string): { mode: 'normal', maxRetries: number, retryableCodes: readonly string[] }
  export class LlmError extends Error { constructor(message: string, code: string); code: string }
  export abstract class LlmAdapter {
    providerInfo(provider: string): { id: string, name: string }
    providerRetryPolicy(provider: string): ReturnType<typeof resolveRetryPolicy>
    listModels(provider: string): Promise<readonly LlmModelInfo[]>
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>
    abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }
}
