import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { captureClientFactory, clientModuleId, createProjectClientRuntime } from './client-runtime.js'

const bundle = (id, source = '') => `window.__ModuleLoader__.load({id: ${JSON.stringify(id)}, factory: function(require) { ${source} }})`
const delay = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve
  const promise = new Promise(complete => { resolve = complete })
  return { promise, resolve }
}

function fixture(request, makeLease) {
  const factories = new Map()
  const live = new Set()
  const adapter = { getSnapshot: () => selected, subscribe(fn) { callback = fn; return () => { callback = undefined } } }
  let selected
  let callback
  const errors = []
  const calls = []
  const window = { __ModuleLoader__: { load({ id, factory }) {
    assert(!factories.has(id))
    factories.set(id, factory)
  } } }
  const modules = { manifest: { modules: [] }, async import(id) {
    return factories.get(id)?.(specifier => factories.get(specifier)?.())
  }, invalidate: id => factories.delete(id) }
  const runtime = createProjectClientRuntime({ request(payload, signal) {
    calls.push(payload)
    return request(payload, signal)
  }, modules, browserWindow: window, selected: adapter,
  mount(plugin, owner) {
    live.add(owner.sessionId)
    return {
      ready: Promise.resolve(),
      withdraw: () => live.delete(owner.sessionId),
      dispose: async () => {},
      ...makeLease?.(plugin, owner),
    }
  }, logger: error => errors.push(error) })
  return { runtime, calls, live, factories, errors, select(sessionId) { selected = sessionId; callback?.() } }
}

const list = (workspaceId, status = 'ready', clients = ['panel']) => ({
  workspaceId, status, bundles: clients.map(id => ({ id: `bundle-${id}`, name: id, revision: `rev-${id}`,
    client: { platform: 'web', id, revision: `client-rev-${id}` } })),
})
const nativeSource = id => ({ source: bundle(id, 'return { apply() {} }') })

const entry = await build({
  entryPoints: [new URL('./client.js', import.meta.url).pathname.replace(/^\/(?=[A-Z]:\/)/i, '')],
  bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{ name: 'stub-react', setup(build) {
    build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'test' }))
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
      contents: 'export const createElement = (Component, props) => ({ Component, props }); export const useSyncExternalStore = () => null;',
    }))
  } }],
})
const { createSessionClientServices } = await import('data:text/javascript;base64,' + Buffer.from(entry.outputFiles[0].text).toString('base64'))

test('captures one native factory under the package id, without handing capture traffic to the page loader', () => {
  const window = { title: 'DSH', __ModuleLoader__: { load() { assert.fail('unexpected page registration') } } }
  const factory = captureClientFactory(bundle('@project/tools', 'return [globalThis.title, require("react")]'), '@project/tools', window)
  assert.deepEqual(factory(x => x), ['DSH', 'react'])
  assert.throws(() => captureClientFactory(bundle('other'), 'tools', window), /Unexpected native client registration/)
  assert.throws(() => captureClientFactory(bundle('tools') + ';' + bundle('tools'), 'tools', window), /Unexpected native client registration/)
  assert.throws(() => captureClientFactory('void 0', 'tools', window), /did not register/)
})

test('switching sessions aborts prior discovery, refuses stale replies, and tears down owned registrations immediately', async () => {
  const sourceA = deferred()
  const sourceB = deferred()
  let signalA
  const f = fixture((payload, signal) => {
    if (payload.action === 'list') return Promise.resolve(list(`w-${payload.sessionId}`))
    if (payload.sessionId === 'a') { signalA = signal; return sourceA.promise }
    return payload.sessionId === 'b' ? sourceB.promise : Promise.resolve(nativeSource(payload.clientId))
  })
  f.select('a')
  await delay()
  f.select('b')
  assert.equal(signalA.aborted, true)
  sourceB.resolve(nativeSource('panel'))
  await delay()
  assert.deepEqual([...f.live], ['b'])
  assert.equal(f.runtime.getSnapshot().workspaceId, 'w-b')
  sourceA.resolve(nativeSource('panel'))
  await delay()
  assert.deepEqual([...f.live], ['b'])
  f.select('c')
  assert.equal(f.live.size, 0)
  await delay()
  assert.deepEqual([...f.live], ['c'])
  assert.deepEqual([...f.factories.keys()], [clientModuleId('panel')])
  await f.runtime.dispose()
  assert.equal(f.live.size + f.factories.size, 0)
  assert.deepEqual(f.errors, [])
})

