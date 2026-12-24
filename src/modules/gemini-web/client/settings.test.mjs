// node --test src/modules/gemini-web/client/settings.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as settled } from 'node:timers/promises'
import { accountPatch, colabDefaults, colabSettings, errorKey, imageDefaults, imageSettings, validAlias } from './management.js'

// The desktop supplies React and loads CSS as text. Keep the package tests independent of both.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react' || specifier === './settings.css') {
      const value = specifier === 'react' ? '{}' : '""'
      return { url: `data:text/javascript,export default ${value}`, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { default: React } = await import('react')
React.createElement = (...args) => React.node(...args)
const { GeminiSettings, zh, en } = await import('./index.js')
const { ColabWorkbenchTab } = await import('./colab.js')
hook.deregister()

const account = {
  profile: 'A', alias: 'Work', hint: 'a***', enabled: true, mode: 'stream', tools: false, effort: 'low', timeout: 300,
  updatedAt: 1765000000000, models: [{ id: 'm1', name: 'Hydrogen', enabled: true }],
}
const snapshot = { profiles: ['A', 'B'], accounts: [account] }

function fixture(ctx, reply = () => Response.json(snapshot)) {
  const calls = []
  const baseURI = 'https://example.invalid/desktop/'
  globalThis.document = { baseURI }
  ctx.after(() => { delete globalThis.document })
  ctx.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return reply(calls.at(-1))
  })
  const hooks = new Map()
  let id, index, elements, effects
  function render(type, props) {
    const previous = [id, index]
    id = `${type.name}:${props.key ?? ''}`
    index = 0
    const result = type(props)
    ;[id, index] = previous
    return result
  }
  Object.assign(React, {
    node(type, props, ...children) {
      if (typeof type === 'function') return render(type, props)
      const node = { type, props: props || {}, children: children.flat() }
      elements.push(node)
      return node
    },
    useState(initial) {
      const key = id + '/' + index++
      if (!hooks.has(key)) hooks.set(key, initial)
      return [hooks.get(key), v => hooks.set(key, typeof v === 'function' ? v(hooks.get(key)) : v)]
    },
    useRef(initial) { return React.useState({ current: initial })[0] },
    useEffect(start, [dependency]) {
      const [effect] = React.useState({})
      if (!Object.hasOwn(effect, 'last') || effect.last !== dependency) effects.push(() => {
        effect.stop?.()
        effect.last = dependency
        effect.stop = start()
      })
    },
  })
  function view(disabled = false) {
    elements = []
    effects = []
    render(GeminiSettings, { disabled, t: (key, args) => {
      assert.ok(en[key], `missing ${key}`)
      return en[key].replace(/\{(\w+)\}/g, (_, param) => args[param])
    } })
    effects.forEach(run => run())
    return elements
  }
  const find = name => {
    const nodes = view()
    return (nodes.find(x => x.props['aria-label'] === name) ?? nodes.find(x => x.children.includes(name)))?.props
  }
  const click = name => {
    const item = find(name)
    assert.ok(item, name)
    assert.ok(!item.disabled, name)
    return item.onClick()
  }
  const unmount = () => { for (const effect of hooks.values()) effect?.stop?.() }
  ctx.after(unmount)
  const imageField = name => view().find(x => x.type === 'label' && x.children.includes(en[`geminiWeb.image.${name}`]))?.children.at(-1)
  const panel = () => view().find(x => x.type === 'details' && x.children[0].children.includes(en['geminiWeb.image.title']))
  return { view, click, calls, find, unmount, imageField, panel, hooks }
}

test('translations cover controls and never display unrecognized Host errors', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of ['module.geminiWeb.title', 'module.geminiWeb.description', 'geminiWeb.privacy']) assert.ok(zh[key])
  for (const code of 'AUTH STALE OFFLINE TIMEOUT PROTOCOL RATE_LIMIT ABORTED INVALID BUSY FORBIDDEN STORAGE UNAVAILABLE DRAFT MODE_CHANGED FAILED PORT NO_IMAGE DOWNLOAD UNSUPPORTED UPLOAD'.split(' ')) {
    assert.equal(errorKey(code), 'geminiWeb.error.' + code)
  }
  assert.equal(errorKey('sensitive endpoint'), 'geminiWeb.error.FAILED')
})

test('normalization validates aliases and timeout and excludes unchanged or unrelated properties', () => {
  assert.ok(validAlias('x'.repeat(32)))
  assert.ok(!validAlias('x'.repeat(33)))
  assert.ok(!validAlias('   '))
  for (const timeout of ['29', '601', '30.5', '', 'NaN']) assert.equal(accountPatch(account, { timeout }), null)
  assert.equal(accountPatch(account, { alias: ' Work ', timeout: '300', profile: 'B' }), null)
  for (const effort of ['off', 'medium', 'high']) assert.deepEqual(accountPatch(account, { effort, timeout: '30' }),
    { action: 'update', profile: 'A', effort, timeout: 30 })
  assert.deepEqual(accountPatch(account, { timeout: '600', alias: ' Personal ', tools: true, enabled: false }),
    { action: 'update', profile: 'A', timeout: 600, alias: 'Personal', tools: true })
})

