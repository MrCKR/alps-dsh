import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { createBridge } from './index.ts'
import { connected } from './opencli.ts'
import { command, install } from './page.ts'

const model = { id: '95a4c0abcba24364', name: '4 Carbon', num: 8, capacity: 2 }
const ids = ['c_mock', 'r_mock', 'rc_mock']
const headers = { 'User-Agent': 'DSH-test', Cookie: 'ignore-me', Authorization: 'never' }
const record = (type, data) => JSON.stringify([['wrb.fr', type, JSON.stringify(data)]]) + '\n'
const frame = (text, [cid, rid, rcid] = ids) => record(null, [null, [cid, rid], null, null, [[rcid, [text]]]])
const stream = s => new Response(new ReadableStream({start(c) {
  for (const n of Buffer.from(s)) c.enqueue(Uint8Array.of(n))
  c.close()
}}))
const done = async it => Array.fromAsync(it)
function fixture(opts = {}) {
  const opened = [], sent = [], inspected = [], returns = []
  const driver = {
    async profiles() { return ['first', 'second'] },
    async open(session, profile) {
      const window = { WIZ_global_data: { oPEP7c: `${profile}@example.invalid`, SNlM0e: 'private-value', FdrFJe: session } }
      window.top = window
      const location = { origin: 'https://gemini.google.com', pathname: '/app' }
      const timers = new Set(), listeners = new Set()
      window.addEventListener = (event, fn) => { if (event === 'pagehide') listeners.add(fn) }
      window.removeEventListener = (event, fn) => { if (event === 'pagehide') listeners.delete(fn) }
      const tab = { window, location, session, profile, closed: false, id: session, timers, listeners }
      opened.push(tab)
      opts.open?.(tab)
      const sandbox = createContext({ window, location, crypto, TextDecoder, TextEncoder, URLSearchParams, AbortController,
        setTimeout(fn, ms) { const h = setTimeout(() => { timers.delete(h); fn() }, ms); timers.add(h); return h },
        clearTimeout(h) { timers.delete(h); clearTimeout(h) },
        document: { querySelector: () => opts.anchor || null },
        async fetch(url, init) {
          if (url.startsWith('/_/BardChatUi/data/batchexecute?')) {
            inspected.push(init)
            if (opts.catalog) return opts.catalog(tab)
            const rows = [Object.assign([], {0: model.id, 1: 'Carbon', 17: 8, 19: model.name})]
            return stream(")]}'\n\n" + record('otAQ7b', Object.assign([], { 15: rows })))
          }
          if (!url.startsWith('/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?')) throw new Error('unexpected host')
          sent.push(init)
          return opts.reply ? opts.reply(init, tab) : stream(frame('hello 🏔️ 世界'))
        },
      })
      return {
        async goto(url) { assert.equal(url, 'https://gemini.google.com/app') },
        getActivePage() { return tab.id },
        async closeWindow() { tab.closed = true; for (const h of timers) clearTimeout(h) },
        async evaluate(fn, key, data, ...args) {
          opts.before?.(tab, key, data)
          // Serialize like Page.evaluate, with no host variables in scope.
          const js = `(${fn.toString()})(...${JSON.stringify([key,data,...args])})`
          const answer = await runInContext(js, sandbox)
          if (data.op === 'start' && opts.replay) await runInContext(js, sandbox)
          returns.push(JSON.stringify(answer))
          return structuredClone(answer)
        },
      }
    },
  }
  const bridge = createBridge(driver)
  const inspect = (profile = 'first') => bridge.inspect(profile, headers)
  const call = async (changes = {}) => {
    const profile = changes.profile || 'first'
    const info = await inspect(profile)
    return bridge.generate({profile, model, identity: info.identity, text: 'synthetic ${example}\n"', headers, signal: new AbortController().signal, ...changes})
  }
  return { bridge, driver, inspect, call, opened, sent, inspected, returns }
}

// Exercise the serialized page functions directly, without host timeouts or retries.
async function pageFixture(opts) {
  const f = fixture(opts)
  const page = await f.driver.open('test', 'first')
  const tab = f.opened[0]
  const key = 'test-install'
  const launch = (...args) => page.evaluate(install, key, {}, ...args)
  const send = (op, data) => page.evaluate(command, key, { op, ...data })
  const assertReleased = () => {
    assert.equal(tab.window[Symbol.for(key)], undefined)
    assert.equal(tab.timers.size, 0)
    assert.equal(tab.listeners.size, 0)
  }
  return { ...f, tab, launch, send, assertReleased }
}

