import { setTimeout as wait } from 'node:timers/promises'
import type { ImageCall, Downloaded } from '../images/types.ts'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import { command } from './page.ts'

const css = {
  editor:'div[role=textbox][contenteditable=true]', picker:'button.input-area-switch',
  option:'[role=menuitemradio][data-mode-id]', segment:'button.gem-segmented-button-action',
  tools:'button[aria-label*="上传和工具"],button[aria-label*="Uploads and tools" i]',
  tool:'[role=menuitemcheckbox]', ratio:'button.mat-mdc-menu-trigger', menu:'.cdk-overlay-pane [role^=menuitem]',
  files:'input[type=file][accept="image/*,video/*"]', thumbs:'input-area-v2 img,attachment img,file-preview img',
  remove:'input-area-v2 button[aria-label="移除附件"],input-area-v2 button[aria-label="Remove attachment" i]',
  more:'model-response button[aria-label="更多选项"],model-response button[aria-label="More options" i]',
  download:'model-response button[aria-label*="下载"],model-response button[aria-label*="Download" i]',
}

type Chunk = { index:number, offset:number, base64:string }
type Part = { size:number, type:string, name:string }
type Upload = {
  parts:Uint8Array<ArrayBuffer>[][], sent?:boolean,
  matches?:(thumbs:HTMLImageElement[])=>boolean
}