test('account mode drives localized notices, reasoning controls and saved test channel', async ctx => {
  let saved = account
  const f = fixture(ctx, ({ body }) => {
    if (body.action === 'update') saved = { ...saved, mode: body.mode, tools: body.tools ?? saved.tools }
    return Response.json({ profiles: ['A'], accounts: [saved] })
  })
  f.view()
  await settled()
  const control = name => f.view().find(x => x.type === 'label' && x.children.includes(en[`geminiWeb.${name}`]))?.children.at(-1)
  assert.equal(control('mode').props.value, 'stream')
  assert.deepEqual(control('mode').children.map(x => x.props.value), ['stream', 'chat', 'task'])
  assert.equal(accountPatch(account, { mode: 'bad' }), null)
  assert.equal(accountPatch(account, { mode: 'stream' }), null)
  control('effort').props.onChange({ target: { value: 'high' } })
  for (const mode of ['task', 'chat', 'stream']) {
    control('mode').props.onChange({ target: { value: mode } })
    assert.ok(f.find(en[`geminiWeb.${mode}Note`]))
    assert.equal(!!f.find(en['geminiWeb.webNote']), mode !== 'stream')
    assert.equal(!!control('effort'), mode === 'stream')
    assert.ok(f.find('Test generation').disabled)
    assert.ok(f.find(en['geminiWeb.saveMode']))
    const tools = f.view().find(x => x.props.type === 'checkbox').props
    assert.equal(tools.disabled, false)
    if (mode === 'task') tools.onChange({ target: { checked: true } })
    await f.click('Save settings')
    assert.deepEqual(f.calls.at(-1).body, { action: 'update', profile: 'A', mode, ...(mode === 'task' && { tools: true }) })
    assert.equal(control('mode').props.value, mode)
    assert.equal(f.view().find(x => x.props.type === 'checkbox').props.checked, true)
    assert.equal(f.find('Test generation').disabled, false)
    assert.equal(!!f.find(en['geminiWeb.taskTest']), mode === 'task')
    await f.click('Test generation')
    assert.deepEqual(f.calls.at(-1).body, { action: 'test', profile: 'A', modelId: 'm1', mode })
  }
  assert.equal(control('effort').props.value, 'low')
})

test('mount issues only status, preserves the deployment prefix, and binds only a new connected profile', async ctx => {
  const f = fixture(ctx)
  f.view()
  await settled()
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }])
  const { url, init } = f.calls[0]
  assert.equal(url.href, 'https://example.invalid/desktop/api/alps-dsh/gemini-web')
  assert.equal(init.method, 'POST')
  assert.equal(init.headers['Content-Type'], 'application/json')
  assert.equal(init.mode, 'same-origin')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.redirect, 'error')
  const select = f.view().find(x => x.type === 'select').props
  const input = f.view().find(x => x.props.type === 'text').props
  for (const value of ['A', 'disconnected']) {
    select.onChange({ target: { value } })
    input.onChange({ target: { value: ' Previous alias ' } })
    assert.equal(f.find('Bind account').disabled, true)
  }
  select.onChange({ target: { value: 'B' } })
  assert.equal(f.find('Bind account').disabled, true)
  input.onChange({ target: { value: ' Home ' } })
  await f.click('Bind account')
  assert.deepEqual(f.calls.at(-1).body, { action: 'bind', profile: 'B', alias: 'Home' })
})

test('actions are scoped, tests are manual, and unbinding requires a second action', async ctx => {
  const f = fixture(ctx, ({ body }) => Response.json(body.action !== 'test' ? snapshot : {
    ...snapshot, accounts: [{ ...account, models: [{ ...account.models[0], test: 'PASS' }] }],
  }))
  f.view()
  await settled()
  await f.click('Refresh models')
  await f.click('Test generation')
  assert.ok(f.find('Test passed'))
  await f.click('Work · Hydrogen')
  await f.click('Enable account · Work')
  f.view().find(x => x.props.type === 'number').props.onChange({ target: { value: '90' } })
  await f.click('Save settings')
  await f.click('Unbind')
  await f.click('Cancel')
  assert.ok(!f.find('Confirm unbinding'))
  await f.click('Unbind')
  assert.equal(f.calls.length, 6)
  await f.click('Confirm unbinding')
  assert.deepEqual(f.calls.map(c => c.body), [
    { action: 'status' }, { action: 'refresh', profile: 'A' }, { action: 'test', profile: 'A', modelId: 'm1', mode:'stream' },
    { action: 'update', profile: 'A', modelId: 'm1', modelEnabled: false },
    { action: 'update', profile: 'A', enabled: false }, { action: 'update', profile: 'A', timeout: 90 },
    { action: 'remove', profile: 'A' },
  ])
})