test('slow discovery has its own deadline, then verify renews the active idle timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers(), catalog = Promise.withResolvers()
  const f = await pageFixture({ catalog() { started.resolve(); return catalog.promise } })
  const pending = f.launch(true)
  await started.promise
  t.mock.timers.tick(75000)
  assert.equal(f.inspected[0].signal.aborted, false)
  const row = Object.assign([], { 0: model.id, 17: model.num, 19: model.name })
  catalog.resolve(stream(record('otAQ7b', Object.assign([], { 15: [row] }))))
  assert.deepEqual((await pending).models, [model])
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(44000)
    assert.deepEqual(await f.send('verify'), { ok: true })
  }
  t.mock.timers.tick(45000)
  assert.equal(f.inspected[0].signal.aborted, true)
  assert.deepEqual(await f.send('verify'), { error: 'TIMEOUT' })
  t.mock.timers.tick(45000)
  f.assertReleased()
})

test('discovery settles on timeout, release and pagehide even if fetch ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cause of ['timeout', 'release', 'pagehide']) {
    const started = Promise.withResolvers()
    const f = await pageFixture({ catalog() { started.resolve(); return new Promise(() => {}) } })
    const pending = f.launch()
    await started.promise
    if (cause === 'timeout') t.mock.timers.tick(120000)
    if (cause === 'release') assert.deepEqual(await f.send('release'), { ok: true })
    if (cause === 'pagehide') for (const fn of f.tab.listeners) fn()
    assert.deepEqual(await pending, { error: cause === 'timeout' ? 'TIMEOUT' : 'ABORTED' })
    assert.equal(f.inspected[0].signal.aborted, true)
    f.assertReleased()
  }
})

test('late discovery cleanup cannot delete a new owner of the same slot', async () => {
  const f = await pageFixture()
  const pending = f.launch()
  const released = f.send('release')
  const replacement = f.launch()
  assert.deepEqual(await released, { ok: true })
  assert.deepEqual(await pending, { error: 'ABORTED' })
  assert.deepEqual((await replacement).models, [model])
  assert.equal(f.inspected.length, 1)
  assert.deepEqual(await f.send('verify'), { ok: true })
  await f.send('release')
  f.assertReleased()
})

test('an idle stream reports TIMEOUT, cancels its reader and remains releasable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ready = Promise.withResolvers()
  let cancelled = false
  const f = await pageFixture({ reply: () => new Response(new ReadableStream({
    pull() { ready.resolve() }, cancel() { cancelled = true },
  }, { highWaterMark: 0 })) })
  const { identity } = await f.launch()
  await f.send('start', { input: { identity, model, text: 'mock' } })
  await ready.promise
  await f.send('read', { offset: 0 })
  t.mock.timers.tick(45000)
  assert.deepEqual(await f.send('read', { offset: 0 }), { error: 'TIMEOUT' })
  assert.equal(f.sent[0].signal.aborted, true)
  assert.equal(cancelled, true)
  assert.deepEqual(await f.send('release'), { ok: true })
  f.assertReleased()
})

test('read heartbeats cannot extend the absolute stream deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await pageFixture({ reply: () => new Promise(() => {}) })
  const { identity } = await f.launch()
  await f.send('start', { input: { identity, model, text: 'mock' } })
  for (let i = 0; i < 15; i++) {
    t.mock.timers.tick(40000)
    assert.deepEqual(await f.send('read', { offset: 0 }), { delta: '', done: false })
  }
  t.mock.timers.tick(10000)
  assert.deepEqual(await f.send('read', { offset: 0 }), { error: 'TIMEOUT' })
  assert.equal(f.sent[0].signal.aborted, true)
  await f.send('release')
  f.assertReleased()
})

test('only web mode may move from /app to one pinned chat after discovery', async () => {
  const existing = await pageFixture({ open(tab) { tab.location.pathname = '/app/old' } })
  assert.deepEqual(await existing.launch(true), { error: 'AUTH' })
  assert.equal(existing.inspected.length, 0)
  const early = await pageFixture()
  const pending = early.launch(true)
  early.tab.location.pathname = '/app/early'
  assert.deepEqual(await pending, { error: 'STALE' })
  early.assertReleased()
  for (const web of [false, true]) {
    const f = await pageFixture()
    await (web ? f.launch(true) : f.launch())
    f.tab.location.pathname = '/app/chat_01'
    assert.deepEqual(await f.send('verify'), web ? { ok: true } : { error: 'STALE' })
    f.tab.location.pathname = '/app/other'
    assert.deepEqual(await f.send('verify'), { error: 'STALE' })
    await f.send('release')
    f.assertReleased()
  }
})

test('the standalone image composer is allowed only on an image lease', async () => {
  for (const image of [false,true]) {
    const f=await pageFixture({open(tab){tab.location.pathname='/image'}})
    const result=await f.launch(true,image)
    if(image) assert.deepEqual(result.models,[model])
    else assert.equal(result.error,'AUTH')
    await f.send('release')
  }
})

