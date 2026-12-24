import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../runtime.ts'
import { accountStore } from '../accounts.ts'
import { imageStore, imageKeys } from './service.ts'
import { readOriginal, readOriginalMusic, readOriginalVideo, loadReferenceFiles } from './files.ts'
import { mediaToolDefinitions } from './tools.ts'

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
    async image(call){calls.push(call);call.progress?.('generating');return {path:'fixture'}},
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

test('native tool and bridge refresh a missing model before submitting on the same account and route',async t=>{
  const f=fixture(t)
  const inspect=f.bridge.inspect
  f.bridge.inspect=async profile=>({...await inspect(profile),models:[]})
  await f.bind('a');await f.bind('b');await f.configure()
  const refreshed=[]
  f.bridge.inspect=async profile=>{
    refreshed.push(profile)
    const result=await inspect(profile)
    return {...result,models:refreshed.length===1?result.models.filter(m=>m.name==='4 Hydrogen'):result.models}
  }
  const tool=mediaToolDefinitions(f.runtime).find(tool=>tool.name==='gemini_image_generate')
  await tool.execute({prompt:'fixture',mode:'chat'}, {})
  await f.draw({model:'gemini-web-spark'})
  await tool.execute({prompt:'fixture',mode:'chat'}, {})
  assert.deepEqual(refreshed,['a','a'])
  assert.deepEqual(f.calls.map(c=>[c.profile,c.mode,c.model.name]),[
    ['a','chat','4 Hydrogen'],['a','task','4 Neon'],['a','chat','4 Hydrogen'],
  ])
})

test('auto-refresh respects disabled and unavailable routes, and never retries a browser submission',async t=>{
  const f=fixture(t)
  await f.bind('a');await f.configure()
  const inspect=f.bridge.inspect
  await f.act('update',{profile:'a',modelId:'0',modelEnabled:false})
  let refreshes=0
  f.bridge.inspect=async profile=>{refreshes++;return inspect(profile)}
  const spark=()=>f.runtime.generateImage({prompt:'fixture',mode:'task'})
  await assert.rejects(spark(),{code:'UNAVAILABLE'})
  assert.equal(refreshes,0)
  f.bridge.inspect=async profile=>{
    refreshes++
    const result=await inspect(profile)
    return {...result,models:result.models.filter(m=>m.name==='4 Hydrogen')}
  }
  await f.act('refresh',{profile:'a'})
  await assert.rejects(spark(),{code:'UNAVAILABLE'})
  assert.equal(refreshes,2)
  f.bridge.inspect=async profile=>{refreshes++;return inspect(profile)}
  await assert.rejects(spark(),{code:'UNAVAILABLE'})
  assert.equal(refreshes,3) // discovery did not re-enable Neon
  assert.equal(f.calls.length,0)
  let submissions=0
  f.bridge.image=async()=>{submissions++;throw Object.assign(Error(),{code:'UNAVAILABLE'})}
  await assert.rejects(f.runtime.generateImage({prompt:'fixture',mode:'chat'}),{code:'UNAVAILABLE'})
  assert.equal(submissions,1)
  assert.equal(refreshes,3)
})

test('rechecking refreshes only the saved account, shares an in-flight discovery, and does not generate',async t=>{
  const f=fixture(t)
  const inspect=f.bridge.inspect
  f.bridge.inspect=async profile=>({...await inspect(profile),models:[]})
  await f.bind('a');await f.bind('b');await f.configure()
  await assert.rejects(f.act('image-check',{profile:'b'}),{code:'INVALID'})
  const scanned=[]
  const entered=Promise.withResolvers(), gate=Promise.withResolvers()
  f.bridge.inspect=async profile=>{scanned.push(profile);entered.resolve();await gate.promise;return inspect(profile)}
  const controller=new AbortController()
  const generation=f.runtime.generateImage({prompt:'fixture',mode:'chat'},controller.signal)
  const rejected=assert.rejects(generation,{code:'ABORTED'})
  await entered.promise
  const check=f.act('image-check')
  controller.abort()
  await rejected
  gate.resolve()
  const {image}=await check
  assert.deepEqual(scanned,['a'])
  assert.equal(image.generationReady,true)
  assert.equal(image.editingReady,true)
  assert.equal(f.calls.length,0)
  assert.equal(f.closes,0)
})

