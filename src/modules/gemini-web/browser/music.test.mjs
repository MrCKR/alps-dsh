import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { makeMusic } from './music.ts'
import { command } from './page.ts'

const ref = (color, size = 4) => ({ data: new Uint8Array(size).fill(color), mediaType: 'image/png' })
const element = (innerText = '', attrs = {}) => ({
  innerText,
  offsetWidth: 100,
  offsetHeight: 32,
  getAttribute: name => attrs[name],
  matches: () => false,
  closest: () => null,
})

function fixture({
  duration = 'standard',
  vocals = 'instrumental',
  genre = 'cinematic',
  format = 'audio',
  images = [ref(42)],
  startInTaskMode = true,
  hasSubmenu = false,
  directDownload = true,
  filename = 'C:\\Downloads\\gemini_generated_music_abc.mp3',
} = {}) {
  const ctrl = new AbortController()
  const progress = []
  const f = {
    mode: startInTaskMode ? 'task' : 'chat',
    selected: false,
    menu: '',
    duration: '时长',
    vocals: '人声',
    genre: '流派',
    thumbs: [],
    submitted: 0,
    armed: false,
    dropEvents: [],
    submenuClicked: false,
    download: { downloaded: true, state: 'complete', filename },
  }
  const input = {
    profile: 'chrome1',
    identity: 'a'.repeat(64),
    prompt: 'guqin and flowing river soundtrack',
    duration,
    vocals,
    genre,
    format,
    images,
    headers: {},
    signal: ctrl.signal,
    progress: s => progress.push(s),
  }
  const box = { ...element(), contains: e => e === box }
  const dropArea = {
    dispatchEvent(evt) {
      f.dropEvents.push(evt.type)
      if (evt.type === 'drop') {
        f.thumbs = evt.dataTransfer.files.map(file => ({
          naturalWidth: 512, naturalHeight: 512, complete: true, color: file.color,
        }))
      }
    },
  }
  class DragEvent { constructor(type, init) { this.type = type; this.dataTransfer = init.dataTransfer } }
  class DataTransfer { files = []; items = { add: file => this.files.push(file) } }
  class OffscreenCanvas {
    getContext() { return this }
    drawImage(src) { this.color = src.color }
    getImageData() { return { data: new Uint8ClampedArray([this.color]) } }
  }
  const createImageBitmap = async file => {
    file.color = (await file.bytes())[0]
    return { width: 512, height: 512, color: file.color, close() {} }
  }

  let s
  const marked = new Map()
  const choices = (selector, labels, attrsList = []) => labels.map((x, i) => ({
    ...element(x, attrsList[i] || {}),
    setAttribute(a, b) {
      if (a === 'data-alps-music-action') marked.set(`${selector}:${b}`, i)
    },
  }))

  const dlSelector = 'model-response button'
  const dlBtns = directDownload ? choices(dlSelector, [''], [{ 'aria-label': '下载音乐作品' }]) : []
  if (directDownload) dlBtns[0].closest = sel => sel === '.markdown' ? {} : null
  const card = { querySelectorAll: selector => selector === s.download ? dlBtns : [] }
  const root = {
    querySelectorAll(selector) {
      if (selector === 'audio') return [{ src: 'blob:https://gemini.google.com/1', duration: 92 }]
      if (selector === 'generated-music' && directDownload) return [card]
      return []
    },
    querySelector: () => null,
  }

  const location = { origin: 'https://gemini.google.com', pathname: '/app' }
  const window = {}; window.top = window; window[Symbol.for('test')] = () => ({ ok: true })
  const document = {
    visibilityState: 'visible',
    querySelector(selector) {
      if (selector === 'input-area-v2') return dropArea
      return this.querySelectorAll(selector)[0]
    },
    querySelectorAll(selector) {
      if (selector === s.editor) return [box]
      if (selector === s.segment) {
        return [
          element('对话', { 'aria-pressed': f.mode === 'chat' ? 'true' : 'false' }),
          element('任务', { 'aria-pressed': f.mode === 'task' ? 'true' : 'false' }),
        ]
      }
      if (selector === s.tools) return [element()]
      if (selector === s.tool && f.menu === 'tools') return choices(selector, ['制作图片', '制作视频', '制作音乐'])
      if (selector.includes('取消选择') && selector.includes('音乐') && f.selected) return [element()]
      if (selector === s.ratio && f.selected) return choices(selector, [f.duration, f.vocals, f.genre])
      if (selector === s.menu && f.menu === 'duration') return choices(selector, ['短版', '标准'])
      if (selector === s.menu && f.menu === 'vocals') return choices(selector, ['自定义\n根据你的提示', '开启人声', '纯音乐'])
      if (selector === s.menu && f.menu === 'genre') return choices(selector, ['自定义\n根据你的提示', '流行', '电影配乐', '氛围音乐'])
      if (selector === s.more && f.submitted && !directDownload) return choices(selector, [''])
      if (selector === s.menu && f.menu === 'more') return choices(selector, ['下载'])
      if (selector === s.menu && f.menu === 'download-choice') return choices(selector, ['视频\n音频和封面图片', '纯音频\nMP3 音轨'])
      if (selector === s.files) return []
      if (selector === s.thumbs) return f.thumbs
      if (selector === s.remove) return f.thumbs.map(() => element())
      if (selector === 'user-query' && f.submitted) return [element()]
      if (selector === 'model-response' && f.submitted) return [root]
      if (selector === dlSelector && f.submitted) return dlBtns
      return []
    },
  }
  const context = { window, location, document, File, DragEvent, DataTransfer, OffscreenCanvas, createImageBitmap, atob }
  let verified = false
  const consume = () => { assert.equal(verified, true); verified = false }
  let resolveDownload
  const page = {
    getActivePage: () => 'owned',
    async evaluate(fn, ...args) {
      if (fn === command) { verified = true; return { ok: true } }
      consume(); s = args[1]
      return await runInNewContext(`(${fn})(...${JSON.stringify(args)})`, context)
    },
    async click(selector, opts) {
      consume()
      const m = /\[data-alps-music-action="([^"]+)"\]$/.exec(selector)
      if (m) {
        selector = selector.slice(0, -m[0].length)
        opts = { nth: marked.get(`${selector}:${m[1]}`) }
      }
      if (selector === `${s.segment}[aria-pressed=false]`) f.mode = 'chat'
      else if (selector === s.tools) f.menu = 'tools'
      else if (selector === s.tool) { assert.equal(opts.nth, 2); f.selected = true; f.menu = '' }
      else if (selector === s.ratio) f.menu = opts.nth === 0 ? 'duration' : opts.nth === 1 ? 'vocals' : 'genre'
      else if (selector === s.menu && f.menu === 'duration') { f.duration = opts.nth === 0 ? '短版' : '标准'; f.menu = '' }
      else if (selector === s.menu && f.menu === 'vocals') {
        f.vocals = opts.nth === 0 ? '自定义' : opts.nth === 1 ? '开启人声' : '纯音乐'
        f.menu = ''
      } else if (selector === s.menu && f.menu === 'genre') {
        f.genre = ['自定义', '流行', '电影配乐', '氛围音乐'][opts.nth]
        f.menu = ''
      } else if (selector === s.more) f.menu = 'more'
      else if (selector === s.menu && f.menu === 'more') {
        f.menu = hasSubmenu ? 'download-choice' : ''
        if (!hasSubmenu) resolveDownload?.(f.download)
      } else if (selector === s.menu && f.menu === 'download-choice') {
        f.submenuClicked = opts.nth
        f.menu = ''
        resolveDownload?.(f.download)
      } else if (selector === dlSelector) {
        assert.equal(opts.nth, 0)
        assert.ok(f.armed)
        f.menu = hasSubmenu ? 'download-choice' : ''
        if (!hasSubmenu) resolveDownload?.(f.download)
      } else assert.fail(`Unexpected click: ${selector}`)
      return { match_level: 'exact' }
    },
    async fillText(selector, text) {
      consume()
      assert.equal(selector, s.editor)
      box.innerText = text
      document.activeElement = box
      return { verified: true, match_level: 'stable' }
    },
    async pressKey(key) {
      consume()
      assert.equal(key, 'Enter')
      f.submitted++
      box.innerText = ''
      f.thumbs = []
      location.pathname = '/app/mus123'
    },
    async waitForDownload(pattern) {
      consume()
      assert.equal(pattern, format === 'video' ? '.mp4' : directDownload ? '.mp3' : '')
      f.armed = true
      if (!hasSubmenu) return f.download
      return await new Promise(resolve => { resolveDownload = resolve })
    },
  }
  return { f, progress, run: () => makeMusic(page, 'test', input) }
}

