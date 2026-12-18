import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { makeImage } from './image.ts'
import { command } from './page.ts'

const neon = { id:'797f3d0293f288ad', name:'4 Neon' }
const hydrogen = { id:'0123456789abcdef', name:'4 Hydrogen' }
const ref = (color,size=4) => ({data:new Uint8Array(size).fill(color),mediaType:'image/png'})
const filename = 'C:\\Downloads\\Gemini_Generated_Image_test (1).jpeg'
const element = (innerText='', attrs={}) => ({innerText, getAttribute:name=>attrs[name], matches:()=>false, closest:()=>null})

// Run the serialized callbacks with no module bindings, browser or network. The
// mock bridge may replay any upload after Gemini has already cleared its input.
function fixture(mode='task') {
  const actions=[], progress=[], ctrl=new AbortController()
  const f={mode:'chat',model:neon,menu:'',target:'owned',thumbs:[],changes:0,submitted:0,done:true,
    direct:false,ratio:'宽高比',download:{downloaded:true,state:'complete',filename},actions,progress,ctrl}
  const input={mode,model:mode==='task'?neon:hydrogen,ratio:'16:9',images:[],prompt:'draw',signal:ctrl.signal,progress:s=>progress.push(s)}
  const location={origin:'https://gemini.google.com',pathname:'/app'}
  const window={}; window.top=window
  window[Symbol.for('test')]=()=>f.guard??{ok:true}
  const box={...element(),contains:e=>e===box}
  const slot={multiple:true,files:[],dispatchEvent(e){
    assert.equal(e.type,'change'); assert.equal(e.bubbles,true)
    f.changes++; f.uploaded=this.files; this.files=[]
    f.thumbs=f.uploaded.map(file=>({naturalWidth:512,naturalHeight:512,complete:true,color:file.color}))
    if(f.reverse) f.thumbs.reverse()
  }}
  class DataTransfer {
    files=[]
    items={add:file=>this.files.push(file)}
  }
  class OffscreenCanvas {
    getContext(){return this}
    drawImage(source){this.color=source.color}
    getImageData(){return {data:new Uint8ClampedArray([this.color])}}
  }
  const createImageBitmap=async file=>{
    file.color=(await file.bytes())[0]
    return {width:512,height:512,color:file.color,close(){}}
  }
  const root={
    querySelectorAll(selector){
      if(selector==='[aria-label]' && f.done && !f.history) return [element('',{'aria-label':'已完成'})]
      if(selector==='.steps-list .step-row .step-text' && f.history && f.done) return [element('已完成')]
      if(selector==='generated-image img' && !f.noImage) return f.generated??[{complete:true,naturalWidth:1536,naturalHeight:864}]
      return []
    },
    querySelector(selector){return selector.includes('error-card')&&f.failed?{}:null},
  }
  let s
  const marked = new Map()
  const choices = (selector,labels) => labels.map((x,i)=>({...element(x),setAttribute(a,b){
    assert.equal(a,'data-alps-image-action'); assert.equal(b,'selected'); marked.set(selector,i)
  }}))
  const document={visibilityState:'visible',querySelector(selector){return this.querySelectorAll(selector)[0]},
    querySelectorAll(selector){
      if (f.studio && f.selected) {
        if (selector === s.picker || selector === s.segment || selector.includes('取消选择')) return []
        if (selector === 'input-area-v2 button.mat-mdc-menu-trigger') return [element(f.ratio), element('格式')]
        if (selector === s.ratio) {
          const items = choices(selector, ['Other', ''])
          items[1].getAttribute = key => key === 'aria-label' ? (f.ratio === '宽高比' ? f.ratio : `宽高比，${f.ratio}`) : null
          return items
        }
      }
      const segments=['对话','任务'].map((x,i)=>element(x,{'aria-pressed':String(i===Number(f.mode==='task'))}))
      if(selector===s.segment+'[aria-pressed=true]') return [segments[Number(f.mode==='task')]]
      if(selector===s.segment) return segments
      if(selector===s.editor) return [box]
      if(selector===s.picker) return [element(f.model.name.slice(2))]
      if(selector===s.option && f.menu==='model') return [neon,hydrogen].map(m=>({
        ...element(m.name,{'aria-checked':String(m===(f.checked??f.model))}), dataset:{modeId:m.id}}))
      if(selector===s.tools) return [element()]
      if(selector===s.tool && f.menu==='tools') return choices(selector,['授权','制作图片'])
      if(selector===s.ratio && f.selected) return choices(selector,['Other',f.ratio])
      if(selector.includes('取消选择') && f.selected) return [element()]
      if(selector===s.menu && f.menu==='ratio') return choices(selector,['1:1','16:9'])
      if(selector===s.menu && f.menu==='more') return choices(selector,['授权','下载'])
      if(selector===s.files) return [slot]
      if(selector===s.thumbs) return f.thumbs
      if(selector===s.remove) return f.thumbs.map(()=>element())
      if(selector==='user-query' && f.submitted) return [element()]
      if(selector==='model-response' && f.submitted) return [root]
      if(selector===s.more && f.submitted) return [f.history ? {...element(),closest:sel=>['generated-image','.markdown'].includes(sel)?{}:null} : element()]
      if(selector===s.download && f.submitted && f.direct) return [element('',{'aria-label':'下载完整尺寸的图片'})]
      return []
    }}
  const context={window,location,document,File,Event,DataTransfer,OffscreenCanvas,createImageBitmap,atob}
  let verified=false
  function consume(){assert.equal(verified,true); verified=false}
  const page={
    getActivePage:()=>f.target,
    async evaluate(fn,...args){
      assert.equal(args[0],'test')
      const source=`(${fn})(...${JSON.stringify(args)})`
      assert.ok(source.length<1024*1024)
      if(fn===command){assert.deepEqual(args[1],{op:'verify'}); verified=true}
      else {consume(); s=args[1]}
      const run=()=>runInNewContext(source,context)
      if(fn.name==='transfer') await run()
      const result=await run()
      if(fn.name==='imageState') f.afterRead?.(result)
      return result
    },
    async click(selector,opts){
      consume(); actions.push(selector)
      const pin='[data-alps-image-action="selected"]'
      if(selector.endsWith(pin)) {
        selector=selector.slice(0,-pin.length)
        opts={nth:marked.get(selector)}
      } else assert.ok(![s.menu,s.ratio,s.tool].includes(selector))
      if(selector.startsWith(s.segment)) f.mode='task'
      else if(selector===s.picker) f.menu='model'
      else if(selector.startsWith(s.option)) {
        f.model=[hydrogen,neon].find(m=>selector.endsWith(`[data-mode-id="${m.id}"]`)); f.menu=''
        if(f.wrongId) f.checked=neon
      } else if(selector===s.tools) f.menu='tools'
      else if(selector===s.tool){assert.equal(opts.nth,1); f.selected=true; f.menu=''; location.pathname='/image'}
      else if(selector===s.ratio){assert.equal(opts.nth,1); f.menu='ratio'}
      else if(selector===s.more){assert.ok(f.done || mode==='chat'); f.menu='more'}
      else if(selector===s.menu && f.menu==='ratio'){assert.equal(opts.nth,1); f.ratio='16:9'; f.menu=''}
      else if(selector===s.download || selector===s.menu && f.menu==='more'){
        assert.equal(opts.nth,selector===s.download?0:1); assert.ok(f.armed); f.clicked=Date.now(); f.menu=''
        f.onDownload?.()
      } else assert.fail(selector)
      return {match_level:'exact'}
    },
    async fillText(selector,text){
      consume(); assert.equal(selector,s.editor); assert.equal(box.innerText,'')
      box.innerText=f.badFill?'changed':text; document.activeElement=box
      f.onFill?.(); return {verified:true,match_level:'stable'}
    },
    async pressKey(key){
      consume(); actions.push(key)
      if(key==='Escape') {f.menu=''; return}
      assert.equal(key,'Enter'); f.submitted++; box.innerText=''; f.thumbs=[]; location.pathname='/app/new'
      if(f.lost) throw Error('lost acknowledgement')
    },
    async waitForDownload(pattern,timeout){
      consume(); assert.equal(pattern,'Gemini_Generated_Image'); assert.ok(timeout>0); f.armed=true
      return f.download
    },
  }
  return Object.assign(f,{input,box,run:()=>makeImage(page,'test',input)})
}