test('disable and unmount cancel requests, stale replies and double clicks have no effect', async ctx => {
  const waiting = []
  const f = fixture(ctx, () => new Promise(resolve => waiting.push(resolve)))
  f.view(true)
  assert.equal(f.calls.length, 0)
  f.view()
  f.view(true)
  assert.ok(f.calls[0].init.signal.aborted)
  f.view()
  waiting[1](Response.json(snapshot))
  await settled()
  waiting[0](Response.json({ profiles: [], accounts: [] }))
  await settled()
  const testButton = f.find('Test generation')
  const first = testButton.onClick()
  await testButton.onClick()
  assert.equal(f.calls.length, 3)
  assert.ok(f.find('Testing…').disabled)
  f.unmount()
  assert.ok(f.calls[2].init.signal.aborted)
  waiting[2](Response.json(snapshot))
  assert.equal(await first, false)
})

test('failed generation replaces only its own old PASS across status checks until a new test succeeds', async ctx => {
  const pass = { ...account.models[0], test: 'PASS' }
  let fail = true
  const f = fixture(ctx, ({ body }) => body.action === 'test' && fail
    ? Response.json({ error: 'UNAVAILABLE' }, { status: 503 })
    : Response.json({ profiles: ['A'], accounts: [{ ...account, models: [pass, { ...pass, id: 'm2', name: 'Carbon' }] }] }))
  f.view()
  await settled()
  const results = () => f.view().filter(x => x.props.className?.split(' ').includes('gw-model'))
    .map(row => row.children[0].children[1].children[0])
  assert.deepEqual(results(), ['Test passed', 'Test passed'])
  await f.click('Test generation · Carbon')
  await f.click('Check connection')
  assert.deepEqual(results(), ['Test passed', en[errorKey('UNAVAILABLE')]])
  assert.deepEqual(f.calls.map(c => c.body.action), ['status', 'test', 'status'])
  fail = false
  await f.click('Test generation · Carbon')
  assert.deepEqual(results(), ['Test passed', 'Test passed'])
})

test('only initial status can retry once while the Host starts', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(ctx, () => new Response(null, { status: 404 }))
  f.view()
  await settled()
  assert.equal(f.calls.length, 1)
  ctx.mock.timers.tick(600)
  await settled()
  ctx.mock.timers.tick(5000)
  assert.deepEqual(f.calls.map(c => c.body.action), ['status', 'status'])
  assert.ok(f.find(en[errorKey('FAILED')]))
  await f.click('Check connection')
  assert.equal(f.calls.length, 3)
})

test('disable aborts the pending initial retry and modifications never retry', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(ctx, () => f.calls.length === 2 ? Response.json(snapshot)
    : Response.json({ error: 'UNAVAILABLE' }, { status: 503 }))
  f.view()
  await settled()
  f.view(true)
  ctx.mock.timers.tick(1000)
  await settled()
  assert.equal(f.calls.length, 1)
  f.view()
  await settled()
  await f.click('Enable account · Work')
  ctx.mock.timers.tick(1000)
  assert.deepEqual(f.calls.map(c => c.body.action), ['status', 'status', 'update'])
})

test('turning an account off prevents refresh and generation while keeping the account switch usable', async ctx => {
  const f = fixture(ctx, () => Response.json({ profiles: ['A'], accounts: [{ ...account, enabled: false }] }))
  f.view()
  await settled()
  assert.ok(f.find('Test generation').disabled)
  assert.ok(f.find('Refresh models').disabled)
  await f.click('Enable account · Work')
  assert.deepEqual(f.calls.at(-1).body, { action: 'update', profile: 'A', enabled: true })
})

test('a new profile selection requires its own alias and expires when disconnected', async ctx => {
  let profiles = ['B', 'C']
  const f = fixture(ctx, () => Response.json({ profiles, accounts: [] }))
  f.view()
  await settled()
  const choose = value => f.view().find(x => x.type === 'select').props.onChange({ target: { value } })
  const input = () => f.view().find(x => x.props.type === 'text').props
  choose('B')
  input().onChange({ target: { value: 'Work' } })
  assert.equal(f.find('Bind account').disabled, false)
  choose('C')
  assert.equal(input().value, '')
  assert.ok(f.find('Bind account').disabled)
  input().onChange({ target: { value: 'Personal' } })
  profiles = ['B']
  await f.click('Check connection')
  assert.ok(f.find('Bind account').disabled)
  assert.ok(input().disabled)
  assert.equal(f.calls.length, 2)
})