test('makeMusic switches to Chat mode, configures duration/vocals/genre, uploads reference via drop, and downloads MP3', async () => {
  const { f, progress, run } = fixture({
    duration: 'standard',
    vocals: 'instrumental',
    genre: 'cinematic',
    format: 'audio',
    images: [ref(42)],
  })
  const out = await run()
  assert.equal(out.format, 'mp3')
  assert.equal(out.duration, 92)
  assert.equal(f.mode, 'chat')
  assert.equal(f.duration, '标准')
  assert.equal(f.vocals, '纯音乐')
  assert.equal(f.genre, '电影配乐')
  assert.deepEqual(f.dropEvents, ['dragenter', 'dragover', 'drop'])
  assert.deepEqual(progress, ['uploading', 'submitting', 'generating', 'downloading'])
})

test('makeMusic handles custom vocals & custom genre cleanly and selects requested format from download submenu', async () => {
  const { f, progress, run } = fixture({
    duration: 'short',
    vocals: 'custom',
    genre: 'custom',
    format: 'video',
    images: [],
    startInTaskMode: false,
    hasSubmenu: true,
    directDownload: false,
    filename: 'C:\\Downloads\\gemini_generated_music_clip.mp4',
  })
  const out = await run()
  assert.equal(out.format, 'mp4')
  assert.equal(f.duration, '短版')
  assert.equal(f.vocals, '自定义')
  assert.equal(f.genre, '自定义')
  assert.equal(f.submenuClicked, 0)
  assert.deepEqual(progress, ['submitting', 'generating', 'downloading'])
})