test('image catalog refresh returns authentication or binding failures without submitting',async t=>{
  const f=fixture(t)
  const inspect=f.bridge.inspect
  f.bridge.inspect=async profile=>({...await inspect(profile),models:[]})
  await f.bind('a');await f.configure()
  f.bridge.inspect=async()=>{throw Object.assign(Error('private browser detail'),{code:'AUTH'})}
  await assert.rejects(f.draw(),{code:'AUTH',message:'AUTH'})
  f.bridge.inspect=async profile=>({...await inspect(profile),identity:'b'.repeat(64)})
  await assert.rejects(f.runtime.generateImage({prompt:'fixture',mode:'chat'}),{code:'STALE'})
  assert.equal(f.calls.length,0)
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

test('readOriginalVideo, loadReferenceFiles and media tools support web-consistent image and video options', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-video-dl-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mp4Path = join(root, 'gemini_generated_video_clip1.mp4')
  const mp4Bytes = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.from('video-payload')])
  writeFileSync(mp4Path, mp4Bytes)
  assert.deepEqual(
    await readOriginalVideo({ path: mp4Path, width: 1280, height: 720, duration: 10, format: 'mp4', startedAt: Date.now() - 50 }, root),
    mp4Bytes,
  )
  const gifPath = join(root, 'Gemini_Generated_Image_loop.gif')
  const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary')
  writeFileSync(gifPath, gifBytes)
  assert.deepEqual(
    await readOriginalVideo({ path: gifPath, width: 720, height: 720, format: 'gif', startedAt: Date.now() - 50 }, root),
    gifBytes,
  )
  const badMp4 = join(root, 'gemini_generated_video_bad.mp4')
  writeFileSync(badMp4, 'not-an-mp4')
  await assert.rejects(
    readOriginalVideo({ path: badMp4, width: 1280, height: 720, format: 'mp4', startedAt: Date.now() - 50 }, root),
    { code: 'DOWNLOAD' },
  )

  const pngPath = join(root, 'ref.png')
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  writeFileSync(pngPath, pngBytes)
  const loaded = await loadReferenceFiles([pngPath], async () => {})
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].mediaType, 'image/png')

  const videoCalls = []
  const imageCalls = []
  let listenerOpts
  const runtime = createRuntime({
    bridge: {
      profiles: async () => ['a'],
      inspect: async () => ({ identity: 'a'.repeat(64), models: modelNames.map((name, id) => ({ name, id: String(id) })) }),
      async image(call) { imageCalls.push(call); return { path: gifPath, width: 1024, height: 1024, startedAt: Date.now() } },
      async video(call) { videoCalls.push(call); return { path: mp4Path, width: 1280, height: 720, duration: 15, format: 'mp4', startedAt: Date.now() } },
      async *generate() { yield { delta: 'ok' } },
      async close() {},
    },
    store: accountStore(root),
    headers: () => ({}),
    changed() {},
    images: {
      store: imageStore(root),
      key: imageKeys(() => ({ async modifyRecord(_k, fn) { return fn(undefined) } })),
      async listen(opts) { listenerOpts = opts; return { port: opts.port, async close() {} } },
    },
    imageIO: { async check() {}, async read() { return gifBytes } },
    videoIO: { async check() {}, async read() { return mp4Bytes }, load: async paths => loadReferenceFiles(paths, async () => {}) },
  })
  t.after(() => runtime.dispose())
  await runtime.handle({ action: 'bind', profile: 'a', alias: 'Main' }, new AbortController().signal)
  await runtime.handle({ action: 'image-settings', ...settings }, new AbortController().signal)
  assert.ok(listenerOpts.models().includes('gemini-web-video'))

  const tools = Object.fromEntries(mediaToolDefinitions(runtime).map(t => [t.name, t]))
  const outImgPath = join(root, 'out', 'result.gif')
  const imgOut = await tools.gemini_image_generate.execute({
    prompt: 'animated sticker',
    aspectRatio: '16:9',
    format: 'gif',
    mode: 'task',
    imagePaths: [pngPath],
    outputPath: outImgPath,
  }, {})
  assert.equal(imgOut.path, outImgPath)
  assert.equal(imgOut.format, 'gif')
  assert.equal(imageCalls[0].format, 'gif')
  assert.equal(imageCalls[0].ratio, '16:9')
  assert.equal(imageCalls[0].images.length, 1)
  assert.deepEqual(readFileSync(outImgPath), gifBytes)

  const outVidPath = join(root, 'out', 'result.mp4')
  const vidOut = await tools.gemini_video_generate.execute({
    prompt: 'seasonal timelapse',
    duration: '15s',
    aspectRatio: '9:16',
    format: 'video',
    imagePaths: [pngPath],
    outputPath: outVidPath,
  }, {})
  assert.equal(vidOut.path, outVidPath)
  assert.equal(vidOut.duration, '15s')
  assert.equal(vidOut.aspectRatio, '9:16')
  assert.equal(vidOut.format, 'mp4')
  assert.equal(videoCalls[0].duration, '15s')
  assert.equal(videoCalls[0].ratio, '9:16')
  assert.equal(videoCalls[0].format, 'video')
  assert.equal(videoCalls[0].images.length, 1)
  assert.deepEqual(readFileSync(outVidPath), mp4Bytes)
})