test('only an image lease can enter the image composer and it pins the result path', async () => {
  for (const image of [false, true]) {
    const f = await pageFixture()
    await f.launch(true, image)
    f.tab.location.pathname = '/image'
    assert.deepEqual(await f.send('verify'), image ? { ok:true } : { error:'STALE' })
    if (image) {
      f.tab.location.pathname = '/app/new-image'
      assert.deepEqual(await f.send('verify'), { ok:true })
      f.tab.location.pathname = '/app/other'
      assert.deepEqual(await f.send('verify'), { error:'STALE' })
    }
    await f.send('release')
    f.assertReleased()
  }
})

test('web verification rejects other paths, origins, frames, accounts and login generations', async () => {
  for (const change of [
    tab => { tab.location.pathname = '/app/one/two' },
    tab => { tab.location.pathname = '/settings' },
    tab => { tab.location.origin = 'https://example.invalid' },
    tab => { tab.window.top = {} },
    tab => { tab.window.WIZ_global_data.oPEP7c = 'other@example.invalid' },
    tab => { tab.window.WIZ_global_data.SNlM0e = 'rotated' },
  ]) {
    const f = await pageFixture()
    await f.launch(true)
    change(f.tab)
    assert.deepEqual(await f.send('verify'), { error: 'STALE' })
    assert.equal(f.sent.length, 0)
    for (const fn of f.tab.listeners) fn()
    f.assertReleased()
  }
})