test('disconnected accounts and Host failures show localized errors and block generation', async ctx => {
  const f = fixture(ctx, () => f.calls.length === 1 ? Response.json({ profiles: [], error: 'UNAVAILABLE',
    accounts: [{ ...account, error: 'AUTH', models: [{ ...account.models[0], test: 'RATE_LIMIT' }] }],
  }) : Response.json({ error: 'STORAGE' }, { status: 500 }))
  f.view()
  await settled()
  for (const code of ['UNAVAILABLE', 'AUTH', 'RATE_LIMIT']) assert.ok(f.find(en[errorKey(code)]))
  assert.ok(f.find('Test generation').disabled)
  assert.ok(f.find('Refresh models').disabled)
  await f.click('Check connection')
  assert.ok(f.find(en[errorKey('STORAGE')]))
})

const service = { ...imageDefaults, enabled: true, profile: 'A', running: true }
const secret = 'synthetic-local-image-key'

function clipboard(ctx, writeText) {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  ctx.after(() => {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous)
    else delete navigator.clipboard
  })
}

test('image settings require an enabled binding and serialize only valid, complete settings', () => {
  const build = changes => imageSettings(imageDefaults, { ...service, key: secret, ...changes }, [account])
  for (const port of [1023, 65536, 1024.5, '']) assert.equal(build({ port }), null)
  for (const timeout of [59, 1201, 60.5, '']) assert.equal(build({ timeout }), null)
  for (const changes of [{ generation: 'stream' }, { editing: 'chat' }, { profile: 'B' }, { enabled: 1 }]) {
    assert.equal(build(changes), null)
  }
  for (const [port, timeout] of [[1024, 60], [65535, 1200]]) {
    assert.deepEqual(build({ port: String(port), timeout: String(timeout) }), {
      action: 'image-settings', enabled: true, profile: 'A', generation: 'auto', editing: 'auto', port, timeout,
    })
  }
  assert.equal(imageSettings(imageDefaults, service, [{ ...account, enabled: false }]), null)
  assert.equal(imageSettings(service, { ...service, enabled: false }, []).enabled, false)
})

test('the collapsed image panel works with legacy snapshots and saves independently of text mode', async ctx => {
  const accounts = [account, { ...account, profile: 'B', enabled: false }]
  const f = fixture(ctx, ({ body }) => Response.json({ ...snapshot, accounts,
    image: body.action === 'image-settings' ? { ...service, generation: 'chat', editing: 'task' } : undefined,
  }))
  f.view()
  await settled()
  assert.ok(!f.panel().props.open)
  assert.equal(f.find('Enable local image service')['aria-checked'], false)
  assert.ok(f.find('Copy API Key').disabled && f.find('Rotate API Key').disabled)
  assert.equal(f.imageField('port').props.value, 17868)
  assert.equal(f.imageField('timeout').props.value, 600)
  assert.ok(f.find('gemini-web-image'))
  const options = key => f.imageField(key).children.map(option => option.props.value)
  assert.deepEqual(options('profile'), ['', 'A'])
  assert.deepEqual(options('generation'), ['auto', 'chat', 'task'])
  assert.deepEqual(options('editing'), ['auto', 'task'])
  await f.click('Enable local image service')
  assert.ok(f.find('Save image settings').disabled)
  const change = (key, value) => f.imageField(key).props.onChange({ target: { value } })
  change('profile', 'A')
  change('generation', 'chat')
  change('editing', 'task')
  change('timeout', '1201')
  assert.ok(f.find('Save image settings').disabled)
  change('timeout', '600')
  await f.click('Save image settings')
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }, {
    action: 'image-settings', enabled: true, profile: 'A', generation: 'chat', editing: 'task', port: 17868, timeout: 600,
  }])
  assert.ok(f.find('Save image settings').disabled)
  assert.ok(f.find('Save settings').disabled)
  assert.ok(!JSON.stringify(f.panel()).includes('Test generation'))
})

test('image recheck updates the local endpoint, queue, stage and safe errors without submitting an image', async ctx => {
  const f = fixture(ctx, () => Response.json({ ...snapshot, accounts: [], image: f.calls.length === 1 ? imageDefaults : {
    ...service, baseURL: 'http://127.0.0.1:19876/v1', port: 19876, queue: 3, stage: 'downloading',
    outputDir: 'Chrome Downloads', error: 'DOWNLOAD', editing: 'chat',
  } }))
  f.view()
  await settled()
  assert.ok(f.find('Enable local image service').disabled)
  await f.click('Check image service')
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }, { action: 'image-check' }])
  assert.ok(f.find(en[errorKey('DOWNLOAD')]))
  assert.ok(f.find('http://127.0.0.1:19876/v1'))
  assert.equal(f.imageField('editing').props.value, 'auto')
  assert.ok(f.find('Save image settings').disabled)
  const panel = JSON.stringify(f.panel())
  for (const value of ['Queue: 3', 'Downloading the original', 'Chrome Downloads', 'multipart', 'dsh-image-gen', 'gemini-web-image']) {
    assert.ok(panel.includes(value))
  }
})

