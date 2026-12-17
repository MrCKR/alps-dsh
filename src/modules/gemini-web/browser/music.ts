import { setTimeout as wait } from 'node:timers/promises'
import type { MusicCall, MusicDownloaded, MusicDuration, MusicFormat, MusicGenre, MusicVocals } from '../images/types.ts'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import { command } from './page.ts'
import { checkedMedia, downloadWithHeartbeat, mediaCss as css, stableMatch, uploadChunks, type Upload } from './media.ts'

// Return only control state, never response content, file data or media URLs.
function musicState(
  key: string,
  s: typeof css,
  duration: MusicDuration,
  vocals: MusicVocals,
  genre: MusicGenre,
  format: MusicFormat,
  prompt: string,
) {
  const handle = (window as any)[Symbol.for(key)]
  if (location.origin !== 'https://gemini.google.com' || window.top !== window || typeof handle !== 'function' ||
      handle({ op: 'verify' })?.ok !== true) return { error: 'STALE' }
  if (document.visibilityState !== 'visible' && !document.querySelector('user-query')) return { error: 'UNAVAILABLE' }
  const all = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) =>
    Array.from(parent.querySelectorAll<T>(selector))
  const visible = (e: HTMLElement) => e.offsetWidth !== 0 && e.offsetHeight !== 0
  const disabled = (e: HTMLElement) => e.matches(':disabled,[aria-disabled=true]')
  const text = (e?: HTMLElement) => e?.innerText?.trim() ?? ''
  const label = (e: HTMLElement) => e.getAttribute('aria-label')?.trim() ?? ''
  const pinItem = (selector: string, hits: HTMLElement[], list: HTMLElement[], pin: string) => {
    if (!hits.length) return -1
    if (hits.length !== 1 || disabled(hits[0])) return -2
    if (selector === s.menu || selector === s.tool || selector === s.ratio) {
      hits[0].setAttribute('data-alps-music-action', pin)
    }
    return list.indexOf(hits[0])
  }
  const find = (selector: string, matches: (e: HTMLElement, idx: number, list: HTMLElement[]) => boolean, pin = 'selected') => {
    const list = all(selector).filter(visible)
    return pinItem(selector, list.filter((e, i) => matches(e, i, list)), list, pin)
  }
  const findMenu = (matches: (e: HTMLElement) => boolean, pin: string) => {
    const panels = all('.cdk-overlay-pane .mat-mdc-menu-panel').filter(visible)
    const list = panels.length ? all('[role^=menuitem]', panels[panels.length - 1]).filter(visible) : all(s.menu).filter(visible)
    return pinItem(s.menu, list.filter(matches), list, pin)
  }

  const boxes = all(s.editor)
  if (boxes.length > 1) return { error: 'STALE' }
  const draft = boxes[0]?.innerText?.replace(/\r\n/g, '\n').trim()
  const segments = all(s.segment).map(e => ({
    pressed: e.getAttribute('aria-pressed') === 'true',
    disabled: disabled(e),
    mode: /^(任务|任務|Tasks?|Spark)$/i.test(text(e)) ? 'task' : /^(对话|對話|聊天|Chat|Conversation)$/i.test(text(e)) ? 'chat' : '',
  }))
  const queries = all('user-query').length, responses = all('model-response')
  const root = responses.length === 1 ? responses[0] : undefined
  const labels = root ? all('[aria-label]', root).filter(e => !e.closest('.markdown')).map(label) : []

  const audios = root ? all<HTMLAudioElement>('audio', root) : []
  const videos = root ? all<HTMLVideoElement>('video', root) : []
  const audioEl = audios.find(a => !!a.src || !!a.currentSrc || !!a.querySelector('source[src]') || Number.isFinite(a.duration))
  const videoEl = videos.find(v => !!v.src || !!v.currentSrc || v.videoWidth >= 128 || Number.isFinite(v.duration))
  const playControl = root ? all('button[aria-label*="播放"],button[aria-label*="暂停"],button[aria-label*="Play" i],button[aria-label*="Pause" i]', root).some(e => !e.closest('.markdown')) : false

  const thumbs = all<HTMLImageElement>(s.thumbs)
  const remove = all(s.remove).length
  const loading = all('mat-progress-spinner,[role=progressbar]').some(e => e.offsetWidth > 0)
  const ready = !loading && (remove === thumbs.length || thumbs.length > 0) && (handle.imageUpload as Upload | undefined)?.matches?.(thumbs)
  const boxPlaceholder = boxes[0]?.getAttribute('data-placeholder') ?? ''
  const selected = !!document.querySelector('button[aria-label*="取消选择"][aria-label*="音乐"],button[aria-label*="取消選"][aria-label*="音樂"],button[aria-label*="Deselect" i][aria-label*="music" i]') ||
    /(?:创作的音乐|描述.*音乐|Create music|Describe.*music|music)/i.test(boxPlaceholder)
  const composerButtons = all('button.mat-mdc-menu-trigger').filter(visible)

  const composer = document.querySelector<HTMLElement>('input-area-v2')
  const triggers = Array.from(
    composer && typeof composer.querySelectorAll === 'function'
      ? composer.querySelectorAll<HTMLElement>('button.mat-mdc-menu-trigger')
      : all(s.ratio),
  ).filter(visible)
  const findTrigger = (matches: (e: HTMLElement, idx: number, list: HTMLElement[]) => boolean, pin: string) =>
    pinItem(s.ratio, triggers.filter((e, i) => matches(e, i, triggers)), triggers, pin)
  const durLabelRe = /^(时长|時長|Duration)/i
  const durAnyRe = /^(短版|标准|標準|Short|Standard)$/i
  const durTargetRe = duration === 'short' ? /^(短版|Short)$/i : /^(标准|標準|Standard)$/i
  const isDurTrigger = (e: HTMLElement) => durLabelRe.test(text(e)) || durLabelRe.test(label(e)) || durAnyRe.test(text(e))

  const vocLabelRe = /^(人声|人聲|Vocals?)/i
  const vocAnyRe = /^(开启人声|開啟人聲|纯音乐|純音樂|Vocals|Instrumental)$/i
  const vocTargetRe = vocals === 'custom'
    ? /^(自定义|自訂|Custom)(?:[\s,，]|$)/i
    : vocals === 'vocals'
      ? /^(开启人声|開啟人聲|Vocals)$/i
      : /^(纯音乐|純音樂|Instrumental)$/i
  const isVocTrigger = (e: HTMLElement, idx: number) =>
    vocLabelRe.test(text(e)) || vocLabelRe.test(label(e)) || vocAnyRe.test(text(e)) ||
    (triggers.length === 3 && idx === 1 && /^(自定义|自訂|Custom)/i.test(text(e)))

  const genreLabelRe = /^(流派|Genre)/i
  const genrePatterns: Record<string, string> = {
    'custom': '^(自定义|自訂|Custom)(?:[\\s,，]|$)',
    'pop': '^(流行|Pop)$',
    'hip-hop': '^(嘻哈与说唱|嘻哈與說唱|Hip[- ]?hop(?:\\s*(?:&|and)\\s*Rap)?)$',
    'rock': '^(摇滚|搖滾|Rock)$',
    'k-pop': '^(韩国流行音乐|韓國流行音樂|K[- ]?Pop)$',
    'latin': '^(拉丁|Latin)$',
    'electronic': '^(电子|電子|Electronic)$',
    'r&b': '^(R&B|RnB)$',
    'country': '^(乡村|鄉村|Country)$',
    'afrobeats': '^(非洲节拍|非洲節拍|Afrobeats?)$',
    'reggae': '^(雷鬼|Reggae)$',
    'jazz-blues': '^(爵士与布鲁斯|爵士與藍調|Jazz(?:\\s*(?:&|and)\\s*Blues)?)$',
    'classical': '^(古典|Classical)$',
    'folk': '^(民谣|民謠|Folk)$',
    'lo-fi': '^(低保真|Lo[- ]?fi)$',
    'acoustic': '^(原声|原聲|Acoustic)$',
    'cinematic': '^(电影配乐|電影配樂|Cinematic)$',
    'ambient': '^(氛围音乐|氛圍音樂|Ambient)$',
  }
  const genreTargetRe = new RegExp(genrePatterns[genre] || '^$', 'i')
  const isGenreTrigger = (e: HTMLElement, idx: number) =>
    genreLabelRe.test(text(e)) || genreLabelRe.test(label(e)) ||
    (triggers.length === 3 && idx === 2 && !isDurTrigger(e) && !isVocTrigger(e, idx))

  const durationMatched = duration === 'auto' || triggers.some(e =>
    durTargetRe.test(text(e)) ||
    (durLabelRe.test(label(e)) && durTargetRe.test(label(e).replace(durLabelRe, '').replace(/^[，,\s:：]+/, ''))),
  )
  const vocalsMatched = vocals === 'auto' || triggers.some((e, idx) =>
    isVocTrigger(e, idx) && (
      vocTargetRe.test(text(e)) ||
      (vocLabelRe.test(label(e)) && vocTargetRe.test(label(e).replace(vocLabelRe, '').replace(/^[，,\s:：]+/, '')))
    ),
  )
  const genreMatched = genre === 'auto' || triggers.some((e, idx) =>
    isGenreTrigger(e, idx) && (
      genreTargetRe.test(text(e)) ||
      (genreLabelRe.test(label(e)) && genreTargetRe.test(label(e).replace(genreLabelRe, '').replace(/^[，,\s:：]+/, '')))
    ),
  )

  const downloadSelector = 'button[aria-label*="下载音乐"],button[aria-label*="下载音频"],button[aria-label*="下载曲目"],button[aria-label*="下载视频"],button[aria-label*="Download music" i],button[aria-label*="Download audio" i],button[aria-label*="Download track" i],button[aria-label*="Download video" i],model-response button[aria-label*="下载"],model-response button[aria-label*="Download" i]'
  const directList = root ? all(downloadSelector, root) : []
  const directIdx = (() => {
    if (!root) return -1
    const allBtns = all(downloadSelector)
    const hits = directList.filter(e => !disabled(e) && !e.closest('.markdown'))
    if (!hits.length) return -1
    if (hits.length !== 1) return -2
    hits[0].setAttribute('data-alps-music-action', 'download')
    return Math.max(0, allBtns.indexOf(hits[0]))
  })()

  const downloadChoiceRe = format === 'video'
    ? /^(视频|影片|MP4|Video)/i
    : /^(纯音频|純音訊|仅音频|僅音訊|音频|Audio|MP3)/i

  const rawDuration = audioEl && Number.isFinite(audioEl.duration)
    ? audioEl.duration
    : (videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : undefined)

  return {
    path: location.pathname,
    segments,
    queries,
    responses: responses.length,
    empty: draft === '',
    draft: !!draft,
    filled: draft === prompt && boxes[0]?.contains(document.activeElement),
    attached: !!(thumbs.length || remove || all<HTMLInputElement>(s.files).some(e => e.files?.length)),
    ready: !!ready,
    selected,
    tools: find(s.tools, () => true),
    tool: find(s.tool, e => /^(制作音乐|创作音乐|建立音樂|製作音樂|Create music|Music)$/i.test(text(e))),
    moreTools: findMenu(e => /^(更多工具|More tools)$/i.test(text(e)), 'more-tools'),
    durationTrigger: findTrigger(e => isDurTrigger(e), 'duration'),
    durationMatched,
    durationItem: findMenu(e => durTargetRe.test(text(e)) || durTargetRe.test(label(e)), 'duration-item'),
    vocalsTrigger: findTrigger((e, idx) => isVocTrigger(e, idx), 'vocals'),
    vocalsMatched,
    vocalsItem: findMenu(e => vocTargetRe.test(text(e)) || vocTargetRe.test(label(e)), 'vocals-item'),
    genreTrigger: findTrigger((e, idx) => isGenreTrigger(e, idx), 'genre'),
    genreMatched,
    genreItem: findMenu(e => genreTargetRe.test(text(e)) || genreTargetRe.test(label(e)), 'genre-item'),
    busy: !!document.querySelector('button[aria-label*="停止"],button[aria-label^="Stop " i]'),
    failed: !!root?.querySelector('error-card,[data-test-id="error-card"]') ||
      labels.some(l => /^(已取消|已停止|失败|失敗|任务失败|Failed|Task failed|Cancelled|Canceled|Stopped)$/i.test(l)),
    textOnly: !!root && !audios.length && !videos.length && !playControl && !root.querySelector('generated-music') && !!text(root.querySelector<HTMLElement>('.markdown') ?? undefined),
    musicReady: !!root && (!!audioEl || !!videoEl || playControl || !!root.querySelector('generated-music') || directIdx >= 0),
    durationSec: rawDuration,
    direct: directIdx,
    more: find(s.more, e => !e.closest('.markdown')),
    downloadItem: findMenu(e => /^(下载|下載|Download)/i.test(text(e)), 'download-item'),
    downloadChoice: findMenu(e => downloadChoiceRe.test(text(e)) || downloadChoiceRe.test(label(e)), 'download-choice'),
  }
}