// Serialized independently by OpenCLI. Keep the staging buffers on the installed
// dispatch function so release (or a new document) also releases the references.
async function transfer(key:string, selectors:typeof css, files:Part[], chunk?:Chunk) {
  const handle = (window as any)[Symbol.for(key)]
  const valid = () => location.origin==='https://gemini.google.com' && window.top===window &&
    typeof handle==='function' && handle({op:'verify'})?.ok===true && location.pathname==='/app' &&
    document.visibilityState==='visible' && !document.querySelector('user-query,model-response') &&
    document.querySelector<HTMLElement>('button.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim().match(/^(任务|任務|Tasks?|Spark)$/i) &&
    document.querySelector<HTMLElement>(selectors.picker)?.innerText.trim()==='Neon' &&
    document.querySelector<HTMLElement>(selectors.editor)?.innerText.trim()===''
  if (!valid()) return {error:'STALE'}
  const cache:Upload = handle.imageUpload ??= {parts:files.map(()=>[])}
  if (cache.sent) return {ok:true}
  if (chunk) {
    // OpenCLI 1.8.8 caps command bodies at 1 MiB. Replayed chunks replace
    // their original slot, even when a previous acknowledgement was lost.
    cache.parts[chunk.index][chunk.offset] = Uint8Array.from(atob(chunk.base64), c=>c.charCodeAt(0))
    return {ok:true}
  }
  try {
    const data = new DataTransfer()
    // The site does not expose the original filenames. Compare in DOM
    // order, including equal-size references when canvas pixels are readable.
    function sample(source:ImageBitmap|HTMLImageElement) {
      try {
        const ctx = new OffscreenCanvas(8,8).getContext('2d')!
        ctx.drawImage(source,0,0,8,8)
        return ctx.getImageData(0,0,8,8).data
      } catch { return undefined } // Cross-origin thumbnail.
    }
    const expected = []
    for (const [index, part] of files.entries()) {
      const file = new File(cache.parts[index], part.name, {type:part.type})
      if (file.size!==part.size) return {error:'UPLOAD'}
      const bitmap = await createImageBitmap(file)
      expected.push({aspect:bitmap.width/bitmap.height, pixels:sample(bitmap)})
      bitmap.close()
      data.items.add(file)
    }
    if (!valid()) return {error:'STALE'}
    if (cache.sent) return {ok:true}
    const slots = document.querySelectorAll<HTMLInputElement>(selectors.files)
    if (slots.length!==1 || !slots[0].multiple || slots[0].disabled || data.files.length!==files.length) return {error:'UPLOAD'}
    if (slots[0].files?.length || document.querySelector(selectors.thumbs+','+selectors.remove)) return {error:'DRAFT'}
    cache.matches = thumbs => thumbs.length===expected.length && thumbs.every((thumb,i)=>{
      if (!thumb.complete || !thumb.naturalHeight || !thumb.naturalWidth) return false
      const aspect = thumb.naturalWidth/thumb.naturalHeight
      if (Math.abs(aspect/expected[i].aspect-1)>0.03) return false
      const pixels = sample(thumb)
      if (!pixels || !expected[i].pixels) return true
      const distance = (other:Uint8ClampedArray) => pixels.reduce((sum,value,j)=>sum+Math.abs(value-other[j]),0)
      const own = distance(expected[i].pixels)
      return !expected.some(e=>e.pixels && distance(e.pixels)<own)
    })
    cache.parts = []
    cache.sent = true // Reserve before any synchronous change handler can clear the file input.
    slots[0].files = data.files
    slots[0].dispatchEvent(new Event('change',{bubbles:true}))
    return {ok:true}
  } catch { return {error:'UPLOAD'} }
}

// Return only control state, never response content, file data or image URLs.
function imageState(key:string, s:typeof css, ratio:string, prompt:string) {
  const handle = (window as any)[Symbol.for(key)]
  if (location.origin!=='https://gemini.google.com' || window.top!==window || typeof handle!=='function' ||
      handle({op:'verify'})?.ok!==true) return {error:'STALE'}
  if (document.visibilityState!=='visible' && !document.querySelector('user-query')) return {error:'UNAVAILABLE'}
  const all = <T extends HTMLElement = HTMLElement>(selector:string, parent:ParentNode=document) => Array.from(parent.querySelectorAll<T>(selector))
  const disabled = (e:HTMLElement) => e.matches(':disabled,[aria-disabled=true]')
  const text = (e?:HTMLElement) => e?.innerText?.trim() ?? ''
  const label = (e:HTMLElement) => e.getAttribute('aria-label')?.trim() ?? ''
  const find = (selector:string, matches:(e:HTMLElement)=>boolean) => {
    const list = all(selector), hits = list.filter(matches)
    if (!hits.length) return -1
    if (hits.length!==1 || disabled(hits[0])) return -2
    // Never click by a bare menu index. Gemini may replace an overlay
    // between this read and OpenCLI resolving the click target.
    if (selector===s.menu || selector===s.tool || selector===s.ratio) {
      hits[0].setAttribute('data-alps-image-action','selected')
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
  const selected = !!document.querySelector('button[aria-label*="取消选择"][aria-label*="图片"],button[aria-label*="Deselect" i][aria-label*="image" i]')
  return {
    path:location.pathname, queries, responses:responses.length, segments, options, model:text(pickers[0]),
    empty:draft==='', draft:!!draft, filled:draft===prompt && boxes[0]?.contains(document.activeElement),
    attached:!!(thumbs.length || remove || all<HTMLInputElement>(s.files).some(e=>e.files?.length)), ready:!!ready,
    selected, tools:find(s.tools,()=>true), tool:find(s.tool,e=>/^(制作图片|建立圖像|Create images?)$/i.test(text(e))),
    ratio:find(s.ratio,e=>/^(宽高比|寬高比|Aspect ratio|自动|Auto|\d+:\d+)$/i.test(text(e))),
    matched:all(s.ratio).some(e=>ratio==='auto'?/^(宽高比|寬高比|Aspect ratio|自动|Auto)$/i.test(text(e)):text(e)===ratio),
    ratioItem:find(s.menu,e=>ratio==='auto'?/^(自动|Auto)$/i.test(text(e)):text(e)===ratio),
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
const stable = (level:string) => level==='exact' || level==='stable'
function checked(value:any) {
  if (!value || value.error) {
    const code = value?.error
    throw new BridgeError(['STALE','AUTH','TIMEOUT','ABORTED','DRAFT','UPLOAD','RATE_LIMIT','UNAVAILABLE'].includes(code)?code:'PROTOCOL')
  }
  return value
}

export async function makeImage(page:Page, key:string, input:ImageCall):Promise<Downloaded> {
  const { mode, model, ratio, images, signal } = input
  const task = mode==='task', name = task?'Neon':'Hydrogen'
  const prompt = input.prompt.trim().replace(/\r\n/g,'\n')
  if (!prompt || !['chat','task'].includes(mode) || !modelId.test(model.id) ||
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
    const v = checked(await page.evaluate(command,key,{op:'verify'}))
    active()
    if (v.ok!==true) throw new BridgeError('STALE')
  }
  async function read(expected=''):Promise<State> {
    await verify()
    const state = checked(await page.evaluate(imageState,key,css,ratio,expected))
    active()
    return state
  }
  async function click(selector:string, nth?:number) {
    if (nth!==undefined && nth<0) throw new BridgeError('UNAVAILABLE')
    await verify()
    const pinned = [css.menu,css.tool,css.ratio].includes(selector)
    // During the menu's opening animation Chrome can report a hit on an
    // adjacent entry, or the click may only dismiss the overlay.
    if (selector===css.tool || selector===css.menu) {
      await wait(550,undefined,{signal})
      await verify()
    }
    const result = pinned ? await page.click(`${selector}[data-alps-image-action="selected"]`) :
      await page.click(selector,nth===undefined?undefined:{nth})
    if (!stable(result.match_level)) throw new BridgeError('PROTOCOL')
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
    v.selected && v.matched && (!v.model || v.model===name) && (!v.segments.length || modeOK(v))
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
      await until(v=>v.selected && v.matched)
    }
  }
  async function upload() {
    input.progress?.('uploading')
    const parts = images.map(({data,mediaType},i)=>({size:data.length,type:mediaType,name:`reference-${i+1}.${mediaType.slice(6)}`}))
    async function send(chunk?:Chunk) {
      await verify()
      if (checked(await page.evaluate(transfer,key,css,parts,chunk)).ok!==true) throw new BridgeError('UPLOAD')
    }
    const step = 384*1024
    for (const [index,{data}] of images.entries()) {
      for (let i=0; i<data.length; i+=step) await send({index,offset:i/step,base64:Buffer.from(data.subarray(i,i+step)).toString('base64')})
    }
    await send()
    await until(v=>{ fresh(v,true); return v.ready },45000,350)
  }
  async function submit() {
    input.progress?.('submitting')
    let v = await read()
    fresh(v,!!images.length)
    if (!configured(v) || images.length && !v.ready) throw new BridgeError('STALE')
    await verify()
    const fill = await page.fillText(css.editor,prompt)
    if (!fill.verified || !stable(fill.match_level)) throw new BridgeError('PROTOCOL')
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
    },600000,500)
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
    await verify()
    // Arm the exact filename filter first. Always observe rejection, even
    // when the subsequent click loses its acknowledgement or is cancelled.
    const startedAt = Date.now()
    const pending = page.waitForDownload('Gemini_Generated_Image',60000).catch(()=>undefined)
    await click(selector,nth)
    // The installed account guard expires after 45 s without a heartbeat.
    const stop = new AbortController()
    const heartbeat = async ():Promise<never> => {
      const timer = AbortSignal.any([signal,stop.signal])
      for (;;) {
        await wait(20000,undefined,{signal:timer})
        await verify()
      }
    }
    const file = await Promise.race([pending,heartbeat()]).finally(()=>stop.abort())
    await verify()
    if (file?.downloaded!==true || !file.filename || file.error || (file.state && file.state!=='complete') ||
        (file.danger && file.danger!=='safe') || !/^Gemini_Generated_Image[\w ()-]*\.(?:png|jpe?g|webp)$/i.test(file.filename.split(/[\\/]/).at(-1)!)) {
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