test('only an explicit key request copies, rotation requires confirmation and no secret reaches snapshots or requests', async ctx => {
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  const f = fixture(ctx, () => Response.json({ ...snapshot, error: 'OFFLINE', image: { ...service, key: secret } }))
  f.view()
  await settled()
  assert.deepEqual(copies, [])
  assert.ok(!JSON.stringify([...f.hooks.values()]).includes(secret))
  const copy = f.find('Copy API Key').onClick
  await Promise.all([copy(), copy()])
  assert.deepEqual(copies, [secret])
  assert.ok(f.find(en['geminiWeb.image.copied']))
  assert.ok(!JSON.stringify(f.panel()).includes(secret))
  await f.click('Rotate API Key')
  await f.click('Cancel')
  await f.click('Rotate API Key')
  assert.equal(f.calls.length, 2)
  await f.click('Confirm rotation')
  assert.ok(f.find(en['geminiWeb.image.rotated']))
  assert.deepEqual(copies, [secret])
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }, { action: 'image-key' }, { action: 'image-rotate' }])
  assert.ok(!JSON.stringify([...f.hooks.values()]).includes(secret))
  for (const { init, url } of f.calls) {
    assert.equal(init.cache, 'no-store')
    assert.equal(url.href, 'https://example.invalid/desktop/api/alps-dsh/gemini-web')
    assert.ok(!JSON.stringify(init).includes(secret))
  }
})

test('a missing image key reports a protocol error without retrying or writing to the clipboard', async ctx => {
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  const f = fixture(ctx, () => Response.json({ ...snapshot, image: service }))
  f.view()
  await settled()
  await f.click('Copy API Key')
  assert.deepEqual(copies, [])
  assert.deepEqual(f.calls.map(c => c.body.action), ['status', 'image-key'])
  assert.ok(f.find(en[errorKey('PROTOCOL')]))
})

test('paused services allow unchanged saves and distinguish listener failures from save failures', async ctx => {
  const paused = { ...service, running: false, error: 'UNAVAILABLE' }
  const f = fixture(ctx, () => {
    if (f.calls.length === 2) return Response.json({ error: 'STORAGE' }, { status: 503 })
    const image = f.calls.length === 1 ? paused : f.calls.length === 3 ? { ...paused, error: 'PORT' } : service
    return Response.json({ ...snapshot, image })
  })
  f.view()
  await settled()
  assert.ok(f.find(en['geminiWeb.image.retryNote']))
  await f.click('Save image settings')
  assert.ok(f.find(en['geminiWeb.image.saveFailed']))
  assert.ok(f.find(en[errorKey('STORAGE')]))
  await f.click('Save image settings')
  assert.ok(f.find(en['geminiWeb.image.savedPaused']))
  assert.ok(f.find(en[errorKey('PORT')]))
  assert.ok(f.find('Copy API Key').disabled)
  await f.click('Save image settings')
  assert.ok(f.find(en['geminiWeb.image.savedBinding']))
  assert.ok(!f.find('Copy API Key').disabled)
  assert.ok(f.find('Save image settings').disabled)
  for (const { body } of f.calls.slice(1)) assert.deepEqual(body, {
    action: 'image-settings', enabled: true, profile: 'A', generation: 'auto', editing: 'auto', port: 17868, timeout: 600,
  })
})

test('listener status is independent of availability of the selected generation and editing models', async ctx => {
  const f = fixture(ctx, () => Response.json({ ...snapshot, image: { ...service,
    generation: f.calls.length === 1 ? 'auto' : 'task', generationReady: false, editingReady: f.calls.length !== 1,
  } }))
  f.view()
  await settled()
  assert.ok(f.find(en['geminiWeb.image.running']))
  const paused = name => en['geminiWeb.image.generationPaused'].replace('{model}', name)
  assert.ok(f.find(paused('4 Hydrogen')))
  assert.ok(f.find(en['geminiWeb.image.editingPaused']))
  await f.click('Check image service')
  assert.ok(f.find(paused('4 Neon')))
  assert.ok(!f.find(en['geminiWeb.image.editingPaused']))
  assert.ok(!f.find('Copy API Key').disabled)
  assert.ok(f.find(en['geminiWeb.image.timeoutNote']))
})

