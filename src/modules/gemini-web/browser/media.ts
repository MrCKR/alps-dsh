import { setTimeout as wait } from 'node:timers/promises'
import type { Reference } from '../images/types.ts'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'

export const mediaCss = {
  editor:'div[role=textbox][contenteditable=true]', picker:'button.input-area-switch',
  option:'[role=menuitemradio][data-mode-id]', segment:'button.gem-segmented-button-action',
  tools:'button[aria-label*="上传和工具"],button[aria-label*="Uploads and tools" i]',
  tool:'[role=menuitemcheckbox]', ratio:'button.mat-mdc-menu-trigger', menu:'.cdk-overlay-pane [role^=menuitem]',
  files:'input[type=file][accept="image/*,video/*"]', thumbs:'input-area-v2 img,attachment img,file-preview img',
  remove:'input-area-v2 button[aria-label="移除附件"],input-area-v2 button[aria-label="Remove attachment" i]',
  more:'model-response button[aria-label="更多选项"],model-response button[aria-label="More options" i]',
  download:'model-response button[aria-label*="下载"],model-response button[aria-label*="Download" i]',
}

export type Chunk = { index:number, offset:number, base64:string }
export type Part = { size:number, type:string, name:string }
export type Upload = {
  parts:Uint8Array<ArrayBuffer>[][], sent?:boolean,
  matches?:(thumbs:HTMLImageElement[])=>boolean
}

export const stableMatch = (level: string) => level === 'exact' || level === 'stable'

export function checkedMedia(value: any) {
  if (!value || value.error) {
    const code = value?.error
    throw new BridgeError(['STALE','AUTH','TIMEOUT','ABORTED','DRAFT','UPLOAD','RATE_LIMIT','UNAVAILABLE'].includes(code) ? code : 'PROTOCOL')
  }
  return value
}

