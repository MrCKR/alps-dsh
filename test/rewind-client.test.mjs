import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const upstream = path.join(root, 'third-party/rewind/src/client/index.jsx')
const primitives = path.join(root, 'src/modules/rewind/primitives.jsx')

// No Harness Client module or React package is loaded by this test. Browser
// externals are tiny element/hook fixtures; the real pinned upstream is bundled.
const react = {
  createElement(type, props, ...children) { return { type, props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } } },
  isValidElement: value => !!value?.type,
  cloneElement: (value, props) => ({ ...value, props: { ...value.props, ...props } }),
  useId: () => 'rewind-test-title',
  useRef: current => ({ current }),
  useLayoutEffect() {},
}
const compiled = await build({
  entryPoints: [path.join(root, 'src/modules/rewind/client.js'), primitives],
  outdir: 'unused-test-output', bundle: true, write: false,
  format: 'cjs', platform: 'browser', target: 'es2022', treeShaking: true, charset: 'utf8',
  external: ['react', 'react-dom'], loader: { '.css': 'text' },
  alias: { '@rewind-upstream/client': upstream, '@deepseek-ai/dsh-client-ui-primitives': primitives },
  plugins: [{ name: 'unused-upstream-shared-lease', setup(builder) {
    // install() does not use upstream's root lease. Avoid resolving its unused
    // Cordis dependency, and ensure it cannot survive in the emitted client.
    builder.onResolve({ filter: /^@deepseek-ai\/cordis$/ }, args => ({ path: args.path, external: true, sideEffects: false }))
  } }],
})
function evaluate(output, globals = {}, reactModule = react) {
  const module = { exports: {} }
  const require = name => {
    if (name === 'react') return reactModule
    if (name === 'react-dom') return { createPortal: (element, target) => ({ element, target }) }
    throw Error(`Unexpected runtime import: ${name}`)
  }
  vm.runInNewContext(output.text, { module, exports: module.exports, require, ...globals })
  return module.exports
}
const clientOutput = compiled.outputFiles.find(file => file.path.endsWith('client.js'))
const primitivesOutput = compiled.outputFiles.find(file => file.path.endsWith('primitives.js'))

function contextFixture() {
  const effects = [], declarations = new Map(), live = new Map()
  const styles = new Set()
  const document = {
    createElement: () => { const style = { dataset: {}, remove: () => styles.delete(style) }; return style },
    head: { append: style => styles.add(style) },
  }
  const slots = {
    register(options, component) {
      assert.equal(this, slots)
      const entry = { options, component }; live.set(options.name, entry)
      return () => live.delete(options.name)
    },
    inject(name, setup) {
      assert.equal(this, slots)
      const entry = { setup, cleanup: undefined }; declarations.set(name, entry)
      const dispose = () => { entry.cleanup?.(); entry.cleanup = undefined; declarations.delete(name) }
      effects.push(dispose); return dispose
    },
  }
  const ctx = {
    slots, sessions: {}, conversation: {},
    effect(setup) { assert.equal(this, ctx); const off = setup(); effects.push(off); return off },
    inject(services, setup) { assert.equal(this, ctx); assert.deepEqual(Array.from(services), ['commandUi']); effects.push(() => {}); return () => {} },
  }
  return { ctx, live, declarations, styles, document,
    declare(name) { const item = declarations.get(name); item.cleanup = item.setup() },
    collapse(name) { const item = declarations.get(name); item.cleanup?.(); item.cleanup = undefined },
    dispose() { for (const off of effects.reverse()) off?.() },
  }
}

