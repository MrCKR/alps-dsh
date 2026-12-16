import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createFace, isHtml } from './model.js'
import { apply, installed, launch, operate } from './host.js'

const path = 'C:\\work\\a & 中#%.HTML'
const signal = new AbortController().signal
const env = { 'ProgramFiles(x86)':'C:\\Apps',SystemRoot:'C:\\Windows' }
const catalog = () => installed(env,async file => /msedge\.exe|OpenWith\.exe/.test(file))
const body = {sessionId:'session',path,action:'list'}
function fixture() {
  const called = []
  const ctx = { sessionController:{ canOpenWorkspacePath:()=>true, resolveAgent:async()=>({agent:{session:{header:{cwd:'C:\\work'}}}}) },
    fs:{processPathFromHostPath:file=>file,resolve:async file=>file,processPath:file=>file} }
  const adapters = { installed:catalog,launch:(...args)=>called.push(args),realpath:async file=>file,lstat:async()=>({isFile:()=>true}) }
  const send = (override, lifetime=signal) => operate(ctx,{...body,...override},lifetime,adapters)
  const fetcher = async (_,req) => Response.json(await send(JSON.parse(req.body)))
  return {ctx,adapters,called,send,fetcher}
}

test('native file associations take priority and only their opaque id reaches DSH',async()=>{
  const {called,fetcher} = fixture()
  const session = {workspacePathApplications:async()=>({ok:true,value:[{id:'app-id',name:'Microsoft Edge'},{id:'other',name:'Editor'}]}),openWorkspacePath:async request=>{called.push(request);return {ok:true}}}
  const face = createFace(session,fetcher)
  const list = await face.list('session',path,signal)
  assert.deepEqual(list,[{key:'edge',application:'app-id'},{key:'choose'}]);assert.equal(called.length,0)
  await face.launch('session',path,list[0],signal)
  assert.deepEqual(called,[{path,application:'app-id'}])
})
test('Windows COM E_FAIL keeps Edge and system chooser, even on synchronous exception',async()=>{
  for(const query of [()=>{throw Error('E_FAIL')},async()=>{throw Error('E_FAIL')},async()=>({ok:false})]) {
    const {called,fetcher} = fixture()
    const face = createFace({workspacePathApplications:query},fetcher)
    const list = await face.list('session',path,signal)
    assert.deepEqual(list,[{key:'edge'},{key:'choose'}]);assert.equal(called.length,0)
    for (const item of list) await face.launch('session',path,item,signal)
    assert.deepEqual(called,[['C:\\Apps\\Microsoft\\Edge\\Application\\msedge.exe',path,false],['C:\\Windows\\System32\\OpenWith.exe',path,true]])
  }
})
test('non-HTML preview offers only the Windows app chooser',async()=>{
  const {fetcher,send} = fixture()
  const file = 'C:\\work\\notes.docx'
  assert.equal(isHtml('index.HtM'),true)
  assert.deepEqual(await createFace({},fetcher).list('session',file,signal),[{key:'choose'}])
  await assert.rejects(send({path:file,action:'edge'}))
})
test('paths, file type, workspace mapping, cancellation and fixed launch ids fail closed',async()=>{
  const {ctx,send,adapters,called} = fixture()
  for (const bad of ['C:\\work\\..\\a.html','D:\\work\\a.html','C:\\workaround\\a.html','C:\\work\\a:stream.html','C:\\work\\aux.html','\\\\server\\work\\a.html','https://example.com/file.html','-flag']) await assert.rejects(send({path:bad,action:'edge'}))
  for (const action of ['__proto__','cmd','C:\\a.exe','chrome']) await assert.rejects(send({action}))
  await assert.rejects(send({action:'edge'},AbortSignal.abort()))
  adapters.realpath = async file=>file===path?'C:\\elsewhere\\a.html':file
  await assert.rejects(send({action:'edge'}))
  adapters.realpath = async file=>file
  adapters.lstat = async()=>({isFile:()=>false})
  await assert.rejects(send({action:'edge'}))
  ctx.fs.processPathFromHostPath=()=>undefined
  await assert.rejects(send({action:'edge'}),/Mapping/)
  assert.equal(called.length,0)
})
test('browser launch has one escaped file URL, chooser gets a raw path, no shell or inherited secrets',async()=>{
  for (const chooser of [true,false]) {
    await launch('C:\\Apps\\test.exe',path,chooser,(exe,args,options)=>{
      assert.deepEqual(args,[chooser?path:'file:///C:/work/a%20&%20%E4%B8%AD%23%25.HTML'])
      assert.equal(options.shell,false);assert.equal(options.windowsHide,false);assert.equal(options.env.PATH,undefined)
      const child = new EventEmitter();child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child
    })
  }
})
test('document actions use their own list entry, dispose locale and leave native action intact',async()=>{
  const result=await build({entryPoints:[fileURLToPath(new URL('./client.jsx',import.meta.url))],external:['react'],bundle:true,format:'cjs',write:false})
  const module={exports:{}}
  new Function('module','require',result.outputFiles[0].text)(module,()=>({}))
  const cleanup=[], entries=new Set(['open-in-app'])
  const ctx={remote:{session:{}},effect:f=>cleanup.push(f()),locale:{register:()=>()=>{}},slots:{inject:(_,f)=>f(),register:({name,id})=>{
    assert.equal(name,'sidebar.right.tab.document.actions');entries.add(id);return ()=>entries.delete(id)
  }}}
  module.exports.apply(ctx)
  assert.equal(entries.size,2);cleanup.forEach(f=>f());assert.deepEqual([...entries],['open-in-app'])
})
test('local route rejects foreign origins, oversized requests and calls after disposal',{skip:process.platform!=='win32'},async()=>{
  let route,dispose,disposed=false
  const {ctx} = fixture()
  apply({...ctx,effect:f=>{dispose=f()},connection:{fetch:{register:r=>{route=r;return ()=>{disposed=true}}}}})
  const send=(origin,text)=>route.fetch(new Request('http://localhost/api',{method:'POST',headers:{origin,'content-type':'application/json'},body:text}))
  assert.equal((await send('https://example.com',JSON.stringify(body))).status,400)
  assert.equal((await send('http://localhost','x'.repeat(140000))).status,400)
  dispose();assert.equal(disposed,true);assert.equal((await send('http://localhost',JSON.stringify(body))).status,400)
})
