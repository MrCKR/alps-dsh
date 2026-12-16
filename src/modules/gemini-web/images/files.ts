import { createRequire } from 'node:module'
import { constants } from 'node:fs'
import { open, lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { failure, requireValid } from '../accounts.ts'
import type { Downloaded, Reference } from './types.ts'

// The desktop attachment store ships sharp. Load it only on an image request,
// anchored at the running host, never relative to a user's conversation directory.
function decoder() {
  try {
    const root = process.env.DSH_INSTALL_DIR
    if (!root || !isAbsolute(root)) throw failure('UNAVAILABLE')
    const sdk = createRequire(join(root, 'package.json'))
    return sdk('sharp')
  } catch { throw failure('UNAVAILABLE') }
}

async function dimensions(bytes: Uint8Array, mediaType: string) {
  const sharp = decoder()
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 32 * 1024 * 1024 })
  const meta = await image.metadata()
  requireValid(['png','jpeg','webp'].includes(meta.format) && mediaType === `image/${meta.format}` &&
    (meta.pages ?? 1) === 1 && meta.width && meta.height && meta.width <= 16384 && meta.height <= 16384)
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

export const downloads = () => join(homedir(), 'Downloads')
export async function readOriginal(result: Downloaded, root = downloads(), decode = dimensions) {
  const {path, width, height, startedAt} = result
  try {
    const match = /^Gemini_Generated_Image_[a-zA-Z0-9_-]+(?: \(\d+\))?\.(png|jpe?g|webp)$/i.exec(basename(path))
    requireValid(isAbsolute(path) && match && width >= 128 && height >= 128 && startedAt <= Date.now())
    const folder = await realpath(root)
    requireValid(dirname(await realpath(path)) === folder)
    const before = await lstat(path)
    requireValid(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= 32 * 1024 * 1024 &&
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
      const mediaType = 'image/' + match[1].toLowerCase().replace(/^jpg$/, 'jpeg')
      const actual = await decode(data, mediaType)
      requireValid(actual.width >= width && actual.height >= height && Math.abs(actual.width * height / (actual.height * width) - 1) < 0.01)
      return data
    } finally { await file.close() }
  } catch (e) { throw failure((e as any)?.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'DOWNLOAD') }
}