test('Hydrogen verifies selected ID, sets image tool and ratio, downloads the original and restores Neon',async()=>{
  const f=fixture('chat'); f.done=false; f.direct=true
  const start=Date.now(), result=await f.run()
  assert.ok(start<=result.startedAt && result.startedAt<=f.clicked)
  assert.deepEqual(result,{path:filename,width:1536,height:864,startedAt:result.startedAt})
  assert.equal(f.model,neon); assert.equal(f.ratio,'16:9'); assert.equal(f.submitted,1)
  assert.deepEqual(f.progress,['submitting','generating','downloading'])
})

test('image composer can lose the picker and chip after Hydrogen was verified on /app', async () => {
  const f = fixture('chat'); f.studio = true; f.direct = true
  assert.equal((await f.run()).path, filename)
  assert.ok(f.actions.indexOf('button.input-area-switch') < f.actions.findIndex(x => x.startsWith('[role=menuitemcheckbox]')))
  assert.equal(f.submitted, 1)
})

test('Spark replays chunks and change safely, waits for task completion, then chooses More → Download',async()=>{
  const f=fixture(); f.input.images=[ref(23,500000),ref(95)]; f.done=false
  f.afterRead=v=>{if(v.count && !v.completed) f.done=true}
  const result=await f.run()
  assert.equal(result.path,filename); assert.equal(f.changes,1); assert.equal(f.submitted,1)
  assert.deepEqual(f.uploaded.map(x=>[x.name,x.size,x.color]),[['reference-1.png',500000,23],['reference-2.png',4,95]])
  assert.deepEqual(f.progress,['uploading','submitting','generating','downloading'])
})