test('OpenCLI multi-profile status only includes connected explicit contexts', () => {
  const online = contextId => ({contextId,extensionConnected:true})
  const status = {ok:true,daemonVersion:'1.8.8',profileRequired:true,extensionConnected:false,
    profiles:[online('b'),online('a'),online(''),online('b'),online('a b'),{contextId:'stale'}]}
  assert.deepEqual(connected(status), ['a','b'])
  assert.throws(() => connected({...status,daemonVersion:'3.0'}),{code:'OFFLINE'})
})
test('inspect pins profile and releases dedicated pages, hashes identity independent of session, filters headers', async () => {
  const f = fixture()
  const a = await f.inspect(), b = await f.inspect(), c = await f.inspect('second')
  assert.deepEqual(a.models,[model])
  assert.match(a.identity,/^[a-f0-9]{64}$/)
  assert.equal(a.identity,b.identity)
  assert.notEqual(a.identity,c.identity)
  assert.equal(new Set(f.opened.map(t=>t.session)).size,3)
  assert.ok(f.opened.every(t=>t.closed && !Object.getOwnPropertySymbols(t.window).length))
  assert.doesNotMatch(f.returns.join(''),/example\.invalid|private-value|ignore-me/)
  for (const {headers:h} of f.inspected) {
    assert.equal(h['X-DSH-User-Agent'],'DSH-test')
    assert.equal(h['user-agent'],'DSH-test')
    assert.ok(!h.Cookie && !h.Authorization)
  }
  await assert.rejects(f.inspect('missing'), {code:'OFFLINE'})
  assert.equal(f.opened.length,3)
})
test('missing stable account or catalog, stale identity and changed page never send a prompt', async () => {
  await assert.rejects(fixture({open(t){delete t.window.WIZ_global_data.oPEP7c}}).inspect(),{code:'AUTH'})
  await assert.rejects(fixture({catalog(){return stream(record('otAQ7b',[]))}}).inspect(),{code:'PROTOCOL'})
  for (const swap of [(t,k)=>delete t.window[Symbol.for(k)], t=>t.window.WIZ_global_data.oPEP7c='different@example.invalid', t=>t.location.origin='https://invalid.example']) {
    const f = fixture({before(t,k,data){ if (data.op==='start') swap(t,k) }})
    await assert.rejects(done(await f.call()),{code:'STALE'})
    assert.equal(f.sent.length,0)
    assert.ok(f.opened.every(t=>t.closed))
  }
  const f=fixture()
  await assert.rejects(done(await f.call({identity:'other'})),{code:'STALE'})
  await assert.rejects(done(await f.call({model:{...model,num:77}})),{code:'STALE'})
  assert.equal(f.sent.length,0)
})
test('account-level capacity is independent of per-model flags and unknown tiers are refused', async () => {
  const row = Object.assign([], { 0: '9999eeee33332222', 1: 'Demo', 4: 17, 9: 1 })
  const catalog = (tier,features) => () => stream(record('otAQ7b', Object.assign([],{15:[row],16:tier,17:features})))
  for (const [flags, features, expected] of [[[8],[],2],[[],[106],3],[[],[115],4]]) {
    const result = await fixture({catalog:catalog(flags,features)}).inspect()
    assert.equal(result.models[0].capacity,expected)
  }
  for (const tier of [[],[21],[22]]) await assert.rejects(fixture({catalog:catalog(tier,[])}).inspect(),{code:'PROTOCOL'})
})
test('account control can establish an identity without email and session identifiers alone cannot', async () => {
  const f = fixture({open(t){delete t.window.WIZ_global_data.oPEP7c},anchor:{getAttribute(name){return name==='data-gaia-id'?'100123456789':null}}})
  const a = await f.inspect(), b = await f.inspect()
  assert.equal(a.identity,b.identity)
  assert.equal(a.hint,`Google · ${a.identity.slice(0,8)}`)
  assert.ok(!f.returns.join('').includes('100123456789'))
  const changed = fixture({before(t,k,d){ if(d.op==='start') t.window.WIZ_global_data.SNlM0e='rotated' }})
  await assert.rejects(done(await changed.call()), {code:'STALE'})
  assert.equal(changed.sent.length,0)
})
test('actual incremental reads before EOF, replayed launch, split UTF-8, duplicate frames and final metadata', async () => {
  let writer
  const first = 'hello 🪻 你好世界 🌄 寒冷的早晨'
  const f=fixture({replay:true,reply(){return new Response(new ReadableStream({start(c){
    writer=c
    for(const b of Buffer.from(")]}'\n\n123\n"+frame(first)+frame(first))) c.enqueue(Uint8Array.of(b))
  }}))}})
  const iterator=await f.call()
  const progress=await iterator.next()
  assert.ok(progress.value.delta && !progress.done)
  assert.equal(f.sent.length,1)
  writer.enqueue(Buffer.from(frame(first+'🌲END')))
  writer.close()
  const rest=await done(iterator)
  assert.equal(progress.value.delta+rest.map(x=>x.delta).join(''),first+'🌲END')
  assert.deepEqual(rest.at(-1),{meta:ids})
  assert.ok(f.opened.every(t=>t.closed))
})
test('temporary mode, continuation and reasoning wire values', async () => {
  for(const [effort,level] of [['off',0],['low',1],['medium',4],['high',2]]) {
    const f=fixture()
    await done(await f.call({effort,meta:ids}))
    const [req]=f.sent
    const fields=JSON.parse(JSON.parse(req.body.get('f.req'))[1])
    assert.equal(fields[45],1)
    assert.deepEqual(fields[2],ids)
    assert.equal(fields[80],level||undefined)
    const arr=JSON.parse(req.headers['x-goog-ext-525001261-jspb'])
    assert.equal(arr[15],level||undefined)
    assert.equal(arr[4],model.id)
    assert.equal(req.headers['X-DSH-User-Agent'],'DSH-test')
  }
})
test('unrecognized effort, missing metadata, wrong conversation, business errors and truncation fail closed', async () => {
  const f=fixture()
  await assert.rejects(done(await f.call({effort:'unknown'})),{code:'PROTOCOL'})
  await assert.rejects(done(await f.call({meta:['foo']})),{code:'PROTOCOL'})
  assert.equal(f.sent.length,0)
  for(const [code,response] of [
    ['RATE_LIMIT',new Response('',{status:429})],['AUTH',new Response('',{status:401})],
    ['PROTOCOL',stream(frame('abc')+'\n[["wrb')],['PROTOCOL',stream(frame('abc',['x','y','z']))],
    ['STALE',stream(frame('abc',['c_other','r_x','rc_y']))],['RATE_LIMIT',stream('[["er",null,null,null,null,[429]]]\n')],
  ])await assert.rejects(done(await fixture({reply:()=>response}).call({meta:ids})),{code})
})
test('abort, close by profile and early return release the stream and page', async () => {
  for(const mode of ['abort','close','break']){
    const ac=new AbortController()
    const f=fixture({reply(){return new Response(new ReadableStream({start(c){c.enqueue(Buffer.from(frame('a long temporary response')))}}))}})
    const it=await f.call({signal:ac.signal})
    await it.next()
    await f.bridge.close('second')
    assert.equal(f.sent[0].signal.aborted,false)
    if(mode==='abort') ac.abort()
    else if(mode==='close') await f.bridge.close('first')
    else await it.return()
    if(mode!=='break') await assert.rejects(it.next(),{code:'ABORTED'})
    await f.bridge.close()
    assert.equal(f.sent[0].signal.aborted,true)
    assert.ok(f.opened.every(t=>t.closed && !Object.getOwnPropertySymbols(t.window).length))
  }
})
test('exceptions are sanitized and never retried on unknown outcome',async()=>{
  const f=fixture({before(t,k,d){if(d.op==='read')throw new Error('command_result_unknown private-value user@example.invalid')}})
  await assert.rejects(done(await f.call()),e=>e.code==='STALE'&&!/private|example/.test(e.message))
  assert.equal(f.sent.length,1)
  assert.ok(f.opened.every(t=>t.closed))
})