test('loads automatically and refresh acts only on the current session overview', async () => {
  let clients = ['panel']
  const f = fixture(async payload => payload.action !== 'source'
    ? list(`w-${payload.sessionId}`, 'ready', clients)
    : nativeSource(payload.clientId))
  try {
    f.select('a')
    await delay()
    const previous = f.runtime.getSnapshot()
    assert.equal(previous.status, 'ready')
    f.select('a')
    assert.deepEqual(f.calls.map(p => p.action), ['list', 'source'])
    assert.deepEqual([...f.live], ['a'])
    clients = []
    await f.runtime.refresh(previous)
    assert.equal(f.live.size, 0)
    assert.deepEqual(f.calls.map(p => p.action), ['list', 'source', 'reload'])
    f.select('b')
    const callCount = f.calls.length
    await f.runtime.refresh(previous)
    assert.equal(f.calls.length, callCount)
  } finally {
    await f.runtime.dispose()
  }
})

test('initializer and cleanup failures leave independent clients running', async () => {
  const f = fixture(async payload => payload.action === 'source'
    ? nativeSource(payload.clientId)
    : list(`w-${payload.sessionId}`, 'ready', payload.sessionId === 'a' ? ['broken', 'working'] : ['working']),
  (_plugin, owner) => owner.client.id === 'broken' ? {
    ready: Promise.reject(new Error('initializer failed')),
    withdraw: () => { throw new Error('withdraw failed') },
    dispose: async () => { throw new Error('dispose failed') },
  } : undefined)
  try {
    f.select('a')
    await delay()
    assert.equal(f.runtime.getSnapshot().status, 'ready')
    assert.deepEqual(f.runtime.getSnapshot().errors, [{ id: 'broken', message: 'initializer failed' }])
    assert.deepEqual([...f.factories.keys()], [clientModuleId('working')])
    assert.deepEqual(f.errors.map(error => error.message), ['withdraw failed', 'dispose failed'])
    f.select('b')
    await delay()
    assert.equal(f.runtime.getSnapshot().sessionId, 'b')
    assert.deepEqual(f.runtime.getSnapshot().errors, [])
  } finally {
    await f.runtime.dispose()
  }
})

test('cyclic clients are skipped without blocking an independent client', async () => {
  const f = fixture(async payload => {
    if (payload.action === 'source') return nativeSource(payload.clientId)
    const catalog = list('workspace', 'ready', ['left', 'right', 'independent'])
    catalog.bundles[0].client.inject = ['right']
    catalog.bundles[1].client.inject = ['left']
    return catalog
  })
  try {
    f.select('a')
    await delay()
    assert.deepEqual(f.runtime.getSnapshot().errors.map(error => error.id), ['left', 'right'])
    assert.deepEqual(f.calls.filter(call => call.action === 'source').map(call => call.clientId), ['independent'])
    assert.deepEqual([...f.factories.keys()], [clientModuleId('independent')])
  } finally {
    await f.runtime.dispose()
  }
})

test('native registrations use captured and visible Session ownership', () => {
  const registered = []
  const opened = []
  const disposed = []
  const children = []
  let active = true
  const service = createSessionClientServices({
    sidebarRightTabs: { get() {}, register(x) { registered.push(x); return () => disposed.push(x.kind) } },
    sidebarRight: {
      openTab: (...args) => opened.push(args),
      openResourceIn: (...args) => opened.push(args),
    },
    slots: {
      register(_options, Component) { children.push(Component); return () => disposed.push('slot') },
      inject(_slot, callback) {
        assert.equal(Object.prototype.toString.call(callback), '[object GeneratorFunction]')
        const cleanups = [...callback()]
        return () => cleanups.forEach(cleanup => cleanup())
      },
    },
  }, { sessionId: 'own', active: () => active })
  const definition = { id: 'id', kind: 'kind', canOpen: address => address.includes('ok') }
  const Component = () => {}
  const slot = 'sidebar.right.pane.tab'
  service.sidebarRightTabs.register(definition)
  service.slots.inject(slot, function* () { yield service.slots.register({ name: slot }, Component) })
  assert.equal(children[0]({ sessionId: 'own' }).Component, Component)
  assert.equal(children[0]({ sessionId: 'other' }), null)
  assert.equal(registered[0].canOpen('dsh-resource://file/session/own/ok'), true)
  assert.equal(registered[0].canOpen('dsh-resource://file/session/other/ok'), false)
  service.sidebarRight.openTab('kind')
  assert.throws(() => service.sidebarRight.openResourceIn('other', 'resource'), /no longer active/)
  active = false
  assert.equal(children[0]({ sessionId: 'own' }), null)
  assert.throws(() => service.sidebarRight.openTab('kind'), /no longer active/)
  service.withdraw()
  service.withdraw()
  assert.deepEqual(disposed, ['slot', 'kind'])
  assert.deepEqual(opened, [['kind']])
})