test('copy buttons use saved channel values and pending account or port changes block key operations', async ctx => {
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  const models = ['gemini-web-image', 'gemini-web-hydrogen', 'gemini-web-spark']
  const f = fixture(ctx, () => Response.json({ ...snapshot, accounts: [account, { ...account, profile: 'B' }],
    image: { ...service, models },
  }))
  f.view()
  await settled()
  await f.click('Copy Base URL')
  for (const model of models) await f.click(`Copy model name · ${model}`)
  assert.deepEqual(copies, [service.baseURL, ...models])
  assert.ok(f.find(en['geminiWeb.image.valueCopied']))
  for (const [name, value] of [['profile', 'B'], ['port', '58123']]) {
    f.imageField(name).props.onChange({ target: { value } })
    assert.ok(f.find(en['geminiWeb.image.pendingChannel']))
    for (const control of ['Copy Base URL', 'Copy API Key', 'Rotate API Key']) assert.ok(f.find(control).disabled)
    await f.click('Cancel')
    assert.ok(!f.find('Copy API Key').disabled)
  }
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }])
})

test('failed clipboard writes require explicit reveal and clear on timeout, hide, collapse or disable', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  clipboard(ctx, async () => { throw new Error('denied') })
  const f = fixture(ctx, ({ body }) => Response.json({ ...snapshot,
    image: body.action === 'image-key' ? { ...service, key: secret } : service,
  }))
  f.view()
  await settled()
  for (const hide of [() => ctx.mock.timers.tick(15000), () => f.click('Hide now'),
    () => f.panel().props.onToggle({ currentTarget: { open: false } }), () => f.view(true)]) {
    await f.click('Copy API Key')
    assert.ok(f.find(en['geminiWeb.image.blocked']))
    assert.ok(!JSON.stringify([...f.hooks.values()]).includes(secret))
    await f.click('Show API Key for 15 seconds')
    assert.ok(f.find(secret))
    assert.ok(f.find(en['geminiWeb.image.manual']))
    await hide()
    assert.ok(!JSON.stringify([...f.hooks.values()]).includes(secret))
  }
})

test('a key reply after closing or unmounting never touches the clipboard', async ctx => {
  let resolve
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  const f = fixture(ctx, ({ body }) => body.action === 'status' ? Response.json({ ...snapshot, image: service })
    : new Promise(done => { resolve = done }))
  f.view()
  await settled()
  for (const close of [() => f.panel().props.onToggle({ currentTarget: { open: false } }), f.unmount]) {
    const pending = f.click('Copy API Key')
    close()
    resolve(Response.json({ ...snapshot, image: { ...service, key: secret } }))
    await pending
    assert.deepEqual(copies, [])
    assert.ok(!JSON.stringify([...f.hooks.values()]).includes(secret))
  }
})

const colabService = { ...colabDefaults, enabled: true, profile: 'A', running: true }
const colabSecret = 'synthetic-colab-webhook-key'

test('colab settings validate bounds and require an enabled binding', () => {
  const build = changes => colabSettings(colabDefaults, { ...colabService, key: colabSecret, ...changes }, [account])
  for (const port of [1023, 65536, 1024.5, '']) assert.equal(build({ port }), null)
  for (const budgetUnits of [-1, 100001, 10.5, '']) assert.equal(build({ budgetUnits }), null)
  for (const staleMinutes of [0, 61, 1.5, '']) assert.equal(build({ staleMinutes }), null)
  for (const idleMinutes of [0, 121, 1.5, '']) assert.equal(build({ idleMinutes }), null)
  for (const trackerUrl of ['javascript:alert(1)', 'http://remote.example/x', 'ftp://127.0.0.1']) {
    assert.equal(build({ trackerUrl }), null)
  }
  assert.equal(build({ profile: 'B' }), null)
  assert.deepEqual(build({
    port: '17870', budgetUnits: '2000', staleMinutes: '5', idleMinutes: '15',
    autoDisconnect: true, trackerUrl: ' https://wandb.ai/team/proj ',
  }), {
    action: 'colab-settings', enabled: true, profile: 'A', port: 17870, budgetUnits: 2000,
    staleMinutes: 5, idleMinutes: 15, autoDisconnect: true, trackerUrl: 'https://wandb.ai/team/proj',
  })
  assert.equal(colabSettings(colabService, { ...colabService, enabled: false }, []).enabled, false)
})