test('bundles the real pinned install with only browser React externals', () => {
  for (const file of compiled.outputFiles) {
    assert.doesNotMatch(file.text, /require\(["']@deepseek-ai\//)
    assert.doesNotMatch(file.text, /acquireShared|dsh-rewind-plus\.client\.v1/)
  }
  assert.match(clientOutput.text, /\/api\/my-dsh-rewind\//)
  assert.doesNotMatch(clientOutput.text, /\/api\/dsh-rewind\/|plugin:dsh-rewind-plus\/commit/)
  assert.match(clientOutput.text, /developer\/message/)
  assert.match(clientOutput.text, /rewindRecord/)
  assert.match(clientOutput.text, /undo-preview/)
  assert.match(clientOutput.text, /确认撤回/)
})

test('adapts only header registration and preserves bound service methods', () => {
  const f = contextFixture(), { createInstallContext, HEADER_ACTIONS } = evaluate(clientOutput)
  const adapter = createInstallContext(f.ctx), Component = () => null
  assert.equal(adapter.sessions, f.ctx.sessions)
  adapter.slots.register({ name: HEADER_ACTIONS, id: 'controls' }, Component)
  assert.equal(f.live.size, 0)
  f.declare(HEADER_ACTIONS)
  assert.equal(f.live.get(HEADER_ACTIONS).component, Component)
  f.collapse(HEADER_ACTIONS)
  assert.equal(f.live.size, 0)
  f.declare(HEADER_ACTIONS)
  assert.equal(f.live.size, 1)
  adapter.slots.register({ name: 'other' }, Component)
  assert.equal(f.live.size, 2)
  f.dispose()
  assert.equal(f.live.has(HEADER_ACTIONS), false)
})

test('actual install defers four slot owners and cleans styles and header on unload', () => {
  const f = contextFixture(), client = evaluate(clientOutput, { document: f.document })
  client.apply(f.ctx)
  assert.equal(f.styles.size, 1)
  const [stylesheet] = f.styles
  const backdrop = stylesheet.textContent.match(/\.my-dsh-rewind-backdrop\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(backdrop, /background:\s*transparent\s*;/)
  assert.deepEqual([...f.declarations.keys()], ['conversation.view', 'conversation.composer.dock', 'conversation.chat.flow', client.HEADER_ACTIONS])
  assert.equal(f.live.size, 0)
  f.declare(client.HEADER_ACTIONS)
  assert.equal(f.live.get(client.HEADER_ACTIONS).options.id, 'my-dsh-rewind-controls')
  f.dispose()
  assert.equal(f.styles.size, 0)
  assert.equal(f.declarations.size, 0)
  assert.equal(f.live.size, 0)
})

test('empty developer commit controls refresh, reject unrelated records and cancel pending work on unmount', () => {
  const f = contextFixture(), effects = [], timers = new Map(), calls = []
  let entries = [], notify, unsubscribed = false, nextTimer = 0
  const source = {
    getSnapshot: () => ({ entries }),
    subscribe(listener) { notify = listener; return () => { unsubscribed = true } },
  }
  f.ctx.sessions.binding = () => ({ eventSource: source })
  const hooks = { ...react,
    useState: initial => [initial, () => {}],
    useEffect: setup => effects.push(setup),
    useMemo: compute => compute(),
    useSyncExternalStore: (_, getSnapshot) => getSnapshot(),
  }
  const client = evaluate(clientOutput, {
    document: f.document,
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({ revision: calls.length, hiddenRanges: [] }) } },
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id },
    clearTimeout: id => timers.delete(id),
  }, hooks)
  client.apply(f.ctx)
  f.declare(client.HEADER_ACTIONS)
  const registered = f.live.get(client.HEADER_ACTIONS).component
  const props = { sessionId: 'isolated-fixture', useChat: selector => selector({ nodes: new Map() }) }
  const controls = registered(props)
  controls.type(controls.props)
  // Only mount the real event subscription effect; other effects include the
  // upstream DOM observer and command handler and are outside this fixture.
  const off = effects[1]()
  assert.deepEqual(calls, ['/api/my-dsh-rewind/state'])
  const push = (type, source) => {
    entries.push({ event: { seq: entries.length + 1, type, data: { message: { content: [], source } } } })
    notify()
  }
  push('developer/message', { kind: 'other-plugin', rewindRecord: { type: 'commit' } })
  push('developer/message', { kind: 'my-dsh-rewind', rewindRecord: { type: 'plan' } })
  push('assistant/message', { kind: 'my-dsh-rewind', rewindRecord: { type: 'commit' } })
  assert.equal(timers.size, 0)
  push('developer/message', { kind: 'my-dsh-rewind', rewindRecord: { type: 'commit' } })
  assert.equal(timers.size, 1)
  const [id, refresh] = [...timers][0]; timers.delete(id); refresh()
  assert.equal(calls.length, 2)
  push('developer/message', { kind: 'my-dsh-rewind', rewindRecord: { type: 'commit' } })
  assert.equal(timers.size, 1)
  off()
  assert.equal(unsubscribed, true)
  assert.equal(timers.size, 0)
  assert.equal(calls.length, 2)
  f.dispose()
})

function focusFixture(count = 2) {
  const listeners = new Map()
  const doc = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) }
  const makeNode = () => ({ isConnected: true, hidden: false, getAttribute: () => null, getClientRects: () => [1], focus() { doc.activeElement = this } })
  const trigger = makeNode(), nodes = Array.from({ length: count }, makeNode), dialog = makeNode()
  dialog.querySelectorAll = () => nodes
  dialog.contains = node => node === dialog || nodes.includes(node)
  doc.activeElement = trigger
  return { doc, trigger, nodes, dialog, listeners,
    key(key, shiftKey = false) {
      const event = { key, shiftKey, prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
      listeners.get('keydown')?.(event); return event
    },
  }
}

test('modal focus traps Tab, handles Escape and restores focus with idempotent cleanup', () => {
  const { manageModalFocus } = evaluate(primitivesOutput), f = focusFixture()
  let closed = 0
  const dispose = manageModalFocus(f.dialog, () => closed++, f.doc)
  assert.equal(f.doc.activeElement, f.nodes[0])
  assert.equal(f.key('Tab', true).prevented, true)
  assert.equal(f.doc.activeElement, f.nodes[1])
  assert.equal(f.key('Tab').prevented, true)
  assert.equal(f.doc.activeElement, f.nodes[0])
  const escape = f.key('Escape')
  assert.equal(closed, 1); assert.equal(escape.prevented, true); assert.equal(escape.stopped, true)
  f.doc.activeElement = f.trigger
  f.listeners.get('focusin')({ target: f.trigger })
  assert.equal(f.doc.activeElement, f.nodes[0])
  dispose(); dispose()
  assert.equal(f.doc.activeElement, f.trigger)
  assert.equal(f.listeners.size, 0)
})

test('empty modal keeps focus in its dialog and ignores a detached return target', () => {
  const { manageModalFocus } = evaluate(primitivesOutput), f = focusFixture(0)
  const dispose = manageModalFocus(f.dialog, () => {}, f.doc)
  assert.equal(f.doc.activeElement, f.dialog)
  assert.equal(f.key('Tab').prevented, true)
  f.trigger.isConnected = false
  dispose()
  assert.equal(f.doc.activeElement, f.dialog)
})

test('local controls preserve upstream button props, tooltip label and dialog semantics', () => {
  const document = { body: {} }
  const { Button, Tooltip, Modal } = evaluate(primitivesOutput, { document })
  const onClick = () => {}, button = Button({ size: 'sm', variant: 'primary', disabled: true, children: '确认', onClick })
  assert.equal(button.type, 'button'); assert.equal(button.props.type, 'button')
  assert.equal(button.props.disabled, true); assert.equal(button.props.onClick, onClick)
  assert.equal(button.props.children, '确认'); assert.equal(button.props.size, undefined)
  assert.match(button.props.className, /--sm/); assert.match(button.props.className, /--primary/)
  assert.equal(Tooltip({ label: '撤回', children: button }).props.title, '撤回')
  assert.equal(Modal({ open: false }), null)
  const portal = Modal({ open: true, title: '撤回确认', closeLabel: '取消', onClose: onClick, children: '内容' })
  assert.equal(portal.target, document.body)
  const section = portal.element.props.children
  assert.equal(section.props.role, 'dialog'); assert.equal(section.props['aria-modal'], 'true')
  assert.equal(section.props['aria-labelledby'], 'rewind-test-title')
  assert.equal(section.props.children[0].props.children[0].props.id, 'rewind-test-title')
})

test('slot wrappers pass through unchanged without hidden ranges and Controls observer stays scoped to conversation content', () => {
  const f = contextFixture(), effects = [], observed = [], cancelled = [], rafs = new Map()
  let nextRaf = 0, mutationCallback, disconnected = false
  const originalWrapper = { entries: [{ kind: 'node', key: 'n1' }], useChatGroup: () => null, useProjection: () => null, useChat: selector => selector({ nodes: new Map() }) }
  const assistantRow = { matches: () => false }
  const contentRoot = { nodeType: 1, matches: () => false }
  const sessionRoot = { dataset: { conversationSession: 'isolated-fixture' }, querySelectorAll: () => [] }
  f.document.body = { nodeType: 1 }
  f.document.querySelectorAll = selector => {
    if (selector === '[data-conversation-content]') return [contentRoot]
    if (selector === '[data-conversation-session]') return [sessionRoot]
    return []
  }
  const viewEntries = [{ options: { name: 'conversation.view', id: 'orig' }, component: () => null }]
  const flowEntries = [{ options: { name: 'conversation.chat.flow', id: 'orig' }, component: () => null }]
  const bySlot = new Map([['conversation.view', viewEntries], ['conversation.chat.flow', flowEntries]])
  f.ctx.slots.entries = name => bySlot.get(name) ?? []
  f.ctx.slots.entriesOfSlot = name => f.ctx.slots.entries(name)
  f.ctx.slots.subscribe = () => () => {}
  f.ctx.sessions.binding = () => ({ eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} } })
  const hooks = { ...react,
    useState: initial => [initial, () => {}],
    useEffect: setup => effects.push(setup),
    useMemo: compute => compute(),
    useSyncExternalStore: (_, getSnapshot) => getSnapshot(),
  }
  const client = evaluate(clientOutput, {
    document: f.document,
    MutationObserver: class {
      constructor(cb) { mutationCallback = cb }
      observe(target, opts) { observed.push({ target, opts }) }
      disconnect() { disconnected = true }
    },
    requestAnimationFrame: cb => { const id = ++nextRaf; rafs.set(id, cb); return id },
    cancelAnimationFrame: id => { cancelled.push(id); rafs.delete(id) },
    setTimeout: () => 0,
    clearTimeout: () => {},
  }, hooks)
  client.apply(f.ctx)
  f.declare('conversation.view')
  f.declare('conversation.chat.flow')
  f.declare(client.HEADER_ACTIONS)

  const viewEntry = f.ctx.slots.entries('conversation.view')[0]
  const flowEntry = f.ctx.slots.entries('conversation.chat.flow')[0]
  const wrappedView = viewEntry.component({ sessionId: 'isolated-fixture', useProjection: originalWrapper.useProjection, useChat: originalWrapper.useChat })
  const viewResult = wrappedView.type(wrappedView.props)
  assert.equal(viewResult.props.useProjection, originalWrapper.useProjection)
  assert.equal(viewResult.props.useChat, originalWrapper.useChat)
  const wrappedFlow = flowEntry.component({ sessionId: 'isolated-fixture', entries: originalWrapper.entries, useChatGroup: originalWrapper.useChatGroup, useChat: originalWrapper.useChat })
  const flowResult = wrappedFlow.type(wrappedFlow.props)
  assert.equal(flowResult.props.entries, originalWrapper.entries)
  assert.equal(flowResult.props.useChatGroup, originalWrapper.useChatGroup)

  const registered = f.live.get(client.HEADER_ACTIONS).component
  const controls = registered({ sessionId: 'isolated-fixture', useChat: selector => selector({ nodes: new Map() }) })
  controls.type(controls.props)
  const off = effects[2]()
  assert.equal(observed.length, 1)
  assert.equal(observed[0].target, contentRoot)
  assert.deepEqual([...observed[0].opts.attributeFilter], ['data-conversation-session'])
  assert.equal(rafs.size, 1)
  const [[firstRaf, runFirstRaf]] = [...rafs]
  runFirstRaf(); rafs.delete(firstRaf)
  assert.equal(rafs.size, 0)

  let queried = false
  mutationCallback([{
    type: 'childList',
    target: { nodeType: 1, matches: () => false, closest: () => assistantRow },
    addedNodes: [{ nodeType: 1, matches: () => false, querySelector: () => { queried = true; return null } }],
    removedNodes: [],
  }])
  assert.equal(queried, false)
  assert.equal(rafs.size, 0)

  mutationCallback([{ type: 'attributes', target: sessionRoot, addedNodes: [], removedNodes: [] }])
  assert.equal(rafs.size, 1)
  const [[pendingRaf]] = [...rafs]
  off()
  assert.deepEqual(cancelled, [pendingRaf])
  assert.equal(disconnected, true)
  f.dispose()
})