test('Spark accepts completed steps and only the generated image menu inside markdown', async()=>{
  const f=fixture(); f.history=true
  assert.equal((await f.run()).path,filename)
  assert.equal(f.submitted,1)
})

test('wrong order of equal-size thumbnails never reaches submission',async()=>{
  const f=fixture(); f.input.images=[ref(1),ref(2)]; f.reverse=true
  let ready
  f.afterRead=v=>{if(v.attached){ready=v.ready; f.ctrl.abort()}}
  await assert.rejects(f.run(),{name:'AbortError'})
  assert.equal(ready,false); assert.equal(f.changes,1); assert.equal(f.submitted,0)
})

test('existing drafts, attachments, changed identity/model/tab and unsupported inputs stop before Enter',async()=>{
  for(const setup of [f=>f.box.innerText='mine',f=>f.thumbs=[{}],f=>f.guard={ok:false},f=>f.badFill=true,
    f=>f.onFill=()=>{f.guard={error:'AUTH'}},f=>f.onFill=()=>{f.target='another'},f=>f.input.model=hydrogen,
    f=>f.input.images=Array(5).fill(ref(1))]) {
    const f=fixture(); setup(f); await assert.rejects(f.run()); assert.equal(f.submitted,0); assert.equal(f.changes,0)
  }
  const f=fixture('chat'); f.wrongId=true
  await assert.rejects(f.run(),{code:'STALE'}); assert.equal(f.submitted,0)
})

test('no second Enter after ambiguous submission, no other image selected for failed task',async()=>{
  const f=fixture(); f.lost=true
  await assert.rejects(f.run(),/lost acknowledgement/); assert.equal(f.submitted,1); assert.ok(!f.armed)
  const g=fixture(); g.failed=true; g.noImage=true
  await assert.rejects(g.run(),{code:'NO_IMAGE'}); assert.ok(!g.armed)
})

test('placeholder, incomplete image or multiple generated images cannot arm a download',async()=>{
  const ok={complete:true,naturalWidth:512,naturalHeight:512}
  for (const generated of [[{...ok,naturalWidth:1}],[{...ok,complete:false}],[ok,ok]]) {
    const f=fixture(); f.generated=generated
    f.afterRead=v=>{if(v.responses){assert.notEqual(v.count,1); f.ctrl.abort()}}
    await assert.rejects(f.run(),{name:'AbortError'}); assert.ok(!f.armed)
  }
})