type State = ReturnType<typeof musicState>

export async function makeMusic(page: Page, key: string, input: MusicCall): Promise<MusicDownloaded> {
  const { duration, vocals, genre, format, images, signal } = input
  const prompt = input.prompt.trim().replace(/\r?\n/g, ' ')
  if (!prompt || !['auto', 'short', 'standard'].includes(duration) ||
      !['auto', 'custom', 'vocals', 'instrumental'].includes(vocals) ||
      !['auto', 'audio', 'video'].includes(format)) {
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
    const state = checkedMedia(await page.evaluate(musicState, key, css, duration, vocals, genre, format, expected))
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
      ? await page.click(`${selector}[data-alps-music-action="${pin}"]`)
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
  const modeOK = (v: State) => !v.segments.length ||
    (v.segments.filter(x => x.pressed).length === 1 && v.segments.some(x => x.mode === 'chat' && x.pressed)) ||
    v.selected
  const configured = (v: State) =>
    modeOK(v) && v.selected && v.durationMatched && v.vocalsMatched && v.genreMatched

  async function pickOption(
    trigger: number,
    triggerPin: string,
    itemKey: 'durationItem' | 'vocalsItem' | 'genreItem',
    itemPin: string,
    matchedKey: 'durationMatched' | 'vocalsMatched' | 'genreMatched',
  ) {
    if (trigger < 0) throw new BridgeError('UNSUPPORTED')
    await click(css.ratio, trigger, triggerPin)
    const v = await until(s => s[itemKey] !== -1)
    fresh(v)
    await click(css.menu, v[itemKey], itemPin)
    const done = await until(s => s.selected && s[matchedKey])
    fresh(done)
    return done
  }

  async function prepare() {
    let v = await until(v => v.draft || (v.empty && (v.selected || v.tools >= 0)))
    fresh(v)
    if (!modeOK(v)) {
      const choices = v.segments.filter(x => !x.pressed)
      if (choices.length !== 1 || choices[0].mode !== 'chat' || choices[0].disabled) throw new BridgeError('UNSUPPORTED')
      await click(`${css.segment}[aria-pressed=false]`, undefined, false)
      v = await until(modeOK)
      fresh(v)
    }
    if (!v.selected) {
      await click(css.tools, v.tools, false)
      await wait(600, undefined, { signal })
      v = await until(v => v.tool !== -1 || v.moreTools !== -1)
      fresh(v)
      if (v.tool === -1) {
        if (v.moreTools < 0) throw new BridgeError('UNSUPPORTED')
        const reachable = await page.evaluate((p) => !!document.querySelector(`[data-alps-music-action="${p}"]`), 'more-tools')
        if (!reachable) throw new BridgeError('UNAVAILABLE')
        const hover = (page as any).hover
        if (typeof hover === 'function') {
          await hover.call(page, '[data-alps-music-action="more-tools"]')
        } else {
          await page.evaluate((p) => {
            const el = document.querySelector(`[data-alps-music-action="${p}"]`)
            if (el) for (const type of ['mouseenter', 'mouseover', 'mousemove']) {
              el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
            }
          }, 'more-tools')
        }
        await wait(600, undefined, { signal })
        await verify()
        v = await until(v => v.tool !== -1)
        fresh(v)
      }
      await click(css.tool, v.tool)
      v = await until(v => v.selected && (duration === 'auto' || v.durationTrigger >= 0)
        && (vocals === 'auto' || v.vocalsTrigger >= 0) && (genre === 'auto' || v.genreTrigger >= 0))
      fresh(v)
    }
    if (!v.durationMatched) {
      v = await pickOption(v.durationTrigger, 'duration', 'durationItem', 'duration-item', 'durationMatched')
    }
    if (!v.vocalsMatched) {
      v = await pickOption(v.vocalsTrigger, 'vocals', 'vocalsItem', 'vocals-item', 'vocalsMatched')
    }
    if (!v.genreMatched) {
      await pickOption(v.genreTrigger, 'genre', 'genreItem', 'genre-item', 'genreMatched')
    }
  }

  async function upload() {
    input.progress?.('uploading')
    await uploadChunks(page, key, verify, css, images, 'music')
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
      if (v.failed) throw new BridgeError('NO_IMAGE')
      if (!v.queries && Date.now() >= receipt) throw new BridgeError('TIMEOUT')
      if (complete(v)) {
        if (v.musicReady && (v.direct !== -1 || v.more !== -1)) return true
        if (v.textOnly) {
          textOnlySince ||= Date.now()
          if (Date.now() - textOnlySince >= 4000) throw new BridgeError('NO_IMAGE')
          return false
        }
      }
      textOnlySince = 0
      return false
    }, 1200000, 500)
  }

  async function download(v: State): Promise<MusicDownloaded> {
    input.progress?.('downloading')
    const { durationSec } = v
    const downloadSelector = 'button[aria-label*="下载音乐"],button[aria-label*="下载音频"],button[aria-label*="下载曲目"],button[aria-label*="下载视频"],button[aria-label*="Download music" i],button[aria-label*="Download audio" i],button[aria-label*="Download track" i],button[aria-label*="Download video" i],model-response button[aria-label*="下载"],model-response button[aria-label*="Download" i]'
    let trigger: () => Promise<void>
    if (v.direct >= 0) {
      trigger = async () => {
        await verify()
        const result = await page.click(`${downloadSelector}[data-alps-music-action="download"]`)
        if (!stableMatch(result.match_level)) throw new BridgeError('PROTOCOL')
      }
    } else {
      if (v.more < 0 || v.downloadItem !== -1) throw new BridgeError('DOWNLOAD')
      await click(css.more, v.more, false)
      v = await until(x => x.downloadItem !== -1)
      if (v.downloadItem < 0 || !complete(v) || !v.musicReady) throw new BridgeError('DOWNLOAD')
      trigger = () => click(css.menu, v.downloadItem, 'download-item')
    }

    const onSubmenu = async (waitSignal: AbortSignal) => {
      const deadline = Date.now() + 1800
      while (Date.now() < deadline) {
        await wait(350, undefined, { signal: waitSignal })
        const cur = await read()
        if (cur.downloadChoice >= 0) {
          await click(css.menu, cur.downloadChoice, 'download-choice')
          return
        }
      }
    }

    const startedAt = Date.now()
    const file = await downloadWithHeartbeat(page, verify, '', trigger, signal, onSubmenu)
    const base = file?.filename?.split(/[\\/]/).at(-1) || ''
    const extMatch = /^[\w ()-]+\.(mp3|wav|mp4|m4a)$/i.exec(base)
    if (file?.downloaded !== true || !file.filename || file.error || (file.state && file.state !== 'complete') ||
        (file.danger && file.danger !== 'safe') || !extMatch) {
      throw new BridgeError('DOWNLOAD')
    }
    return {
      path: file.filename,
      ...(durationSec ? { duration: durationSec } : {}),
      format: extMatch[1].toLowerCase() as MusicDownloaded['format'],
      startedAt,
    }
  }

  await prepare()
  if (images.length) await upload()
  await submit()
  return await download(await result())
}
