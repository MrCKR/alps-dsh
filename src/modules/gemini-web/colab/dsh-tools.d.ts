// Host-only peer, DSH 0.2.2-rc.5. Minimal declaration for @deepseek-ai/dsh-tools.
declare module '@deepseek-ai/dsh-tools' {
  export type ToolResultBlock = { type: 'text'; text: string }
  export type ToolDefinition = {
    name: string
    description: string
    parameters: Record<string, unknown>
    output?: {
      schema: Record<string, unknown>
      render: (args: any, value: any) => ToolResultBlock[]
    }
    execute: (args: any, exec: { signal?: AbortSignal }) => Promise<any> | any
  }
  export function defineTool<T extends ToolDefinition>(definition: T): T
}