test('readOriginalMusic and gemini_music_generate tool support web-consistent music options', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-music-dl-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mp3Path = join(root, '桨声入梦 (1).mp3')
  const mp3Bytes = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.from('mp3-data')])
  writeFileSync(mp3Path, mp3Bytes)
  assert.deepEqual(
    await readOriginalMusic({ path: mp3Path, duration: 90, format: 'mp3', startedAt: Date.now() - 50 }, root),
    mp3Bytes,
  )
  const wavPath = join(root, 'gemini_generated_audio_2.wav')
  const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary')
  writeFileSync(wavPath, wavBytes)
  assert.deepEqual(
    await readOriginalMusic({ path: wavPath, format: 'wav', startedAt: Date.now() - 50 }, root),
    wavBytes,
  )
  const badMp3 = join(root, 'gemini_generated_music_bad.mp3')
  writeFileSync(badMp3, 'not-an-mp3')
  await assert.rejects(
    readOriginalMusic({ path: badMp3, format: 'mp3', startedAt: Date.now() - 50 }, root),
    { code: 'DOWNLOAD' },
  )

  const pngPath = join(root, 'cover.png')
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  writeFileSync(pngPath, pngBytes)

  const musicCalls = []
  let listenerOpts
  const runtime = createRuntime({
    bridge: {
      profiles: async () => ['a'],
      inspect: async () => ({ identity: 'a'.repeat(64), models: modelNames.map((name, id) => ({ name, id: String(id) })) }),
      async music(call) { musicCalls.push(call); return { path: mp3Path, duration: 90, format: 'mp3', startedAt: Date.now() } },
      async *generate() { yield { delta: 'ok' } },
      async close() {},
    },
    store: accountStore(root),
    headers: () => ({}),
    changed() {},
    images: {
      store: imageStore(root),
      key: imageKeys(() => ({ async modifyRecord(_k, fn) { return fn(undefined) } })),
      async listen(opts) { listenerOpts = opts; return { port: opts.port, async close() {} } },
    },
    musicIO: { async check() {}, async read() { return mp3Bytes }, load: async paths => loadReferenceFiles(paths, async () => {}) },
  })
  t.after(() => runtime.dispose())
  await runtime.handle({ action: 'bind', profile: 'a', alias: 'Main' }, new AbortController().signal)
  await runtime.handle({ action: 'image-settings', ...settings }, new AbortController().signal)
  assert.ok(listenerOpts.models().includes('gemini-web-music'))

  const tools = Object.fromEntries(mediaToolDefinitions(runtime).map(t => [t.name, t]))
  const outMusicPath = join(root, 'out', 'bgm.mp3')
  const musicOut = await tools.gemini_music_generate.execute({
    prompt: 'peaceful guqin river theme',
    duration: 'short',
    vocals: 'instrumental',
    genre: '电影配乐',
    format: 'audio',
    imagePaths: [pngPath],
    outputPath: outMusicPath,
  }, {})
  assert.equal(musicOut.path, outMusicPath)
  assert.equal(musicOut.duration, 'short')
  assert.equal(musicOut.vocals, 'instrumental')
  assert.equal(musicOut.genre, 'cinematic')
  assert.equal(musicOut.format, 'mp3')
  assert.equal(musicOut.durationSec, 90)
  assert.equal(musicCalls[0].duration, 'short')
  assert.equal(musicCalls[0].vocals, 'instrumental')
  assert.equal(musicCalls[0].genre, 'cinematic')
  assert.equal(musicCalls[0].format, 'audio')
  assert.equal(musicCalls[0].images.length, 1)
  assert.deepEqual(readFileSync(outMusicPath), mp3Bytes)
})