test('Colab settings section isolates secrets, handles clipboard failures and saves independently', async ctx => {
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  const f = fixture(ctx, ({ body }) => Response.json({
    ...snapshot,
    colab: body.action === 'colab-key' ? { ...colabService, key: colabSecret } : colabService,
  }))
  f.view()
  await settled()
  const colabPanel = () => f.view().find(x => x.type === 'details' && x.children[0].children.includes(en['geminiWeb.colab.title']))
  assert.ok(!colabPanel().props.open)
  await f.click('Copy Colab Key')
  assert.deepEqual(copies, [colabSecret])
  assert.ok(f.find(en['geminiWeb.colab.copied']))
  assert.ok(!JSON.stringify([...f.hooks.values()]).includes(colabSecret))
  await f.click('Rotate Colab Key')
  await f.click('Confirm Colab rotation')
  assert.ok(f.find(en['geminiWeb.colab.rotated']))
  assert.deepEqual(f.calls.map(c => c.body), [{ action: 'status' }, { action: 'colab-key' }, { action: 'colab-rotate' }])

  const colabField = name => f.view().find(x => x.type === 'label' && x.children.includes(en[`geminiWeb.colab.${name}`]))?.children.at(-1)
  colabField('port').props.onChange({ target: { value: '18000' } })
  assert.ok(f.find(en['geminiWeb.colab.pendingChannel']))
  assert.ok(f.find('Copy Colab Key').disabled)
  assert.ok(f.find('Copy webhook URL').disabled)
  await f.click('Save Colab settings')
  assert.deepEqual(f.calls.at(-1).body, {
    action: 'colab-settings', enabled: true, profile: 'A', port: 18000, budgetUnits: 1000,
    staleMinutes: 3, idleMinutes: 10, autoDisconnect: false, trackerUrl: '',
  })
})

