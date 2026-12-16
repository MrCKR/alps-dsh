import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../runtime.ts'
import { accountStore } from '../accounts.ts'
import { imageStore, imageKeys } from './service.ts'
import { readOriginal } from './files.ts'

const modelNames=['4 Neon','4 Hydrogen']
const settings={enabled:true,profile:'a',generation:'auto',editing:'auto',port:17868,timeout:600}
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'gw-test-image-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  let record, server, occupied=false, closes=0
  const calls=[]
  const credentials={async modifyRecord(key,fn){
    assert.equal(key,'alps-dsh/gemini-web-images')
    record=(await fn(record))??record
    return record
  }}
  const bridge={
    profiles:async()=>['a','b'],
    inspect:async(profile)=>({identity:profile.repeat(64),models:modelNames.map((name,id)=>({name,id:String(id)}))}),
    async image(call){calls.push(call);call.progress('generating');return {path:'fixture'}},
    async *generate(){yield {delta:'ok'}}, async close(){},
  }
  const images={store:imageStore(dir),key:imageKeys(()=>credentials),async listen(opts){
    if(occupied)throw Error('EADDRINUSE')
    server=opts
    return {port:opts.port,async close(){closes++}}
  }}
  const runtime=createRuntime({bridge,store:accountStore(dir),headers:()=>({}),changed(){},images,
    imageIO:{async check(){},async read(){return Buffer.from('img')}}})
  t.after(()=>runtime.dispose())
  const act=(action,opts={})=>runtime.handle({action,...opts},new AbortController().signal)
  const configure=(opts={})=>act('image-settings',{...settings,...opts})
  const bind=profile=>act('bind',{profile,alias:profile})
  const draw=(overrides={})=>server.run({images:[],ratio:'auto',prompt:'fixture',signal:new AbortController().signal,model:'gemini-web-image',...overrides})
  return {dir,runtime,bridge,act,bind,draw,calls,configure,get server(){return server},get closes(){return closes},occupy:v=>occupied=v}
}

test('opt-in image listener excludes all secrets from status and configuration, rotating keys invalidates prior leases',async t=>{
  const f=fixture(t)
  assert.equal((await f.act('status')).image.enabled,false)
  await assert.rejects(f.configure(),{code:'UNAVAILABLE'})
  await f.bind('a');await f.bind('b')
  await assert.rejects(f.configure({port:80}),{code:'INVALID'})
  await assert.rejects(f.configure({host:'0.0.0.0'}),{code:'INVALID'})
  assert.equal(f.server,undefined)
  const view=(await f.configure()).image
  assert.ok(view.running&&view.generationReady&&view.editingReady)
  const initial=f.server
  const {image:{key}}=await f.act('image-key')
  assert.match(key,/^[\w-]{43}$/)
  assert.equal(key,initial.key)
  assert.ok(!JSON.stringify(await f.act('status')).includes(key))
  assert.ok(!readFileSync(join(f.dir,'alps-dsh/gemini-web-images.json'),'utf8').includes(key))
  await f.act('image-rotate')
  assert.notEqual(f.server.key,key)
  await assert.rejects(initial.run({}),{code:'UNAVAILABLE'})
  const previous=f.server.key
  await f.configure({profile:'b'})
  assert.notEqual(previous,f.server.key)
  await f.configure({enabled:false})
  await assert.rejects(f.act('image-key'),{code:'UNAVAILABLE'})
  assert.equal(f.closes,3)
})

test('image generation uses the chosen account and model, edits use Spark, no fallback or duplicate submissions',async t=>{
  const f=fixture(t)
  await f.bind('a');await f.configure()
  await f.draw({idempotencyKey:'abc'})
  await assert.rejects(f.draw({idempotencyKey:'abc'}),{code:'BUSY'})
  const images=[{data:Buffer.of(1)},{data:Buffer.of(2)}]
  await f.draw({images})
  await assert.rejects(f.draw({images,model:'gemini-web-hydrogen'}),{code:'UNSUPPORTED'})
  await f.configure({generation:'task'})
  await f.draw()
  assert.deepEqual(f.calls.map(c=>[c.model.name,c.mode,c.profile]),[['4 Hydrogen','chat','a'],['4 Neon','task','a'],['4 Neon','task','a']])
  assert.deepEqual(f.calls[1].images,images)
  const v=await f.act('update',{profile:'a',modelId:'0',modelEnabled:false})
  assert.equal(v.image.editingReady,false)
  assert.equal(v.image.generationReady,false)
  await assert.rejects(f.draw(),{code:'UNAVAILABLE'})
  assert.equal(f.calls.length,3)
})

test('rebind, offline accounts and occupied ports cannot silently reroute requests',async t=>{
  const f=fixture(t);await f.bind('a');f.occupy(true)
  const failed=await f.configure()
  assert.equal(failed.image.error,'PORT');assert.equal(failed.image.running,false)
  f.occupy(false);await f.configure()
  const old=f.server.key
  await f.act('update',{profile:'a',enabled:false})
  assert.equal((await f.act('status')).image.running,false)
  await f.act('update',{profile:'a',enabled:true})
  assert.equal(f.server.key,old)
  await f.act('remove',{profile:'a'});await f.bind('a')
  assert.equal((await f.act('status')).image.running,false)
  assert.equal((await f.configure()).image.running,true)
  assert.notEqual(f.server.key,old)
})

test('text and images share one queue, waiting images cancel on account removal',async t=>{
  const f=fixture(t);await f.bind('a');await f.configure()
  const text=f.runtime.backend.generate(f.runtime.backend.routes()[0],{text:'x',headers:{}})
  await text.next()
  const draw=f.draw()
  const rejection=assert.rejects(draw,{code:'ABORTED'})
  assert.equal((await f.act('status')).image.queue,1)
  assert.equal(f.calls.length,0)
  await f.act('remove',{profile:'a'})
  await rejection;await text.return()
  assert.equal(f.calls.length,0)
})

test('download guard checks directory, filename, freshness, pixels and decodability',async t=>{
  const root=mkdtempSync(join(tmpdir(),'gw-download-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const result={path:join(root,'Gemini_Generated_Image_test (1).jpeg'),width:512,height:512,startedAt:Date.now()}
  const decode=async()=>({width:512,height:512})
  writeFileSync(result.path,'synthetic')
  assert.equal((await readOriginal(result,root,decode)).toString(),'synthetic')
  await assert.rejects(readOriginal(result,tmpdir(),decode),{code:'DOWNLOAD'})
  await assert.rejects(readOriginal({...result,width:1024},root,decode),{code:'DOWNLOAD'})
  await assert.rejects(readOriginal(result,root,async()=>{throw Error('decode')}),{code:'DOWNLOAD'})
  const other=join(root,'other.jpeg');writeFileSync(other,'synthetic')
  await assert.rejects(readOriginal({...result,path:other},root,decode),{code:'DOWNLOAD'})
  utimesSync(result.path,new Date(0),new Date(0))
  await assert.rejects(readOriginal(result,root,decode),{code:'DOWNLOAD'})
})
