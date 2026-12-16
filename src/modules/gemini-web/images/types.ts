import type { RemoteModel } from '../browser/index.ts'

export type Reference = { data: Uint8Array, mediaType: string }
export type ImageFormat = 'image' | 'gif'
export type ImageRequest = {
  model: string
  prompt: string
  ratio: string
  format?: ImageFormat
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
  format?: ImageFormat
  images: Reference[]
  headers: Record<string,string>
  signal: AbortSignal
  progress?: (stage: ImageStage) => void
}
export type Downloaded = { path: string, width: number, height: number, startedAt: number }

export type VideoDuration = '10s' | '15s'
export type VideoAspectRatio = '16:9' | '9:16'
export type VideoFormat = 'video' | 'gif'
export type VideoRequest = {
  model: string
  prompt: string
  duration: VideoDuration
  ratio: VideoAspectRatio
  format: VideoFormat
  images: Reference[]
  signal: AbortSignal
  idempotencyKey?: string
}
export type VideoCall = {
  profile: string
  identity: string
  model?: RemoteModel
  prompt: string
  duration: VideoDuration
  ratio: VideoAspectRatio
  format: VideoFormat
  images: Reference[]
  headers: Record<string, string>
  signal: AbortSignal
  progress?: (stage: ImageStage) => void
}
export type VideoDownloaded = {
  path: string
  width: number
  height: number
  duration?: number
  format: 'mp4' | 'gif'
  startedAt: number
}
