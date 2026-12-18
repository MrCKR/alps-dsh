import { setTimeout as wait } from 'node:timers/promises'
import type { VideoCall, VideoDownloaded } from '../images/types.ts'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import { command } from './page.ts'
import { checkedMedia, downloadWithHeartbeat, mediaCss as css, stableMatch, uploadChunks, type Upload } from './media.ts'

// Return only control state, never response content, file data or media URLs.
function videoState(
  key: string,
  s: typeof css,
  duration: '10s' | '15s',
  ratio: '16:9' | '9:16',
  format: 'video' | 'gif',
  prompt: string,
) {
  const handle = (window as any)[Symbol.for(key)]
  if (location.origin !== 'https://gemini.google.com' || window.top !== window || typeof handle !== 'function' ||
      handle({ op: 'verify' })?.ok !== true) return { error: 'STALE' }
  if (document.visibilityState !== 'visible' && !document.querySelector('user-query')) return { error: 'UNAVAILABLE' }
  const all = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) =>
    Array.from(parent.querySelectorAll<T>(selector))
  const disabled = (e: HTMLElement) => e.matches(':disabled,[aria-disabled=true]')
  const text = (e?: HTMLElement) => e?.innerText?.trim() ?? ''
  const label = (e: HTMLElement) => e.getAttribute('aria-label')?.trim() ?? ''
  const find = (selector: string, matches: (e: HTMLElement) => boolean, pin = 'selected') => {
    const list = all(selector), hits = list.filter(matches)
    if (!hits.length) return -1
    if (hits.length !== 1 || disabled(hits[0])) return -2
    if (selector === s.menu || selector === s.tool || selector === s.ratio) {
      hits[0].setAttribute('data-alps-video-action', pin)
    }
    return list.indexOf(hits[0])
  }
  const boxes = all(s.editor)
  if (boxes.length > 1) return { error: 'STALE' }
  const draft = boxes[0]?.innerText?.replace(/\r\n/g, '\n').trim()
  const queries = all('user-query').length, responses = all('model-response')
  const root = responses.length === 1 ? responses[0] : undefined
  const labels = root ? all('[aria-label]', root).filter(e => !e.closest('.markdown')).map(label) : []

  const videos = root ? all<HTMLVideoElement>('video', root) : []
  const videoEl = videos.length === 1 && videos[0].videoWidth >= 128 && videos[0].videoHeight >= 128 ? videos[0] : undefined
  const gifImgs = format === 'gif' && root ? all<HTMLImageElement>('generated-image img, img', root).filter(i => i.complete && i.naturalWidth >= 128 && i.naturalHeight >= 128) : []
  const gifEl = gifImgs.length === 1 ? gifImgs[0] : undefined

  const thumbs = all<HTMLImageElement>(s.thumbs)
  const remove = all(s.remove).length
  const loading = all('mat-progress-spinner,[role=progressbar]').some(e => e.offsetWidth > 0)
  const ready = !loading && (remove === thumbs.length || thumbs.length > 0) && (handle.imageUpload as Upload | undefined)?.matches?.(thumbs)
  const selected = !!document.querySelector('button[aria-label*="取消选择"][aria-label*="视频"],button[aria-label*="Deselect" i][aria-label*="video" i]')

  const durNum = duration === '15s' ? '15' : '10'
  const durTriggerRe = /^(时长|時長|Duration|(?:10|15)\s*(?:秒|s|sec))$/i
  const durLabelRe = /^(时长|時長|Duration)/i
  const durValueRe = new RegExp(`^${durNum}\\s*(?:秒|s|sec)`, 'i')
  const durLabelValueRe = new RegExp(`(?:时长|時長|Duration).*?${durNum}`, 'i')

  const ratioTriggerRe = /^(宽高比|寬高比|Aspect ratio|横向|縱向|纵向|Landscape|Portrait|16:9|9:16)$/i
  const ratioLabelRe = /^(宽高比|寬高比|Aspect ratio)/i
  const isPortrait = ratio === '9:16'

  const hasGifChip = all(s.ratio).some(e => /^GIF$/i.test(text(e)) || /^格式[，,]?\s*GIF$/i.test(label(e)) || /Format[,\s]+GIF/i.test(label(e)))

  const card = videoEl?.closest?.('generated-video') ?? gifEl?.closest?.('generated-image')
  const directList = root ? all(s.download, card ?? root) : []
  const directIdx = (() => {
    if (!root) return -1
    const hits = directList.filter(e => !disabled(e) && (card || !e.closest('.markdown')) &&
      /^(下载\s*(?:视频|动图|GIF)|Download (?:video|GIF))$/i.test(label(e)))
    if (!hits.length) return -1
    if (hits.length !== 1) return -2
    hits[0].setAttribute('data-alps-video-action', 'download')
    return directList.indexOf(hits[0])
  })()

  return {
    path: location.pathname,
    queries,
    responses: responses.length,
    empty: draft === '',
    draft: !!draft,
    filled: draft === prompt && boxes[0]?.contains(document.activeElement),
    attached: !!(thumbs.length || remove || all<HTMLInputElement>(s.files).some(e => e.files?.length)),
    ready: !!ready,
    selected,
    tools: find(s.tools, () => true),
    tool: find(s.tool, e => /^(制作视频|建立影片|Create videos?)$/i.test(text(e))),
    moreTools: find(s.menu, e => /^(更多工具|More tools)$/i.test(text(e)), 'more-tools'),
    durationTrigger: find(s.ratio, e => durTriggerRe.test(text(e)) || durLabelRe.test(label(e)), 'duration'),
    durationMatched: all(s.ratio).some(e => durValueRe.test(text(e)) || durLabelValueRe.test(label(e))),
    durationItem: find(s.menu, e => durValueRe.test(text(e)) || durValueRe.test(label(e)), 'duration-item'),
    ratioTrigger: find(s.ratio, e => ratioTriggerRe.test(text(e)) || ratioLabelRe.test(label(e)), 'ratio'),
    ratioMatched: all(s.ratio).some(e => isPortrait
      ? /^(纵向|縱向|Portrait|9:16)/i.test(text(e)) || /9:16|纵向|縱向|Portrait/i.test(label(e))
      : /^(横向|Landscape|16:9)/i.test(text(e)) || /16:9|横向|Landscape/i.test(label(e))),
    ratioItem: find(s.menu, e => isPortrait
      ? /9:16|纵向|縱向|Portrait/i.test(text(e)) || /9:16|纵向|縱向|Portrait/i.test(label(e))
      : /16:9|横向|Landscape/i.test(text(e)) || /16:9|横向|Landscape/i.test(label(e)), 'ratio-item'),
    formatTrigger: find(s.ratio, e => /^(格式|Format|视频|影片|Video|GIF)$/i.test(text(e)) || /^(格式|Format)/i.test(label(e)), 'format'),
    formatMatched: format === 'gif' ? hasGifChip : !hasGifChip,
    formatItem: find(s.menu, e => format === 'gif' ? /^GIF$/i.test(text(e)) : /^(视频|影片|Video)$/i.test(text(e)), 'format-item'),
    busy: !!document.querySelector('button[aria-label*="停止"],button[aria-label^="Stop " i]'),
    failed: !!root?.querySelector('error-card,[data-test-id="error-card"]') ||
      labels.some(l => /^(已取消|已停止|失败|失敗|任务失败|Failed|Task failed|Cancelled|Canceled|Stopped)$/i.test(l)),
    textOnly: !!root && !videos.length && !gifImgs.length && !!text(root.querySelector<HTMLElement>('.markdown') ?? undefined),
    videoReady: !!(videoEl || gifEl),
    width: videoEl?.videoWidth ?? gifEl?.naturalWidth ?? 0,
    height: videoEl?.videoHeight ?? gifEl?.naturalHeight ?? 0,
    durationSec: videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : undefined,
    isGifOutput: !!gifEl && !videoEl,
    direct: directIdx,
    more: directIdx === -1 && !card ? find(s.more, e => !e.closest('.markdown')) : -1,
    downloadItem: find(s.menu, e => /^(下载|Download)$/i.test(text(e)), 'download-item'),
  }
}

