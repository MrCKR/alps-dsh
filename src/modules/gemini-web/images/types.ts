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

export type MusicDuration = 'auto' | 'short' | 'standard'
export type MusicVocals = 'auto' | 'custom' | 'vocals' | 'instrumental'
export const MUSIC_GENRES = [
  'auto', 'custom', 'pop', 'hip-hop', 'rock', 'k-pop', 'latin', 'electronic',
  'r&b', 'country', 'afrobeats', 'reggae', 'jazz-blues', 'classical', 'folk',
  'lo-fi', 'acoustic', 'cinematic', 'ambient',
] as const
export type MusicGenre = typeof MUSIC_GENRES[number]
export type MusicFormat = 'auto' | 'audio' | 'video'
// Gemini uses the track title as the basename, including localized titles.
export const musicFilename = /^[\p{L}\p{N}\p{M} _()（）'’·-]+\.(mp3|wav|mp4|m4a)$/iu

const musicGenreAliases: Record<string, MusicGenre> = {
  'auto': 'auto',
  'custom': 'custom', '自定义': 'custom', '自訂': 'custom',
  'pop': 'pop', '流行': 'pop',
  'hip-hop': 'hip-hop', 'hip hop': 'hip-hop', 'hiphop': 'hip-hop', '嘻哈与说唱': 'hip-hop', '嘻哈與說唱': 'hip-hop',
  'rock': 'rock', '摇滚': 'rock', '搖滾': 'rock',
  'k-pop': 'k-pop', 'kpop': 'k-pop', '韩国流行音乐': 'k-pop', '韓國流行音樂': 'k-pop',
  'latin': 'latin', '拉丁': 'latin',
  'electronic': 'electronic', '电子': 'electronic', '電子': 'electronic',
  'r&b': 'r&b', 'rnb': 'r&b',
  'country': 'country', '乡村': 'country', '鄉村': 'country',
  'afrobeats': 'afrobeats', '非洲节拍': 'afrobeats', '非洲節拍': 'afrobeats',
  'reggae': 'reggae', '雷鬼': 'reggae',
  'jazz-blues': 'jazz-blues', 'jazz & blues': 'jazz-blues', 'jazz and blues': 'jazz-blues', '爵士与布鲁斯': 'jazz-blues', '爵士與藍調': 'jazz-blues',
  'classical': 'classical', '古典': 'classical',
  'folk': 'folk', '民谣': 'folk', '民謠': 'folk',
  'lo-fi': 'lo-fi', 'lofi': 'lo-fi', '低保真': 'lo-fi',
  'acoustic': 'acoustic', '原声': 'acoustic', '原聲': 'acoustic',
  'cinematic': 'cinematic', '电影配乐': 'cinematic', '電影配樂': 'cinematic',
  'ambient': 'ambient', '氛围音乐': 'ambient', '氛圍音樂': 'ambient',
}

export function normalizeMusicGenre(value: unknown): MusicGenre | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim().toLowerCase()
  return Object.hasOwn(musicGenreAliases, key) ? musicGenreAliases[key] : undefined
}

export type MusicRequest = {
  model: string
  prompt: string
  duration: MusicDuration
  vocals: MusicVocals
  genre: MusicGenre
  format: MusicFormat
  images: Reference[]
  signal: AbortSignal
  idempotencyKey?: string
}
export type MusicCall = {
  profile: string
  identity: string
  model?: RemoteModel
  prompt: string
  duration: MusicDuration
  vocals: MusicVocals
  genre: MusicGenre
  format: MusicFormat
  images: Reference[]
  headers: Record<string, string>
  signal: AbortSignal
  progress?: (stage: ImageStage) => void
}
export type MusicDownloaded = {
  path: string
  duration?: number
  format: 'mp3' | 'wav' | 'mp4' | 'm4a'
  startedAt: number
}