test('music inside markdown uses the MP3 menu and accepts a Chinese title', async () => {
  const { f, run } = fixture({ duration: 'auto', genre: 'auto', vocals: 'auto', images: [], hasSubmenu: true,
    filename: 'C:\\Downloads\\桨声入梦 (1).mp3' })
  assert.equal((await run()).format, 'mp3')
  assert.equal(f.submenuClicked, 1)
  assert.equal(f.submitted, 1)
})

test('an MP4 cannot satisfy an audio download, including when the title contains MP3', async () => {
  const { f, run } = fixture({ duration: 'auto', genre: 'auto', vocals: 'auto', images: [], filename: 'C:\\Downloads\\MP3_测试.mp4' })
  await assert.rejects(run(), { code: 'DOWNLOAD' })
  assert.equal(f.submitted, 1)
})

test('makeMusic with auto defaults leaves composer dropdowns untouched and downloads WAV via More menu', async () => {
  const { f, progress, run } = fixture({
    duration: 'auto',
    vocals: 'auto',
    genre: 'auto',
    format: 'auto',
    images: [],
    startInTaskMode: false,
    directDownload: false,
    filename: 'C:\\Downloads\\gemini_generated_audio_1.wav',
  })
  const out = await run()
  assert.equal(out.format, 'wav')
  assert.equal(f.duration, '时长')
  assert.equal(f.vocals, '人声')
  assert.equal(f.genre, '流派')
  assert.deepEqual(progress, ['submitting', 'generating', 'downloading'])
})
