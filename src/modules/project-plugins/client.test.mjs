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
    build.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom', namespace: 'test-dom' }))
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
      contents: [
        'export const createElement = (Component, props, ...children) => ({ Component, props, children });',
        'export const useSyncExternalStore = () => null;',
        'export const useState = init => [typeof init === "function" ? init() : init, () => {}];',
        'export const useEffect = () => {};',
        'export const useRef = value => ({ current: value });',
      ].join('\n'),
    }))
    build.onLoad({ filter: /.*/, namespace: 'test-dom' }, () => ({
      contents: 'export const createPortal = (node, container) => ({ node, container });',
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

test('expanded slots, toolview protection, foreground root slots, chain select, locale and projectPlugin bridge', async () => {
  const registered = []
  const disposed = []
  const calls = []
  let active = true
  const controller = new AbortController()
  const owner = {
    sessionId: 'sess-1',
    active: () => active,
    signal: controller.signal,
    client: { id: '@project/ui', bundleId: '0123456789abcdef01234567', bundleRevision: 'a'.repeat(64) },
  }
  const service = createSessionClientServices({
    sidebarRightTabs: { get() {}, register: () => () => {} },
    sidebarRight: {},
    locale: {
      register(ns, dicts) {
        registered.push(['locale', ns, dicts])
        return () => disposed.push(`locale:${ns}`)
      },
    },
    slots: {
      inject(slot, callback) {
        const cleanup = callback()
        return () => cleanup?.()
      },
      register(options, Component) {
        registered.push(['slot', options, Component])
        return () => disposed.push(`slot:${options.name}`)
      },
    },
  }, owner, {
    async request(payload, signal) {
      calls.push({ payload, aborted: signal?.aborted })
      if (payload.action === 'call') return { ok: true, result: { echo: payload.params } }
      if (payload.action === 'asset') {
        if (payload.path.endsWith('.png')) return { mimeType: 'image/png', encoding: 'base64', data: 'iVBORw0KGgo=' }
        return { mimeType: 'image/svg+xml', encoding: 'utf8', data: '<svg></svg>' }
      }
      throw new Error('unexpected')
    },
  })

  const HeaderComp = () => null
  const DockComp = () => null
  const ToolComp = () => null
  const OverlayComp = () => null
  const PlaceholderComp = () => null

  service.slots.register({ name: 'conversation.session.header.actions', id: 'p-header' }, HeaderComp)
  service.slots.register({ name: 'conversation.composer.dock', id: 'p-dock' }, DockComp)
  service.slots.register({ name: 'tool.call.toolview', key: 'project_custom_tool' }, ToolComp)
  assert.throws(
    () => service.slots.register({ name: 'tool.call.toolview', key: 'bash' }, ToolComp),
    /cannot override built-in tool view/,
  )
  assert.throws(
    () => service.slots.inject('settings.section', () => () => {}),
    /cannot inject settings\.section/,
  )
  service.slots.register({ name: 'shell.overlay', id: 'p-overlay' }, OverlayComp)
  service.slots.register({
    name: 'conversation.input.placeholder',
    select: props => props.marker ? 'picked' : null,
  }, PlaceholderComp)

  const overlayEntry = registered.find(item => item[0] === 'slot' && item[1].name === 'shell.overlay')
  assert.equal(overlayEntry[2]({}).props.sessionId, 'sess-1')
  const placeholderEntry = registered.find(item => item[0] === 'slot' && item[1].name === 'conversation.input.placeholder')
  assert.equal(placeholderEntry[1].select({ sessionId: 'sess-1', marker: true }), 'picked')
  assert.equal(placeholderEntry[1].select({ sessionId: 'other', marker: true }), null)

  service.locale.register('projNs', { zh: { ok: '好' } })
  assert.deepEqual(await service.projectPlugin.call('ping', { n: 1 }), { echo: { n: 1 } })
  assert.equal(await service.projectPlugin.assetUrl('icon.svg'), 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E')
  assert.equal(await service.projectPlugin.assetUrl('logo.png'), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(calls.length, 3)

  active = false
  assert.equal(overlayEntry[2]({}), null)
  assert.equal(placeholderEntry[1].select({ sessionId: 'sess-1', marker: true }), null)
  assert.throws(() => service.projectPlugin.call('ping'), /no longer active/)
  await service.withdraw()
  assert.ok(disposed.includes('locale:projNs'))
  assert.ok(disposed.includes('slot:shell.overlay'))
})

test('disabled bundles stay in snapshot without loading client code and toggle reloads the session', async () => {
  let enabled = false
  const f = fixture(async payload => {
    if (payload.action === 'toggle') {
      enabled = payload.enabled
      return {
        workspaceId: 'w1', status: 'ready', stateRev: enabled ? 'rev-on' : 'rev-off',
        bundles: [{ id: 'bundle-panel', name: 'panel', revision: 'rev-1', enabled, client: { platform: 'web', id: 'panel', revision: 'c1' } }],
      }
    }
    if (payload.action === 'source') return nativeSource(payload.clientId)
    return {
      workspaceId: 'w1', status: 'ready', stateRev: enabled ? 'rev-on' : 'rev-off',
      bundles: [{ id: 'bundle-panel', name: 'panel', revision: 'rev-1', enabled, client: { platform: 'web', id: 'panel', revision: 'c1' } }],
    }
  })
  try {
    f.select('a')
    await delay()
    assert.equal(f.runtime.getSnapshot().bundles.length, 1)
    assert.equal(f.runtime.getSnapshot().bundles[0].enabled, false)
    assert.equal(f.live.size, 0)
    await f.runtime.toggle('bundle-panel', true)
    await delay()
    assert.equal(f.runtime.getSnapshot().bundles[0].enabled, true)
    assert.deepEqual([...f.live], ['a'])
    assert.ok(f.calls.some(call => call.action === 'toggle' && call.bundleId === 'bundle-panel' && call.enabled === true))
  } finally {
    await f.runtime.dispose()
  }
})

test('autoWatch triggers a client reload when watch reports a new stateRev', async () => {
  let stateRev = 'rev-1'
  const watchReply = deferred()
  const calls = []
  const factories = new Map()
  const adapter = { getSnapshot: () => selected, subscribe(fn) { callback = fn; return () => { callback = undefined } } }
  let selected = 'a'
  let callback
  const window = { __ModuleLoader__: { load({ id, factory }) { factories.set(id, factory) } } }
  const modules = { manifest: { modules: [] }, async import(id) { return factories.get(id)?.(() => {}) }, invalidate: id => factories.delete(id) }
  const runtime = createProjectClientRuntime({
    autoWatch: true,
    request(payload) {
      calls.push(payload)
      if (payload.action === 'watch') {
        if (payload.since === 'rev-1') return watchReply.promise
        return new Promise(() => {})
      }
      if (payload.action === 'source') return Promise.resolve(nativeSource(payload.clientId))
      return Promise.resolve({
        workspaceId: 'w1', status: 'ready', stateRev,
        bundles: [{ id: 'b1', name: 'panel', revision: stateRev, enabled: true, client: { platform: 'web', id: 'panel', revision: stateRev } }],
      })
    },
    modules, browserWindow: window, selected: adapter,
    mount: () => ({ ready: Promise.resolve(), withdraw() {}, async dispose() {} }),
    logger() {},
  })
  try {
    await delay()
    assert.equal(runtime.getSnapshot().stateRev, 'rev-1')
    assert.ok(calls.some(call => call.action === 'watch' && call.since === 'rev-1'))
    stateRev = 'rev-2'
    watchReply.resolve({ changed: true, stateRev: 'rev-2' })
    await delay()
    await delay()
    assert.equal(runtime.getSnapshot().stateRev, 'rev-2')
  } finally {
    await runtime.dispose()
  }
})

test('projectPlugin.on receives live autoWatch events without remounting and cleans up on withdraw', async () => {
  const eventReply = deferred()
  let mountCount = 0
  let onEventHook
  const received = []
  const factories = new Map()
  const adapter = { getSnapshot: () => 'a', subscribe: () => () => {} }
  const window = { __ModuleLoader__: { load({ id, factory }) { factories.set(id, factory) } } }
  const modules = { manifest: { modules: [] }, async import(id) { return factories.get(id)?.(() => {}) }, invalidate: id => factories.delete(id) }
  const runtime = createProjectClientRuntime({
    autoWatch: true,
    request(payload) {
      if (payload.action === 'watch') {
        if (payload.eventSeq === 0) return eventReply.promise
        return new Promise(() => {})
      }
      if (payload.action === 'source') return Promise.resolve(nativeSource(payload.clientId))
      return Promise.resolve({
        workspaceId: 'w1', status: 'ready', stateRev: 'rev-1', eventSeq: 0,
        bundles: [{ id: 'b1', name: 'panel', revision: 'rev-1', enabled: true, client: { platform: 'web', id: 'panel', revision: 'rev-1' } }],
      })
    },
    modules, browserWindow: window, selected: adapter,
    mount: (_plugin, owner) => {
      mountCount += 1
      onEventHook = owner.onEvent
      onEventHook('tick', data => received.push(data))
      return { ready: Promise.resolve(), withdraw() {}, async dispose() {} }
    },
    logger() {},
  })
  try {
    await delay()
    assert.equal(mountCount, 1)
    eventReply.resolve({
      changed: false, stateRev: 'rev-1', eventSeq: 1,
      events: [{ seq: 1, bundleId: 'b1', event: 'tick', data: { step: 7 } }],
    })
    await delay()
    await delay()
    assert.equal(mountCount, 1)
    assert.deepEqual(received, [{ step: 7 }])
  } finally {
    await runtime.dispose()
  }
})

test('expanded session-scoped Client services filter by session, block global theme edits, and withdraw cleanly', async () => {
  const disposed = []
  let active = true
  let shortcutCmd
  let menuContribution
  const owner = {
    sessionId: 'sess-a',
    active: () => active,
    signal: new AbortController().signal,
    client: { id: '@project/ext', bundleId: '0123456789abcdef01234567', bundleRevision: 'a'.repeat(64) },
    onEvent: (_event, _fn) => () => disposed.push('event'),
  }
  const services = createSessionClientServices({
    sidebarRightTabs: { get() {}, register: () => () => {} },
    sidebarRight: {},
    slots: { inject: () => () => {}, register: () => () => disposed.push('slot') },
    shortcuts: { register(cmd) { shortcutCmd = cmd; return () => disposed.push('shortcut') } },
    contextMenus: { register(contrib) { menuContribution = contrib; return () => disposed.push('menu') }, notify() {} },
    theme: {
      overrideTokens(source, tokens) {
        assert.match(source, /^alps-project:@project\/ext:/)
        assert.deepEqual(tokens, { '--x': '1' })
        return () => disposed.push('theme')
      },
      register: () => () => disposed.push('theme-def'),
      setTheme() { assert.fail('must not invoke global setTheme') },
      setFontSize() { assert.fail('must not invoke global setFontSize') },
    },
    layout: { openRightbar: v => v, closeRightbar() {}, toggleSidebar() {}, selectPanel() {} },
    uiConversation: {
      events: { register: () => () => disposed.push('conv-event') },
      views: { register: () => () => disposed.push('conv-view') },
      binding: () => 'bound',
    },
  }, owner)

  services.slots.register({ name: 'contextMenu.icon', key: 'custom-icon' }, () => null)
  services.shortcuts.register({ id: 'cmd', resolve: () => ({ status: 'handled', run() {} }) })
  services.contextMenus.register({ id: 'm', target: 'tab', resolve: target => [{ id: target.sessionId }] })
  services.theme.overrideTokens('accent', { '--x': '1' })
  assert.throws(() => services.theme.setTheme('dark'), /cannot change global theme/)
  assert.throws(() => services.theme.setFontSize('ui', 14), /cannot change global font/)
  assert.equal(services.layout.openRightbar(true, false), true)
  services.uiConversation.events.register({})
  services.uiConversation.views.register({})
  assert.equal(services.uiConversation.binding(), 'bound')
  services.projectPlugin.on('ping', () => {})

  assert.deepEqual(menuContribution.resolve({ sessionId: 'sess-a' }), [{ id: 'sess-a' }])
  assert.deepEqual(menuContribution.resolve({ sessionId: 'sess-b' }), [])
  assert.equal(shortcutCmd.resolve({}).status, 'handled')

  active = false
  assert.deepEqual(menuContribution.resolve({ sessionId: 'sess-a' }), [])
  assert.equal(shortcutCmd.resolve({}).status, 'blocked')

  await services.withdraw()
  for (const item of ['slot', 'shortcut', 'menu', 'theme', 'conv-event', 'conv-view', 'event']) {
    assert.ok(disposed.includes(item), `expected ${item} to be disposed`)
  }
})

test('same-workspace session switch reuses cached client source and reload bypasses cache', async () => {
  const f = fixture(async payload => payload.action === 'source'
    ? nativeSource(payload.clientId)
    : list('w-shared', 'ready', ['panel']))
  try {
    f.select('s1')
    await delay()
    assert.equal(f.calls.filter(call => call.action === 'source').length, 1)

    f.select('s2')
    await delay()
    assert.equal(f.calls.filter(call => call.action === 'source').length, 1)
    assert.deepEqual([...f.live], ['s2'])

    await f.runtime.refresh(f.runtime.getSnapshot())
    assert.equal(f.calls.filter(call => call.action === 'source').length, 2)
  } finally {
    await f.runtime.dispose()
  }
})