test('Colab workbench tab renders runs, alerts, diagnostic insertion and template generator', async ctx => {
  const inserted = []
  const copies = []
  clipboard(ctx, async value => copies.push(value))
  globalThis.document = { baseURI: 'https://example.invalid/desktop/' }
  ctx.after(() => { delete globalThis.document })

  const sampleColab = {
    ...colabService,
    computeUnits: 1620,
    unitsSource: 'browser',
    totalBurnRate: 7.5,
    estimatedHoursLeft: 216,
    lastSyncedAt: 1765000000000,
    trackerUrl: 'https://wandb.ai/demo/run',
    runs: [{
      id: 'run-a100', name: 'Qwen LoRA', source: 'webhook', status: 'crashed',
      startedAt: 1765000000000, updatedAt: 1765000600000, durationMinutes: 10, consumedUnits: 1.25,
      hardware: { gpu: 'A100', gpuUtil: 0, vramUsedMB: 38000, vramTotalMB: 40960, diskFreeGB: 4.2, burnRatePerHour: 7.5 },
      training: { epoch: 1, totalEpochs: 3, step: 42, totalSteps: 100, loss: null, lossHistory: [0.8, 0.4] },
      checkpoint: { path: '/content/drive/MyDrive/ckpt', savedAt: 1765000500000, driveMounted: true },
      traceback: 'Traceback (most recent call last):\nRuntimeError: CUDA out of memory',
    }],
    alerts: [{ code: 'IDLE_BURN', severity: 'error', runId: 'run-a100', runName: 'Qwen LoRA' }],
  }
  const calls = []
  ctx.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.action === 'colab-template') {
      return Response.json({ ...snapshot, colab: { ...sampleColab, template: { title: 'LoRA', code: 'print("ok")' } } })
    }
    return Response.json({ ...snapshot, colab: sampleColab })
  })

  const hooks = new Map()
  let id, index, elements, effects
  const prevNode = React.node
  const prevState = React.useState
  const prevRef = React.useRef
  const prevEffect = React.useEffect
  ctx.after(() => {
    React.node = prevNode
    React.useState = prevState
    React.useRef = prevRef
    React.useEffect = prevEffect
  })
  function renderTab(type, props) {
    const previous = [id, index]
    id = `${type.name}:${props.key ?? ''}`
    index = 0
    const res = type(props)
    ;[id, index] = previous
    return res
  }
  Object.assign(React, {
    node(type, props, ...children) {
      if (typeof type === 'function') return renderTab(type, props)
      const node = { type, props: props || {}, children: children.flat() }
      elements.push(node)
      return node
    },
    useState(initial) {
      const key = id + '/' + index++
      if (!hooks.has(key)) hooks.set(key, initial)
      return [hooks.get(key), v => hooks.set(key, typeof v === 'function' ? v(hooks.get(key)) : v)]
    },
    useRef(initial) { return React.useState({ current: initial })[0] },
    useEffect(start, [dep]) {
      const [effect] = React.useState({})
      if (!Object.hasOwn(effect, 'last') || effect.last !== dep) effects.push(() => {
        effect.stop?.()
        effect.last = dep
        effect.stop = start()
      })
    },
  })
  const ac = new AbortController()
  const t = (key, args) => en[key].replace(/\{(\w+)\}/g, (_, p) => args[p])
  const view = () => {
    elements = []
    effects = []
    renderTab(ColabWorkbenchTab, {
      useTabInfo: () => ({ tab: { visible: true, signal: ac.signal } }),
      t,
      useInput: sel => sel({ phase: 'plain' }),
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 0 }),
        insertText: text => { inserted.push(text); return true },
      },
    })
    effects.forEach(fn => fn())
    return elements
  }
  ctx.after(() => { for (const eff of hooks.values()) eff?.stop?.(); ac.abort() })
  const findBtn = label => view().find(x => x.children.includes(label))?.props

  view()
  await settled()
  const dump = JSON.stringify(view())
  assert.ok(dump.includes('1620 CU'))
  assert.ok(dump.includes('Qwen LoRA'))
  assert.ok(dump.includes('CUDA out of memory'))
  assert.ok(dump.includes(en['geminiWeb.colab.alert.IDLE_BURN']))

  await findBtn(en['geminiWeb.colab.sendDiagnostic']).onClick()
  assert.equal(inserted.length, 1)
  assert.match(inserted[0], /CUDA out of memory/)

  await findBtn(en['geminiWeb.colab.generateTemplate']).onClick()
  await findBtn(en['geminiWeb.colab.copyTemplate']).onClick()
  assert.deepEqual(copies, ['print("ok")'])
  assert.ok(calls.some(c => c.action === 'colab-template'))

  const colabInput = key => view().find(x => x.type === 'label' && x.children.includes(en[`geminiWeb.colab.${key}`]))?.children.at(-1)
  colabInput('runName').props.onChange({ target: { value: 'My Finetune' } })
  colabInput('gpu').props.onChange({ target: { value: 'A100' } })
  colabInput('packages').props.onChange({ target: { value: 'trl peft' } })
  await findBtn(en['geminiWeb.colab.launchButton']).onClick()
  const launchCall = calls.find(c => c.action === 'colab-launch')
  assert.deepEqual(launchCall, {
    action: 'colab-launch',
    name: 'My Finetune',
    gpu: 'A100',
    highRam: false,
    packages: 'trl peft',
    code: 'print("ok")',
    kind: 'lora',
    autoDisconnect: true,
    mountDrive: true,
    downloadOutput: false,
  })
  assert.ok(JSON.stringify(view()).includes(en['geminiWeb.colab.launchedNotice']))
  const attempt = { id: 'attempt', name: 'Test launch', status: 'blocked', blocker: 'terms',
    notebookUrl: 'https://colab.research.google.com/drive/demo?authuser=0#create=true', updatedAt: Date.now(),
    hardware: { gpu: 'T4', burnRatePerHour: 0 } }
  Object.assign(sampleColab, { runs: [attempt], launched: attempt, alerts: [], totalBurnRate: 0, estimatedHoursLeft: null })
  await findBtn(en['geminiWeb.colab.launchButton']).onClick()
  assert.ok(findBtn(en['geminiWeb.colab.block.terms']))
  assert.ok(findBtn(en['geminiWeb.colab.runStatus.blocked']))
  assert.equal(findBtn(en['geminiWeb.colab.openNotebook']).href, 'https://colab.research.google.com/drive/demo')
  for (const key of ['runStatus.running', 'disconnect', 'launchedNotice', 'idleNoBurn']) assert.equal(findBtn(en[`geminiWeb.colab.${key}`]), undefined)
  await findBtn(en['geminiWeb.colab.sendDiagnostic']).onClick()
  assert.match(inserted.at(-1), /Blocked by\*\*: terms/)
  assert.doesNotMatch(inserted.at(-1), /Consumed|CU\/h/)
  delete attempt.blocker
  await findBtn(en['geminiWeb.colab.recheck']).onClick()
  assert.deepEqual(calls.at(-1), { action: 'colab-sync', runId: 'attempt' })
  assert.ok(findBtn(en['geminiWeb.colab.blockCleared']))
  attempt.status = 'pending'
  attempt.notebookUrl = 'https://colab.research.google.com.evil.example/drive/demo'
  await findBtn(en['geminiWeb.colab.refresh']).onClick()
  assert.ok(findBtn(en['geminiWeb.colab.runStatus.pending']))
  assert.equal(findBtn(en['geminiWeb.colab.openNotebook']), undefined)
  assert.equal(findBtn(en['geminiWeb.colab.openColab']).href, 'https://colab.research.google.com/')
  sampleColab.alerts = [{ runId: attempt.id, runName: attempt.name, severity: 'warn', code: 'FIRST_HEARTBEAT_TIMEOUT' }]
  await findBtn(en['geminiWeb.colab.refresh']).onClick()
  assert.ok(findBtn(en['geminiWeb.colab.runStatus.unconfirmed']))
  attempt.status = 'running'
  sampleColab.alerts[0].code = 'HEARTBEAT_LOST'
  await findBtn(en['geminiWeb.colab.refresh']).onClick()
  assert.ok(findBtn(en['geminiWeb.colab.runStatus.stale']))
  assert.equal(findBtn(en['geminiWeb.colab.runStatus.running']), undefined)
})
