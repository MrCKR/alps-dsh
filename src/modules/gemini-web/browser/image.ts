import { setTimeout as wait } from 'node:timers/promises'
import type { ImageCall, Downloaded } from '../images/types.ts'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import { command } from './page.ts'
import { checkedMedia, downloadWithHeartbeat, mediaCss as css, stableMatch, uploadChunks, type Upload } from './media.ts'

// Return only control state, never response content, file data or image URLs.
function imageState(key:string, s:typeof css, ratio:string, prompt:string, format: 'image' | 'gif' = 'image') {
  const handle = (window as any)[Symbol.for(key)]
  if (location.origin!=='https://gemini.google.com' || window.top!==window || typeof handle!=='function' ||
      handle({op:'verify'})?.ok!==true) return {error:'STALE'}
  if (document.visibilityState!=='visible' && !document.querySelector('user-query')) return {error:'UNAVAILABLE'}
  const all = <T extends HTMLElement = HTMLElement>(selector:string, parent:ParentNode=document) => Array.from(parent.querySelectorAll<T>(selector))
  const disabled = (e:HTMLElement) => e.matches(':disabled,[aria-disabled=true]')
  const text = (e?:HTMLElement) => e?.innerText?.trim() ?? ''
  const label = (e:HTMLElement) => e.getAttribute('aria-label')?.trim() ?? ''
  const find = (selector:string, matches:(e:HTMLElement)=>boolean, pin='selected') => {
    const list = all(selector), hits = list.filter(matches)
    if (!hits.length) return -1
    if (hits.length!==1 || disabled(hits[0])) return -2
    // Never click by a bare menu index. Gemini may replace an overlay
    // between this read and OpenCLI resolving the click target.
    if (selector===s.menu || selector===s.tool || selector===s.ratio) {
      hits[0].setAttribute('data-alps-image-action', pin)
    }
    return list.indexOf(hits[0])
  }
  const boxes = all(s.editor), pickers = all(s.picker)
  if (boxes.length>1 || pickers.length>1) return {error:'STALE'}
  const draft = boxes[0]?.innerText?.replace(/\r\n/g,'\n').trim()
  const segments = all(s.segment).map(e=>({ pressed:e.getAttribute('aria-pressed')==='true', disabled:disabled(e),
    mode:/^(任务|任務|Tasks?|Spark)$/i.test(text(e))?'task':/^(对话|對話|聊天|Chat|Conversation)$/i.test(text(e))?'chat':'' }))
  const options = all(s.option).map(e=>({id:e.dataset.modeId, checked:e.getAttribute('aria-checked')==='true', disabled:disabled(e)}))
  const queries = all('user-query').length, responses = all('model-response')
  const root = responses.length===1 ? responses[0] : undefined
  const labels = root ? all('[aria-label]',root).filter(e=>!e.closest('.markdown')).map(label) : []
  if (root) labels.push(...all('.steps-list .step-row .step-text',root).filter(e=>!e.closest('.markdown')).map(text))
  const imageControl = (e:HTMLElement) => !!e.closest('generated-image') || !e.closest('.markdown')
  const images = root ? all<HTMLImageElement>('generated-image img',root) : []
  const image = images.length===1 && images[0].complete && images[0].naturalWidth>=128 && images[0].naturalHeight>=128 ? images[0] : undefined
  const thumbs = all<HTMLImageElement>(s.thumbs), remove = all(s.remove).length
  const loading = all('mat-progress-spinner,[role=progressbar]').some(e=>e.offsetWidth>0)
  const ready = !loading && remove===thumbs.length && (handle.imageUpload as Upload | undefined)?.matches?.(thumbs)
  const selected = !!document.querySelector('button[aria-label*="取消选择"][aria-label*="图片"],button[aria-label*="Deselect" i][aria-label*="image" i]') ||
    (location.pathname === '/image' && all('input-area-v2 button.mat-mdc-menu-trigger').some(e => /^(格式|Format|图片|Image|GIF)$/i.test(text(e))))
  const hasGifChip = all(s.ratio).some(e => /^GIF$/i.test(text(e)) || /^格式[，,]?\s*GIF$/i.test(label(e)) || /Format[,\s]+GIF/i.test(label(e)))
  const ratioValue = (e: HTMLElement) => {
    const value = label(e) || text(e)
    const match = /^(?:(?:宽高比|寬高比|Aspect ratio)[，,:：\s]*)?(自动|Auto|\d+:\d+)$/i.exec(value)
    if (match) return /^(自动|Auto)$/i.test(match[1]) ? 'auto' : match[1]
    if (/^(宽高比|寬高比|Aspect ratio)$/i.test(value)) return /^\d+:\d+$/.test(text(e)) ? text(e) : 'auto'
    return undefined
  }
  return {
    path:location.pathname, queries, responses:responses.length, segments, options, model:text(pickers[0]),
    empty:draft==='', draft:!!draft, filled:draft===prompt && boxes[0]?.contains(document.activeElement),
    attached:!!(thumbs.length || remove || all<HTMLInputElement>(s.files).some(e=>e.files?.length)), ready:!!ready,
    selected, tools:find(s.tools,()=>true), tool:find(s.tool,e=>/^(制作图片|建立圖像|Create images?)$/i.test(text(e))),
    ratio:find(s.ratio,e=>ratioValue(e)!==undefined),
    matched:all(s.ratio).some(e=>ratioValue(e)===ratio),
    ratioItem:find(s.menu,e=>ratioValue(e)===ratio),
    formatTrigger:find(s.ratio,e=>/^(格式|Format|图片|圖像|Image|GIF)$/i.test(text(e)) || /^(格式|Format)/i.test(label(e)),'format'),
    formatMatched:format==='gif'?hasGifChip:!hasGifChip,
    formatItem:find(s.menu,e=>format==='gif'?/^GIF$/i.test(text(e)):/^(图片|圖像|Image)$/i.test(text(e)),'format-item'),
    busy:!!document.querySelector('button[aria-label*="停止"],button[aria-label^="Stop " i]'),
    completed:labels.some(l=>/^(已完成|任务已完成|任務已完成|Completed|Task completed|Done)$/i.test(l)),
    failed:!!root?.querySelector('error-card,[data-test-id="error-card"]') || labels.some(l=>/^(已取消|已停止|失败|失敗|任务失败|Failed|Task failed|Cancelled|Canceled|Stopped)$/i.test(l)),
    textOnly:!!root && !root.querySelector('generated-image') && !!text(root.querySelector<HTMLElement>('.markdown') ?? undefined),
    count:images.length>1?images.length:Number(!!image), width:image?.naturalWidth, height:image?.naturalHeight,
    direct:find(s.download,e=>imageControl(e) && /^(下载(?:完整尺寸的?|原始尺寸的?|高清)?(?:图片|图像|原图)|Download (?:full[- ]size )?image)$/i.test(label(e))),
    more:find(s.more,imageControl), download:find(s.menu,e=>/^(下载|Download)$/i.test(text(e))),
  }
}