test('abort interrupts pending download and prevents further browser actions',async()=>{
  const f=fixture('chat'); f.download=new Promise(()=>{}); f.onDownload=()=>f.ctrl.abort()
  await assert.rejects(f.run(),{name:'AbortError'})
  assert.equal(f.submitted,1); assert.equal(f.model,hydrogen)
})

test('reject unrelated downloads and interrupted downloads',async()=>{
  for(const change of [{filename:'C:\\Downloads\\Unrelated_Gemini_Generated_Image.png'},
    {filename:'C:\\Downloads\\other.jpg'}, {state:'interrupted'}, {downloaded:false}, {danger:'uncommon'}]) {
    const f=fixture(); Object.assign(f.download,change)
    await assert.rejects(f.run(),{code:'DOWNLOAD'}); assert.equal(f.submitted,1)
  }
})

test('Hydrogen selects GIF format menu when format=gif and Spark falls back to DragEvent drop upload', async () => {
  const actions = [], ctrl = new AbortController()
  const gifFilename = 'C:\\Downloads\\Gemini_Generated_Image_anim.gif'
  const f = {
    mode: 'chat', model: neon, menu: '', target: 'owned', thumbs: [], submitted: 0, done: true,
    ratio: '宽高比', format: '格式', armed: false, download: { downloaded: true, state: 'complete', filename: gifFilename },
  }
  const box = { ...element(), contains: e => e === box }
  const input = { mode: 'chat', model: hydrogen, ratio: '16:9', format: 'gif', images: [], prompt: 'wave', signal: ctrl.signal }
  const location = { origin: 'https://gemini.google.com', pathname: '/app' }
  const window = {}; window.top = window; window[Symbol.for('test')] = () => ({ ok: true })
  const root = {
    querySelectorAll(selector) {
      if (selector === '[aria-label]') return [element('', { 'aria-label': '已完成' })]
      if (selector === 'generated-image img') return [{ complete: true, naturalWidth: 512, naturalHeight: 512 }]
      return []
    },
    querySelector: () => null,
  }
  let s
  const marked = new Map()
  const choices = (selector, labels) => labels.map((x, i) => ({
    ...element(x),
    setAttribute(a, b) { if (a === 'data-alps-image-action') marked.set(`${selector}:${b}`, i) },
  }))
  const document = {
    visibilityState: 'visible',
    querySelector(selector) { return this.querySelectorAll(selector)[0] },
    querySelectorAll(selector) {
      const segments = ['对话', '任务'].map((x, i) => element(x, { 'aria-pressed': String(i === Number(f.mode === 'task')) }))
      if (selector === s.segment + '[aria-pressed=true]') return [segments[Number(f.mode === 'task')]]
      if (selector === s.segment) return segments
      if (selector === s.editor) return [box]
      if (selector === s.picker) return [element(f.model.name.slice(2))]
      if (selector === s.option && f.menu === 'model') return [neon, hydrogen].map(m => ({
        ...element(m.name, { 'aria-checked': String(m === f.model) }), dataset: { modeId: m.id },
      }))
      if (selector === s.tools) return [element()]
      if (selector === s.tool && f.menu === 'tools') return choices(selector, ['授权', '制作图片'])
      if (selector === s.ratio && f.selected) return choices(selector, [f.ratio, f.format])
      if (selector.includes('取消选择') && f.selected) return [element()]
      if (selector === s.menu && f.menu === 'ratio') return choices(selector, ['1:1', '16:9'])
      if (selector === s.menu && f.menu === 'format') return choices(selector, ['图片', 'GIF'])
      if (selector === 'user-query' && f.submitted) return [element()]
      if (selector === 'model-response' && f.submitted) return [root]
      if (selector === s.download && f.submitted) return [element('', { 'aria-label': '下载完整尺寸的图片' })]
      return []
    },
  }
  const context = { window, location, document }
  let verified = false
  const consume = () => { assert.equal(verified, true); verified = false }
  const page = {
    getActivePage: () => f.target,
    async evaluate(fn, ...args) {
      if (fn === command) { verified = true; return { ok: true } }
      consume(); s = args[1]
      return runInNewContext(`(${fn})(...${JSON.stringify(args)})`, context)
    },
    async click(selector, opts) {
      consume(); actions.push(selector)
      const m = /\[data-alps-image-action="([^"]+)"\]$/.exec(selector)
      if (m) { selector = selector.slice(0, -m[0].length); opts = { nth: marked.get(`${selector}:${m[1]}`) } }
      if (selector === s.picker) f.menu = 'model'
      else if (selector.startsWith(s.option)) { f.model = hydrogen; f.menu = '' }
      else if (selector === s.tools) f.menu = 'tools'
      else if (selector === s.tool) { f.selected = true; f.menu = ''; location.pathname = '/image' }
      else if (selector === s.ratio) f.menu = opts.nth === 0 ? 'ratio' : 'format'
      else if (selector === s.menu && f.menu === 'ratio') { f.ratio = '16:9'; f.menu = '' }
      else if (selector === s.menu && f.menu === 'format') { f.format = 'GIF'; f.menu = '' }
      else if (selector === s.download) { assert.ok(f.armed); f.menu = '' }
      else assert.fail(selector)
      return { match_level: 'exact' }
    },
    async fillText(selector, text) {
      consume(); assert.equal(selector, s.editor); box.innerText = text; document.activeElement = box
      return { verified: true, match_level: 'stable' }
    },
    async pressKey(key) {
      consume(); if (key === 'Escape') { f.menu = ''; return }
      assert.equal(key, 'Enter'); f.submitted++; box.innerText = ''; location.pathname = '/app/new'
    },
    async waitForDownload(pattern) { consume(); assert.equal(pattern, 'Gemini_Generated_Image'); f.armed = true; return f.download },
  }
  const out = await makeImage(page, 'test', input)
  assert.equal(out.path, gifFilename)
  assert.equal(f.format, 'GIF')
  assert.equal(f.ratio, '16:9')

  // Verify DragEvent drop upload fallback when <input type="file"> is absent.
  const dropEvents = []
  let dropThumbs = []
  const dropArea = {
    dispatchEvent(evt) {
      dropEvents.push(evt.type)
      if (evt.type === 'drop') {
        assert.equal(evt.dataTransfer.files.length, 1)
        dropThumbs = [{ naturalWidth: 256, naturalHeight: 256, complete: true, color: 7 }]
      }
    },
  }
  const dropDoc = {
    visibilityState: 'visible',
    querySelector(sel) { return sel === 'input-area-v2' ? dropArea : this.querySelectorAll(sel)[0] },
    querySelectorAll(sel) {
      const segments = ['对话', '任务'].map((x, i) => element(x, { 'aria-pressed': String(i === 1) }))
      if (sel === s.segment + '[aria-pressed=true]') return [segments[1]]
      if (sel === s.segment) return segments
      if (sel === s.editor) return [box]
      if (sel === s.picker) return [element('Neon')]
      if (sel === s.files) return []
      if (sel === s.thumbs) return dropThumbs
      if (sel === s.remove) return dropThumbs.map(() => element())
      return []
    },
  }
  class DragEvent { constructor(type, init) { this.type = type; this.dataTransfer = init.dataTransfer } }
  class DataTransfer { files = []; items = { add: file => this.files.push(file) } }
  class OffscreenCanvas { getContext() { return this } drawImage() {} getImageData() { return { data: new Uint8ClampedArray([7]) } } }
  const dropCtx = {
    window: { top: null, [Symbol.for('test')]: () => ({ ok: true }) },
    location: { origin: 'https://gemini.google.com', pathname: '/app' },
    document: dropDoc, File, DragEvent, DataTransfer, OffscreenCanvas,
    createImageBitmap: async () => ({ width: 256, height: 256, close() {} }), atob,
  }
  dropCtx.window.top = dropCtx.window
  const { transfer } = await import('./media.ts')
  const part = { size: 4, type: 'image/png', name: 'reference-1.png' }
  const b64 = Buffer.from([7, 7, 7, 7]).toString('base64')
  const runTransfer = (...args) => runInNewContext(`(${transfer})(...${JSON.stringify(args)})`, dropCtx)
  assert.equal((await runTransfer('test', s, [part], { index: 0, offset: 0, base64: b64 }, 'image')).ok, true)
  assert.equal((await runTransfer('test', s, [part], undefined, 'image')).ok, true)
  assert.deepEqual(dropEvents, ['dragenter', 'dragover', 'drop'])
  assert.equal(dropThumbs.length, 1)
})
