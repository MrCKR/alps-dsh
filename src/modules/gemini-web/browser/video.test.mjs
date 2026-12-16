import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { makeVideo } from './video.ts'
import { command } from './page.ts'

const ref = (color, size = 4) => ({ data: new Uint8Array(size).fill(color), mediaType: 'image/png' })
const element = (innerText = '', attrs = {}) => ({
  innerText,
  getAttribute: name => attrs[name],
  matches: () => false,
  closest: () => null,
})

function fixture({
  duration = '15s',
  ratio = '9:16',
  format = 'video',
  images = [ref(42)],
  filename = 'C:\\Downloads\\gemini_generated_video_abc.mp4',
} = {}) {
  const ctrl = new AbortController()
  const progress = []
  const f = {
    selected: false,
    menu: '',
    duration: '10 秒',
    ratio: '横向',
    format: '格式',
    thumbs: [],
    submitted: 0,
    armed: false,
    dropEvents: [],
    download: { downloaded: true, state: 'complete', filename },
  }
  const input = {
    profile: 'chrome1',
    identity: 'a'.repeat(64),
    prompt: 'animate clouds',
    duration,
    ratio,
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
  const choices = (selector, labels) => labels.map((x, i) => ({
    ...element(x),
    setAttribute(a, b) {
      if (a === 'data-alps-video-action') marked.set(`${selector}:${b}`, i)
    },
  }))

  const dlSelector = 'button[aria-label*="下载视频"],button[aria-label*="Download video" i],model-response button[aria-label*="下载"],model-response button[aria-label*="Download" i]'
  const dlBtns = choices(dlSelector, [''])
  const root = {
    querySelectorAll(selector) {
      if (selector === 'video' && format === 'video') {
        return [{ videoWidth: 720, videoHeight: 1280, duration: 15 }]
      }
      if (selector === 'generated-image img, img' && format === 'gif') {
        return [{ complete: true, naturalWidth: 720, naturalHeight: 720 }]
      }
      if (selector === dlSelector) return dlBtns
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
      if (selector === s.tools) return [element()]
      if (selector === s.tool && f.menu === 'tools') return choices(selector, ['制作图片', '制作视频'])
      if (selector.includes('取消选择') && selector.includes('视频') && f.selected) return [element()]
      if (selector === s.ratio && f.selected) return choices(selector, [f.duration, f.ratio, f.format])
      if (selector === s.menu && f.menu === 'duration') return choices(selector, ['10 秒', '15 秒'])
      if (selector === s.menu && f.menu === 'ratio') return choices(selector, ['横向 (16:9)', '纵向 (9:16)'])
      if (selector === s.menu && f.menu === 'format') return choices(selector, ['视频', 'GIF'])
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
  const page = {
    getActivePage: () => 'owned',
    async evaluate(fn, ...args) {
      if (fn === command) { verified = true; return { ok: true } }
      consume(); s = args[1]
      return await runInNewContext(`(${fn})(...${JSON.stringify(args)})`, context)
    },
    async click(selector, opts) {
      consume()
      const m = /\[data-alps-video-action="([^"]+)"\]$/.exec(selector)
      if (m) {
        selector = selector.slice(0, -m[0].length)
        opts = { nth: marked.get(`${selector}:${m[1]}`) }
      }
      if (selector === s.tools) f.menu = 'tools'
      else if (selector === s.tool) { assert.equal(opts.nth, 1); f.selected = true; f.menu = '' }
      else if (selector === s.ratio) f.menu = opts.nth === 0 ? 'duration' : opts.nth === 1 ? 'ratio' : 'format'
      else if (selector === s.menu && f.menu === 'duration') { f.duration = opts.nth === 1 ? '15 秒' : '10 秒'; f.menu = '' }
      else if (selector === s.menu && f.menu === 'ratio') { f.ratio = opts.nth === 1 ? '纵向' : '横向'; f.menu = '' }
      else if (selector === s.menu && f.menu === 'format') { f.format = opts.nth === 1 ? 'GIF' : '视频'; f.menu = '' }
      else if (selector === dlSelector) { assert.ok(f.armed); f.menu = '' }
      else assert.fail(`Unexpected click: ${selector}`)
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
      location.pathname = '/app/vid123'
    },
    async waitForDownload(pattern) {
      consume()
      assert.equal(pattern, format === 'gif' ? 'Gemini_Generated_Image' : 'gemini_generated_video')
      f.armed = true
      return f.download
    },
  }
  return { f, progress, run: () => makeVideo(page, 'test', input) }
}

test('makeVideo configures duration, aspect ratio, uploads first-frame reference via drop, and downloads MP4', async () => {
  const { f, progress, run } = fixture({ duration: '15s', ratio: '9:16', format: 'video', images: [ref(42)] })
  const out = await run()
  assert.equal(out.format, 'mp4')
  assert.equal(out.width, 720)
  assert.equal(out.height, 1280)
  assert.equal(out.duration, 15)
  assert.equal(f.duration, '15 秒')
  assert.equal(f.ratio, '纵向')
  assert.deepEqual(f.dropEvents, ['dragenter', 'dragover', 'drop'])
  assert.deepEqual(progress, ['uploading', 'submitting', 'generating', 'downloading'])
})

test('makeVideo configures GIF format and downloads animated GIF without uploading images', async () => {
  const { f, progress, run } = fixture({
    duration: '10s',
    ratio: '16:9',
    format: 'gif',
    images: [],
    filename: 'C:\\Downloads\\Gemini_Generated_Image_loop.gif',
  })
  const out = await run()
  assert.equal(out.format, 'gif')
  assert.equal(out.width, 720)
  assert.equal(f.format, 'GIF')
  assert.deepEqual(progress, ['submitting', 'generating', 'downloading'])
})