type State = ReturnType<typeof videoState>

export async function makeVideo(page: Page, key: string, input: VideoCall): Promise<VideoDownloaded> {
  const { duration, ratio, format, images, signal } = input
  const prompt = input.prompt.trim().replace(/\r?\n/g, ' ')
  if (!prompt || !['10s', '15s'].includes(duration) || !['16:9', '9:16'].includes(ratio) || !['video', 'gif'].includes(format)) {
    throw new BridgeError('UNSUPPORTED')
  }
  if (images.length > 4 || images.some(i => !i.data.length || !/^image\/(png|jpeg|webp)$/.test(i.mediaType))) {
    throw new BridgeError('UPLOAD')
  }

  const target = page.getActivePage()
  function active() {
    signal.throwIfAborted()
    if (!target || page.getActivePage() !== target) throw new BridgeError('STALE')
  }
  async function verify() {
    active()
    const v = checkedMedia(await page.evaluate(command, key, { op: 'verify' }))
    active()
    if (v.ok !== true) throw new BridgeError('STALE')
  }
  async function read(expected = ''): Promise<State> {
    await verify()
    const state = checkedMedia(await page.evaluate(videoState, key, css, duration, ratio, format, expected))
    active()
    return state
  }
  async function click(selector: string, nth?: number, pin: string | false = 'selected') {
    if (nth !== undefined && nth < 0) throw new BridgeError('UNAVAILABLE')
    await verify()
    const pinned = pin && [css.menu, css.tool, css.ratio].includes(selector)
    if (selector === css.tool || selector === css.menu) {
      await wait(550, undefined, { signal })
      await verify()
    }
    const result = pinned
      ? await page.click(`${selector}[data-alps-video-action="${pin}"]`)
      : await page.click(selector, nth === undefined ? undefined : { nth })
    if (!stableMatch(result.match_level)) throw new BridgeError('PROTOCOL')
  }
  async function until(ready: (v: State) => boolean, ms = 12000, delay = 150) {
    const end = Date.now() + ms
    do {
      const v = await read()
      if (ready(v)) return v
      await wait(delay, undefined, { signal })
    } while (Date.now() < end)
    throw new BridgeError('TIMEOUT')
  }
  function fresh(v: State, uploaded = false) {
    if (v.draft || (!uploaded && v.attached)) throw new BridgeError('DRAFT')
    if (!v.empty || v.queries || v.responses || v.busy || v.path !== '/app') throw new BridgeError('STALE')
  }
  const configured = (v: State) =>
    v.selected && v.durationMatched && v.ratioMatched && v.formatMatched

  async function prepare() {
    let v = await until(v => v.draft || (v.empty && (v.selected || v.tools >= 0)))
    fresh(v)
    if (!v.selected) {
      await click(css.tools, v.tools, false)
      v = await until(v => v.tool !== -1 || v.moreTools !== -1)
      fresh(v)
      if (v.tool === -1) {
        if (v.moreTools < 0) throw new BridgeError('UNAVAILABLE')
        await wait(550, undefined, { signal })
        await verify()
        const hovered = await page.hover(`${css.menu}[data-alps-video-action="more-tools"]`)
        if (!stableMatch(hovered.match_level)) throw new BridgeError('PROTOCOL')
        v = await until(v => v.tool !== -1)
        fresh(v)
      }
      await click(css.tool, v.tool)
    }
    // The chip is mounted before the controls. A missing trigger here is
    // not evidence that the account lacks the requested feature.
    v = await until(v => v.selected && v.durationTrigger >= 0 && v.ratioTrigger >= 0 && v.formatTrigger >= 0)
    fresh(v)
    if (!v.durationMatched) {
      if (v.durationTrigger < 0) throw new BridgeError('UNSUPPORTED')
      await click(css.ratio, v.durationTrigger, 'duration')
      v = await until(v => v.durationItem !== -1)
      fresh(v)
      await click(css.menu, v.durationItem, 'duration-item')
      v = await until(v => v.selected && v.durationMatched)
      fresh(v)
    }
    if (!v.ratioMatched) {
      if (v.ratioTrigger < 0) throw new BridgeError('UNSUPPORTED')
      await click(css.ratio, v.ratioTrigger, 'ratio')
      v = await until(v => v.ratioItem !== -1)
      fresh(v)
      await click(css.menu, v.ratioItem, 'ratio-item')
      v = await until(v => v.selected && v.ratioMatched)
      fresh(v)
    }
    if (!v.formatMatched) {
      if (v.formatTrigger < 0) throw new BridgeError('UNSUPPORTED')
      await click(css.ratio, v.formatTrigger, 'format')
      v = await until(v => v.formatItem !== -1)
      fresh(v)
      await click(css.menu, v.formatItem, 'format-item')
      await until(v => v.selected && v.formatMatched)
    }
  }

  async function upload() {
    input.progress?.('uploading')
    await uploadChunks(page, key, verify, css, images, 'video')
    await until(v => { fresh(v, true); return v.ready }, 45000, 350)
  }

  async function submit() {
    input.progress?.('submitting')
    let v = await read()
    fresh(v, !!images.length)
    if (!configured(v) || (images.length && !v.ready)) throw new BridgeError('STALE')
    await verify()
    const fill = await page.fillText(css.editor, prompt)
    if (!fill.verified || !stableMatch(fill.match_level)) throw new BridgeError('PROTOCOL')
    v = await read(prompt)
    if (!configured(v) || !v.filled || v.busy || v.queries || v.responses ||
        v.path !== '/app' || (images.length ? !v.ready : v.attached)) {
      throw new BridgeError('STALE')
    }
    await verify()
    await page.pressKey('Enter')
    input.progress?.('generating')
  }

  const complete = (v: State) => v.queries === 1 && v.responses === 1 && !v.busy && !v.failed
  async function result() {
    const receipt = Date.now() + 25000
    let textOnlySince = 0
    return until(v => {
      if (v.failed) throw new BridgeError('NO_VIDEO')
      if (!v.queries && Date.now() >= receipt) throw new BridgeError('TIMEOUT')
      if (complete(v)) {
        if (v.videoReady && (v.direct !== -1 || v.more !== -1)) return true
        if (v.textOnly) {
          textOnlySince ||= Date.now()
          if (Date.now() - textOnlySince >= 4000) throw new BridgeError('NO_VIDEO')
          return false
        }
      }
      textOnlySince = 0
      return false
    }, 1200000, 500)
  }

  async function download(v: State): Promise<VideoDownloaded> {
    input.progress?.('downloading')
    const { width, height, durationSec, isGifOutput } = v
    let trigger: () => Promise<void>
    if (v.direct >= 0) {
      trigger = async () => {
        await verify()
        const result = await page.click('model-response button[data-alps-video-action="download"]')
        if (!stableMatch(result.match_level)) throw new BridgeError('PROTOCOL')
      }
    } else {
      if (v.more < 0 || v.downloadItem !== -1) throw new BridgeError('DOWNLOAD')
      await click(css.more, v.more, false)
      v = await until(x => x.downloadItem !== -1)
      if (v.downloadItem < 0 || !complete(v) || !v.videoReady) throw new BridgeError('DOWNLOAD')
      trigger = () => click(css.menu, v.downloadItem, 'download-item')
    }

    const pattern = isGifOutput ? 'Gemini_Generated_Image' : 'gemini_generated_video'
    const startedAt = Date.now()
    const file = await downloadWithHeartbeat(page, verify, pattern, trigger, signal)
    const base = file?.filename?.split(/[\\/]/).at(-1) || ''
    if (file?.downloaded !== true || !file.filename || file.error || (file.state && file.state !== 'complete') ||
        (file.danger && file.danger !== 'safe') || (format === 'gif') !== /\.gif$/i.test(base) ||
        !/^(?:gemini_generated_video|Gemini_Generated_Video|Gemini_Generated_Image)[\w ()-]*\.(?:mp4|gif)$/i.test(base)) {
      throw new BridgeError('DOWNLOAD')
    }
    return {
      path: file.filename,
      width,
      height,
      ...(durationSec ? { duration: durationSec } : {}),
      format: base.toLowerCase().endsWith('.gif') ? 'gif' : 'mp4',
      startedAt,
    }
  }

  await prepare()
  if (images.length) await upload()
  await submit()
  return await download(await result())
}
