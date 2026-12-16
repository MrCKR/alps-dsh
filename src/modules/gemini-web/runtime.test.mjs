import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { accountStore } from './accounts.ts'
import { createRuntime } from './runtime.ts'
import { manage, path } from './management.ts'

const model = {id:'id1',name:'One',num:1,capacity:2}
const sample = {identity:'e'.repeat(64),hint:'ignored',models:[model]}
function fixture(t, {store, ...overrides}={}) {
  const events=[]
  const bridge={
    async profiles(){return ['chrome1','chrome2']},
    async inspect(profile){events.push(['inspect',profile]); return sample},
    async *generate(input){events.push(['generate',input]); yield {delta:'61'}},
    async close(profile){events.push(['close',profile])}, ...overrides,
  }
  const runtime=createRuntime({bridge,headers:()=>({'user-agent':'test'}),
    store:store??{read:()=>[],save:()=>{}}, changed:()=>events.push(['changed'])})
  t.after(()=>runtime.dispose())
  const action=(name,body={},profile='chrome1')=>runtime.handle({action:name,profile,...body},new AbortController().signal)
  const bind=(profile='chrome1')=>action('bind',{alias:'Test '+profile},profile)
  return {runtime,bridge,events,action,bind,...runtime.backend}
}
const run=(api,route,signal)=>Array.fromAsync(api.generate(route,{text:'hello',headers:{},signal}))

test('settings use a local owner route with bounded JSON and no arbitrary operations',async t=>{
  const {runtime}=fixture(t)
  function post(body,headers={},method='POST'){
    const origin='http://127.0.0.1:6345'
    return manage(new Request(origin+path,{method,body,headers:{origin,'content-type':'application/json',...headers}}),runtime)
  }
  const status=JSON.stringify({action:'status'})
  assert.equal((await post(status)).status,200)
  assert.equal((await post(status,{origin:'https://bad.test'})).status,403)
  assert.equal((await post(status,{'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await post(status,{'content-type':'text/plain'})).status,415)
  assert.equal((await post('x'.repeat(4097))).status,413)
  assert.equal((await post(undefined,{},'GET')).status,405)
  for(const bad of [null,{action:'status',url:'x'},{action:'test',profile:'a',modelId:'x',text:'leak'},
    {action:'bind',profile:'../../test',alias:'hi'},{action:'update',profile:'a',timeout:1},{action:'update',profile:'a',tools:'true'}]){
    assert.equal((await post(JSON.stringify(bad))).status,400)
  }
})

test('account settings survive restart without prompts, credentials, models or mutable routes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alps-gemini-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=accountStore(root)
  const api=fixture(t,{store})
  const status=await api.bind()
  assert.equal(JSON.stringify(status).includes(sample.identity),false)
  const [old]=api.routes()
  assert.equal(old.tools,false)
  assert.equal(api.events.filter(e=>e[0]==='generate').length,0)
  const check=await api.action('test',{modelId:'id1'})
  assert.equal(check.accounts[0].models[0].test,'PASS')
  await api.action('update',{tools:true,effort:'high',alias:'New'})
  await assert.rejects(run(api,old),{code:'STALE'})
  await api.action('update',{modelId:'id1',modelEnabled:false})
  assert.deepEqual(api.routes(),[])
  const reloaded=fixture(t,{store})
  await reloaded.runtime.sync()
  assert.deepEqual(reloaded.routes(),[])
  await reloaded.action('update',{modelId:'id1',modelEnabled:true})
  assert.equal(reloaded.routes()[0].id,old.id)
  assert.equal(reloaded.routes()[0].tools,true)
  await reloaded.action('remove')
  await reloaded.bind()
  assert.notEqual(reloaded.routes()[0].id,old.id)
  const file=join(root,'alps-dsh','gemini-web.json')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file,'utf8')).accounts[0]).sort(),
    ['alias','binding','disabled','effort','enabled','identity','mode','profile','timeout','tools'])
  writeFileSync(file,'broken')
  const broken=fixture(t,{store})
  await assert.rejects(broken.bind(),{code:'STORAGE'})
  assert.equal(readFileSync(file,'utf8'),'broken')
})

test('version 1 without mode reads as stream, saves the selection and rejects corrupt modes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'alps-gemini-mode-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=accountStore(root)
  const first=fixture(t,{store})
  assert.equal((await first.bind()).accounts[0].mode,'stream')
  const file=join(root,'alps-dsh','gemini-web.json')
  const data=JSON.parse(readFileSync(file,'utf8'))
  delete data.accounts[0].mode
  writeFileSync(file,JSON.stringify(data))
  const api=fixture(t,{store})
  await api.runtime.sync()
  assert.equal(api.routes()[0].mode,'stream')
  for (const mode of ['spark','',false,null,1,{}]) {
    await assert.rejects(api.action('update',{mode}),{code:'INVALID'})
  }
  assert.equal(readFileSync(file,'utf8'),JSON.stringify(data))
  await api.action('update',{mode:'task'})
  const next=fixture(t,{store})
  assert.equal((await next.action('refresh')).accounts[0].mode,'task')
  assert.equal(next.routes()[0].mode,'task')
  data.accounts[0].mode=null
  writeFileSync(file,JSON.stringify(data))
  assert.throws(()=>store.read(),{code:'STORAGE'})
})

