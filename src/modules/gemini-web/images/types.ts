import type { RemoteModel } from '../browser/index.ts'

export type Reference = { data: Uint8Array, mediaType: string }
export type ImageRequest = {
  model: string
  prompt: string
  ratio: string
  images: Reference[]
  signal: AbortSignal
  idempotencyKey?: string
}
export type ImageStage = 'uploading' | 'submitting' | 'generating' | 'downloading'
export type ImageCall = {
  profile: string
  identity: string
  model: RemoteModel
  mode: 'chat' | 'task'
  prompt: string
  ratio: string
  images: Reference[]
  headers: Record<string,string>
  signal: AbortSignal
  progress?: (stage: ImageStage) => void
}
export type Downloaded = { path: string, width: number, height: number, startedAt: number }
