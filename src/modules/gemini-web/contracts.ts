export type Mode = 'stream' | 'chat' | 'task'

export type Route = {
  mode: Mode
  id: string
  name: string
  profile: string
  identity: string
  version: number
  tools: boolean
  effort: string
  timeout: number // seconds, including queue time
}

export type Generation = {
  text: string
  meta?: string[]
  effort?: string
  headers: Record<string, string>
  signal?: AbortSignal
}

export type Backend = {
  routes(): Route[]
  generate(route: Route, input: Generation): AsyncIterable<{ delta?: string, meta?: string[] }>
}