type State = ReturnType<typeof imageState>
const modelId = /^[0-9a-f]{16}$/i

export async function makeImage(page:Page, key:string, input:ImageCall):Promise<Downloaded> {
  const { mode, model, ratio, images, signal } = input
  const format = input.format ?? 'image'
  const task = mode==='task', name = task?'Neon':'Hydrogen'
  // Keep submitted bytes verifiable in the rich editor. Spark has no ratio/format menu.
  const text = input.prompt.trim().replace(/\r?\n/g,' ')
  const goal = images.length ? 'Edit the attached images in order and return one image' : 'Generate and return one image'
  const formatHint = format==='gif' ? ' as an animated GIF' : ''
  const prompt = task && text ? `${goal}${formatHint}${ratio==='auto'?'':` at aspect ratio ${ratio}`}. ${text}` : text
  if (!prompt || !['chat','task'].includes(mode) || !['image','gif'].includes(format) || !modelId.test(model.id) ||
      model.name.replace(/^(?:Gemini\s+)?\d+(?:\.\d+)?\s+/i,'')!==name ||
      !['auto','1:1','16:9','9:16','4:3','3:4'].includes(ratio)) throw new BridgeError('UNSUPPORTED')
  if (images.length>4 || (images.length && !task) || images.some(i=>!i.data.length || !/^image\/(png|jpeg|webp)$/.test(i.mediaType))) throw new BridgeError('UPLOAD')
  const target = page.getActivePage()
  function active() {
    signal.throwIfAborted()
    if (!target || page.getActivePage()!==target) throw new BridgeError('STALE')
  }
  async function verify() {
    active()
    const v = checkedMedia(await page.evaluate(command,key,{op:'verify'}))
    active()
    if (v.ok!==true) throw new BridgeError('STALE')
  }
  async function read(expected=''):Promise<State> {
    await verify()
    const state = checkedMedia(await page.evaluate(imageState,key,css,ratio,expected,format))
    active()
    return state
  }
  async function click(selector:string, nth?:number, pin='selected') {
    if (nth!==undefined && nth<0) throw new BridgeError('UNAVAILABLE')
    await verify()
    const pinned = pin && [css.menu,css.tool,css.ratio].includes(selector)
    // During the menu's opening animation Chrome can report a hit on an
    // adjacent entry, or the click may only dismiss the overlay.
    if (selector===css.tool || selector===css.menu) {
      await wait(550,undefined,{signal})
      await verify()
    }
    const result = pinned ? await page.click(`${selector}[data-alps-image-action="${pin}"]`) :
      await page.click(selector,nth===undefined?undefined:{nth})
    if (!stableMatch(result.match_level)) throw new BridgeError('PROTOCOL')
  }
  async function until(ready:(v:State)=>boolean, ms=12000, delay=150) {
    const end = Date.now()+ms
    do {
      const v = await read()
      if (ready(v)) return v
      await wait(delay,undefined,{signal})
    } while (Date.now()<end)
    throw new BridgeError('TIMEOUT')
  }
  function fresh(v:State, uploaded=false) {
    if (v.draft || (!uploaded && v.attached)) throw new BridgeError('DRAFT')
    if (!v.empty || v.queries || v.responses || v.busy || !(v.path==='/app' || (!task && v.path==='/image'))) throw new BridgeError('STALE')
  }
  const modeOK = (v:State) => (!task && v.path==='/image' && v.selected && !v.segments.length) ||
    (v.segments.filter(s=>s.pressed).length===1 && v.segments.some(s=>s.mode===mode && s.pressed))
  const configured = (v:State) => task ? modeOK(v) && v.model===name && !v.selected :
    v.selected && v.matched && v.formatMatched !== false && (!v.model || v.model===name) && (!v.segments.length || modeOK(v))
  const modelSelector = (id:string) => `${css.option}[data-mode-id="${id}"]`
  let previous:string | undefined
  async function prepare() {
    let v = await until(v=>v.draft || v.empty && !!v.model && (v.segments.length>0 || modeOK(v)))
    fresh(v)
    if (!modeOK(v)) {
      const choices = v.segments.filter(x=>!x.pressed)
      if (choices.length!==1 || choices[0].mode!==mode || choices[0].disabled) throw new BridgeError('UNSUPPORTED')
      await click(`${css.segment}[aria-pressed=false]`)
      v = await until(modeOK)
      fresh(v)
    }
    await click(css.picker)
    v = await until(v=>!!v.options.length)
    fresh(v)
    const current = v.options.filter(x=>x.checked)
    if (current.length!==1 || !modelId.test(current[0].id) || v.options.filter(x=>x.id===model.id && !x.disabled).length!==1) throw new BridgeError('STALE')
    if (current[0].id!==model.id) {
      previous = current[0].id
      await click(modelSelector(model.id))
      v = await until(v=>!v.options.length && v.model===name)
      fresh(v)
      await click(css.picker)
      v = await until(v=>!!v.options.length)
      fresh(v)
      if (v.options.filter(x=>x.checked).length!==1 || !v.options.some(x=>x.checked && !x.disabled && x.id===model.id)) throw new BridgeError('STALE')
    }
    await verify()
    await page.pressKey('Escape')
    v = await until(v=>!v.options.length && v.model===name)
    fresh(v)
    if (!modeOK(v)) throw new BridgeError('STALE')
    if (task) return
    if (!v.selected) {
      await click(css.tools,v.tools)
      v = await until(v=>v.tool!==-1)
      fresh(v)
      await click(css.tool,v.tool)
    }
    v = await until(v=>v.selected && v.ratio!==-1)
    fresh(v)
    if (!v.matched) {
      await click(css.ratio,v.ratio)
      v = await until(v=>v.ratioItem!==-1)
      fresh(v)
      await click(css.menu,v.ratioItem)
      v = await until(v=>v.selected && v.matched)
    }
    if (!v.formatMatched) {
      if (v.formatTrigger < 0) throw new BridgeError('UNSUPPORTED')
      await click(css.ratio,v.formatTrigger,'format')
      v = await until(v=>v.formatItem!==-1)
      fresh(v)
      await click(css.menu,v.formatItem,'format-item')
      await until(v=>v.selected && v.matched && v.formatMatched)
    }
  }
  async function upload() {
    input.progress?.('uploading')
    await uploadChunks(page, key, verify, css, images, 'image')
    await until(v=>{ fresh(v,true); return v.ready },45000,350)
  }
  async function submit() {
    input.progress?.('submitting')
    let v = await read()
    fresh(v,!!images.length)
    if (!configured(v) || images.length && !v.ready) throw new BridgeError('STALE')
    await verify()
    const fill = await page.fillText(css.editor,prompt)
    if (!fill.verified || !stableMatch(fill.match_level)) throw new BridgeError('PROTOCOL')
    v = await read(prompt)
    if (!configured(v) || !v.filled || v.busy || v.queries || v.responses ||
        !(v.path==='/app' || !task && v.path==='/image') || (images.length?!v.ready:v.attached)) throw new BridgeError('STALE')
    await verify()
    await page.pressKey('Enter') // Never retry a lost acknowledgement.
    input.progress?.('generating')
  }
  const complete = (v:State) => v.queries===1 && v.responses===1 && !v.busy && !v.failed && (!task || v.completed)
  async function result() {
    const receipt = Date.now()+25000
    let noImageSince = 0
    return until(v=>{
      if (v.failed) throw new BridgeError('NO_IMAGE')
      if (!v.queries && Date.now()>=receipt) throw new BridgeError('TIMEOUT')
      // Spark briefly duplicates cards during replacement. Never take the
      // first image of multiple responses or an image embedded in Markdown.
      if (complete(v)) {
        if (v.count===1 && (v.direct!==-1 || v.more!==-1)) return true
        if (v.textOnly || v.count>1) {
          noImageSince ||= Date.now()
          if (Date.now()-noImageSince>=3000) throw new BridgeError('NO_IMAGE')
          return false
        }
      }
      noImageSince=0
      return false
    },1200000,500)
  }
  async function download(v:State):Promise<Downloaded> {
    input.progress?.('downloading')
    const {width,height} = v
    const same = (x:State) => complete(x) && x.count===1 && x.width===width && x.height===height
    let selector = css.download, nth = v.direct
    if (nth===-1) {
      if (v.more<0 || v.download!==-1) throw new BridgeError('DOWNLOAD')
      await click(css.more,v.more)
      v = await until(x=>x.download!==-1)
      selector = css.menu
      nth = v.download
    }
    if (nth<0 || !same(v)) throw new BridgeError('DOWNLOAD')
    const startedAt = Date.now()
    const file = await downloadWithHeartbeat(page, verify, 'Gemini_Generated_Image', () => click(selector, nth), signal)
    if (file?.downloaded!==true || !file.filename || file.error || (file.state && file.state!=='complete') ||
        (file.danger && file.danger!=='safe') || !/^Gemini_Generated_Image[\w ()-]*\.(?:png|jpe?g|webp|gif)$/i.test(file.filename.split(/[\\/]/).at(-1)!)) {
      throw new BridgeError('DOWNLOAD')
    }
    return {path:file.filename,width,height,startedAt}
  }
  async function restore() {
    if (!previous || signal.aborted) return
    let v = await read()
    if (v.model!==name || v.busy || v.draft || v.queries>1 || v.responses>1) return
    if (!v.options.length) {
      await click(css.picker)
      v = await until(x=>!!x.options.length,1500)
    }
    if (v.options.filter(x=>x.checked).length===1 && v.options.some(x=>x.checked && x.id===model.id) &&
        v.options.some(x=>x.id===previous && !x.disabled)) await click(modelSelector(previous))
  }
  try {
    await prepare()
    if (images.length) await upload()
    await submit()
    return await download(await result())
  } finally { await restore().catch(()=>{}) }
}
