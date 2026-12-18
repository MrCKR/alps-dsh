import { createRequire } from 'node:module'
import { constants } from 'node:fs'
import { open, lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { failure, requireValid } from '../accounts.ts'
import type { Downloaded, MusicDownloaded, Reference, VideoDownloaded } from './types.ts'
import { musicFilename } from './types.ts'

// The desktop attachment store ships sharp. Load it only on an image request,
// anchored at the running host, never relative to a user's conversation directory.
function decoder() {
  try {
    const fromEnv = process.env.DSH_INSTALL_DIR
    const root = fromEnv && isAbsolute(fromEnv)
      ? fromEnv
      : ((process as any).resourcesPath ? join((process as any).resourcesPath, 'app.asar') : '')
    if (!root || !isAbsolute(root)) throw failure('UNAVAILABLE')
    const sdk = createRequire(join(root, 'package.json'))
    return sdk('sharp')
  } catch { throw failure('UNAVAILABLE') }
}

async function dimensions(bytes: Uint8Array, mediaType: string) {
  const sharp = decoder()
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 32 * 1024 * 1024 })
  const meta = await image.metadata()
  const validPages = meta.format === 'gif' ? (meta.pages ?? 1) >= 1 : (meta.pages ?? 1) === 1
  requireValid(['png', 'jpeg', 'webp', 'gif'].includes(meta.format) && mediaType === `image/${meta.format}` &&
    validPages && meta.width && meta.height && meta.width <= 16384 && meta.height <= 16384)
  // Force a real decode without changing the bytes sent to the workbench.
  await image.resize(1,1).raw().toBuffer()
  return { width: meta.width, height: meta.height }
}

export async function checkReferences(images: Reference[]) {
  try {
    for (const image of images) await dimensions(image.data, image.mediaType)
  } catch (e) {
    throw failure((e as any)?.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'INVALID')
  }
}

export function detectImageMediaType(data: Uint8Array): string | undefined {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (buf.length >= 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (buf.length >= 3 && buf.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

export async function loadReferenceFiles(paths: string[], verify = checkReferences): Promise<Reference[]> {
  requireValid(Array.isArray(paths) && paths.length <= 4)
  const refs: Reference[] = []
  for (const filePath of paths) {
    requireValid(typeof filePath === 'string' && isAbsolute(filePath))
    let st
    try { st = await lstat(filePath) } catch { throw failure('INVALID') }
    requireValid(st.isFile() && st.size > 0 && st.size <= 10 * 1024 * 1024)
    const fh = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)).catch(() => { throw failure('INVALID') })
    let data: Buffer
    try {
      const current = await fh.stat()
      requireValid(current.dev === st.dev && current.ino === st.ino && current.size === st.size)
      data = Buffer.alloc(current.size)
      let offset = 0
      while (offset < data.length) {
        const got = await fh.read(data, offset, data.length - offset, offset)
        requireValid(got.bytesRead > 0)
        offset += got.bytesRead
      }
    } finally { await fh.close() }
    const mediaType = detectImageMediaType(data)
    requireValid(mediaType)
    refs.push({ data, mediaType })
  }
  await verify(refs)
  return refs
}

export const downloads = () => join(homedir(), 'Downloads')

async function readVerifiedFile(path: string, root: string, startedAt: number, maxBytes: number): Promise<Buffer> {
  const folder = await realpath(root)
  requireValid(dirname(await realpath(path)) === folder)
  const before = await lstat(path)
  requireValid(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= maxBytes &&
    before.mtimeMs >= startedAt - 1500 && before.mtimeMs <= Date.now() + 1500)
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const current = await file.stat()
    requireValid(current.dev === before.dev && current.ino === before.ino && current.size === before.size && current.nlink === 1)
    const data = Buffer.alloc(current.size)
    let offset = 0
    while (offset < data.length) {
      const got = await file.read(data, offset, data.length - offset, offset)
      requireValid(got.bytesRead > 0)
      offset += got.bytesRead
    }
    const after = await file.stat()
    requireValid(after.size === current.size && after.mtimeMs === before.mtimeMs && after.nlink === 1)
    return data
  } finally { await file.close() }
}

export async function readOriginal(result: Downloaded, root = downloads(), decode = dimensions) {
  const { path, width, height, startedAt } = result
  try {
    const match = /^Gemini_Generated_Image_[a-zA-Z0-9_-]+(?: \(\d+\))?\.(png|jpe?g|webp|gif)$/i.exec(basename(path))
    requireValid(isAbsolute(path) && match && width >= 128 && height >= 128 && startedAt <= Date.now())
    const data = await readVerifiedFile(path, root, startedAt, 32 * 1024 * 1024)
    const mediaType = 'image/' + match[1].toLowerCase().replace(/^jpg$/, 'jpeg')
    const actual = await decode(data, mediaType)
    requireValid(actual.width >= width && actual.height >= height && Math.abs(actual.width * height / (actual.height * width) - 1) < 0.01)
    return data
  } catch (e) { throw failure((e as any)?.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'DOWNLOAD') }
}

export async function readOriginalVideo(result: VideoDownloaded, root = downloads()) {
  const { path, width, height, startedAt, format } = result
  try {
    const match = /^(?:gemini_generated_video|Gemini_Generated_Video|Gemini_Generated_Image)_[a-zA-Z0-9_-]+(?: \(\d+\))?\.(mp4|gif)$/i.exec(basename(path))
    requireValid(isAbsolute(path) && match && width >= 128 && height >= 128 && startedAt <= Date.now())
    const ext = match[1].toLowerCase()
    requireValid(ext === format)
    const data = await readVerifiedFile(path, root, startedAt, 128 * 1024 * 1024)
    if (ext === 'mp4') {
      requireValid(data.length >= 12 && data.subarray(4, 8).toString('latin1') === 'ftyp')
    } else {
      requireValid(data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1')))
    }
    return data
  } catch (e) { throw failure((e as any)?.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'DOWNLOAD') }
}

export async function readOriginalMusic(result: MusicDownloaded, root = downloads()) {
  const { path, startedAt, format } = result
  try {
    const match = musicFilename.exec(basename(path))
    requireValid(isAbsolute(path) && match && startedAt <= Date.now())
    const ext = match[1].toLowerCase()
    requireValid(ext === format)
    const data = await readVerifiedFile(path, root, startedAt, 128 * 1024 * 1024)
    if (ext === 'mp3') {
      requireValid(data.length >= 4 && (data.subarray(0, 3).toString('latin1') === 'ID3' || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)))
    } else if (ext === 'wav') {
      requireValid(data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WAVE')
    } else {
      requireValid(data.length >= 12 && data.subarray(4, 8).toString('latin1') === 'ftyp')
    }
    return data
  } catch (e) { throw failure((e as any)?.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'DOWNLOAD') }
}