// Serialized independently by OpenCLI. Keep the staging buffers on the installed
// dispatch function so release (or a new document) also releases the references.
export async function transfer(key: string, selectors: typeof mediaCss, files: Part[], chunk?: Chunk, kind: 'image' | 'video' | 'music' = 'image') {
  const handle = (window as any)[Symbol.for(key)]
  const modeValid = kind === 'video'
    ? !!document.querySelector('button[aria-label*="取消选择"][aria-label*="视频"],button[aria-label*="Deselect" i][aria-label*="video" i]')
    : kind === 'music'
      ? !!document.querySelector('button[aria-label*="取消选择"][aria-label*="音乐"],button[aria-label*="取消選"][aria-label*="音樂"],button[aria-label*="Deselect" i][aria-label*="music" i]')
      : (
          document.querySelector<HTMLElement>('button.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim().match(/^(任务|任務|Tasks?|Spark)$/i) &&
          document.querySelector<HTMLElement>(selectors.picker)?.innerText.trim() === 'Neon'
        )
  const valid = () => location.origin === 'https://gemini.google.com' && window.top === window &&
    typeof handle === 'function' && handle({ op: 'verify' })?.ok === true && location.pathname === '/app' &&
    document.visibilityState === 'visible' && !document.querySelector('user-query,model-response') &&
    modeValid && document.querySelector<HTMLElement>(selectors.editor)?.innerText.trim() === ''
  if (!valid()) return { error: 'STALE' }
  const cache: Upload = handle.imageUpload ??= { parts: files.map(() => []) }
  if (cache.sent) return { ok: true }
  if (chunk) {
    // OpenCLI 1.8.8 caps command bodies at 1 MiB. Replayed chunks replace
    // their original slot, even when a previous acknowledgement was lost.
    cache.parts[chunk.index][chunk.offset] = Uint8Array.from(atob(chunk.base64), c => c.charCodeAt(0))
    return { ok: true }
  }
  try {
    const data = new DataTransfer()
    // The site does not expose the original filenames. Compare in DOM
    // order, including equal-size references when canvas pixels are readable.
    function sample(source: ImageBitmap | HTMLImageElement) {
      try {
        const ctx = new OffscreenCanvas(8, 8).getContext('2d')!
        ctx.drawImage(source, 0, 0, 8, 8)
        return ctx.getImageData(0, 0, 8, 8).data
      } catch { return undefined } // Cross-origin thumbnail.
    }
    const expected = []
    for (const [index, part] of files.entries()) {
      const file = new File(cache.parts[index], part.name, { type: part.type })
      if (file.size !== part.size) return { error: 'UPLOAD' }
      const bitmap = await createImageBitmap(file)
      expected.push({ aspect: bitmap.width / bitmap.height, pixels: sample(bitmap) })
      bitmap.close()
      data.items.add(file)
    }
    if (!valid()) return { error: 'STALE' }
    if (cache.sent) return { ok: true }
    const slots = document.querySelectorAll<HTMLInputElement>(selectors.files)
    const dropTarget = document.querySelector<HTMLElement>('input-area-v2') ?? document.querySelector<HTMLElement>(selectors.editor)
    if (slots.length > 1 || data.files.length !== files.length) return { error: 'UPLOAD' }
    if (slots.length === 1) {
      if (!slots[0].multiple || slots[0].disabled) return { error: 'UPLOAD' }
      if (slots[0].files?.length || document.querySelector(selectors.thumbs + ',' + selectors.remove)) return { error: 'DRAFT' }
    } else {
      if (!dropTarget) return { error: 'UPLOAD' }
      if (document.querySelector(selectors.thumbs + ',' + selectors.remove)) return { error: 'DRAFT' }
    }
    cache.matches = thumbs => thumbs.length === expected.length && thumbs.every((thumb, i) => {
      if (!thumb.complete || !thumb.naturalHeight || !thumb.naturalWidth) return false
      const aspect = thumb.naturalWidth / thumb.naturalHeight
      if (Math.abs(aspect / expected[i].aspect - 1) > 0.03) return false
      const pixels = sample(thumb)
      if (!pixels || !expected[i].pixels) return true
      const distance = (other: Uint8ClampedArray) => pixels.reduce((sum, value, j) => sum + Math.abs(value - other[j]), 0)
      const own = distance(expected[i].pixels)
      return !expected.some(e => e.pixels && distance(e.pixels) < own)
    })
    cache.parts = []
    cache.sent = true // Reserve before any synchronous change handler can clear the file input.
    if (slots.length === 1) {
      slots[0].files = data.files
      slots[0].dispatchEvent(new Event('change', { bubbles: true }))
    } else if (dropTarget) {
      dropTarget.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }))
      dropTarget.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }))
      dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
    }
    return { ok: true }
  } catch { return { error: 'UPLOAD' } }
}

export async function uploadChunks(
  page: Page,
  key: string,
  verify: () => Promise<void>,
  selectors: typeof mediaCss,
  images: Reference[],
  kind: 'image' | 'video' | 'music' = 'image',
) {
  const parts = images.map(({ data, mediaType }, i) => ({
    size: data.length, type: mediaType, name: `reference-${i + 1}.${mediaType.slice(6)}`,
  }))
  async function send(chunk?: Chunk) {
    await verify()
    if (checkedMedia(await page.evaluate(transfer, key, selectors, parts, chunk, kind)).ok !== true) {
      throw new BridgeError('UPLOAD')
    }
  }
  const step = 384 * 1024
  for (const [index, { data }] of images.entries()) {
    for (let i = 0; i < data.length; i += step) {
      await send({ index, offset: i / step, base64: Buffer.from(data.subarray(i, i + step)).toString('base64') })
    }
  }
  await send()
}

export async function downloadWithHeartbeat(
  page: Page,
  verify: () => Promise<void>,
  pattern: string,
  triggerDownload: () => Promise<void>,
  signal: AbortSignal,
  onWait?: (signal: AbortSignal) => Promise<void>,
) {
  await verify()
  const pending = page.waitForDownload(pattern, 60000).catch(() => undefined)
  await triggerDownload()
  const stop = new AbortController()
  const heartbeat = async (): Promise<never> => {
    const timer = AbortSignal.any([signal, stop.signal])
    if (onWait) await onWait(timer)
    for (;;) {
      await wait(20000, undefined, { signal: timer })
      await verify()
    }
  }
  const file = await Promise.race([pending, heartbeat()]).finally(() => stop.abort())
  await verify()
  return file
}