test('mode switches expire routes and tests, refresh only inspects and test uses the saved channel',async t=>{
  const api=fixture(t)
  await api.bind()
  await api.bind('chrome2')
  await api.action('update',{tools:true,effort:'high'})
  const generations=()=>api.events.filter(e=>e[0]==='generate').map(e=>e[1])
  for (const [mode,name] of [['chat','One · Web Chat'],['task','One · Spark'],['stream','One']]) {
    const [old]=api.routes()
    const changed=await api.action('update',{mode})
    const [current,other]=changed.accounts
    assert.equal(other.mode,'stream')
    assert.equal(current.mode,mode)
    assert.equal(current.models[0].test,undefined)
    assert.equal(current.models[0].name,name)
    const [route]=api.routes()
    assert.equal(route.name,`Test chrome1 · ${name}`)
    assert.equal(route.id,old.id)
    assert.equal(route.tools,true)
    assert.equal(route.mode,mode)
    const count=generations().length
    await assert.rejects(run(api,old),{code:'STALE'})
    await api.action('refresh')
    assert.equal(generations().length,count)
    await assert.rejects(api.action('test',{modelId:model.id,mode:old.mode}),{code:'MODE_CHANGED'})
    assert.equal(generations().length,count)
    const checked=await api.action('test',{modelId:model.id,mode})
    assert.equal(checked.accounts[0].models[0].test,'PASS')
    assert.equal(generations().at(-1).mode,mode)
    assert.equal(generations().at(-1).effort,mode==='stream'?'high':undefined)
    const meta=['a','b','c']
    await Array.fromAsync(api.generate(route,{text:'full',headers:{},effort:'medium',meta}))
    const call=generations().at(-1)
    assert.equal(call.mode,mode)
    assert.equal(call.model.name,model.name)
    if (mode==='stream') {
      assert.deepEqual(call.meta,meta)
      assert.equal(call.effort,'medium')
    } else {
      assert.ok(!Object.hasOwn(call,'meta'))
      assert.ok(!Object.hasOwn(call,'effort'))
    }
  }
})

test('changed identity or lost connection withdraws models and never changes the binding',async t=>{
  const api=fixture(t)
  await api.bind()
  const route=api.routes()[0]
  api.bridge.inspect=async()=>({...sample,identity:'b'.repeat(64)})
  const data=await api.action('refresh')
  assert.equal(data.accounts[0].error,'STALE')
  assert.deepEqual(api.routes(),[])
  await assert.rejects(run(api,route),{code:'STALE'})
  api.bridge.inspect=async()=>sample
  await api.runtime.sync()
  api.bridge.generate=async function*(){throw Object.assign(new Error('private context'),{code:'OFFLINE'})}
  await assert.rejects(run(api,api.routes()[0]),{message:'OFFLINE'})
  assert.deepEqual(api.routes(),[])
})

test('simultaneous profiles stay independent, aborted queued work cannot overtake another request',async t=>{
  const gate=Promise.withResolvers(), entered=Promise.withResolvers(), order=[]
  const api=fixture(t,{async *generate(input){
    order.push(input.profile)
    if(order.length===1){entered.resolve();await gate.promise}
    input.signal.throwIfAborted()
    yield {delta:'ok'}
  }})
  await api.bind();await api.bind('chrome2')
  const [a,b]=api.routes()
  const first=run(api,a)
  await entered.promise
  const controller=new AbortController()
  const next=run(api,a,controller.signal)
  const last=run(api,a)
  controller.abort()
  await assert.rejects(next,{code:'ABORTED'})
  await run(api,b)
  assert.deepEqual(order,['chrome1','chrome2'])
  gate.resolve()
  await Promise.all([first,last])
  assert.deepEqual(order,['chrome1','chrome2','chrome1'])
})

test('disabled or disposed accounts stop streaming, interrupted refresh cannot republish',async t=>{
  const api=fixture(t)
  await api.bind()
  const [r]=api.routes()
  const gate=Promise.withResolvers()
  api.bridge.generate=async function*({signal}){
    gate.resolve()
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    yield {delta:'stale'}
  }
  const active=run(api,r)
  await gate.promise
  await api.action('update',{enabled:false})
  await assert.rejects(active,{code:'ABORTED'})
  assert.deepEqual(api.routes(),[])
  await api.action('update',{enabled:true})
  const pending=Promise.withResolvers()
  const start=Promise.withResolvers()
  api.bridge.inspect=async()=>{start.resolve();return pending.promise}
  const syncing=api.runtime.sync()
  await start.promise
  await api.runtime.dispose()
  pending.resolve(sample)
  await syncing
  assert.deepEqual(api.routes(),[])
})
