import test from 'node:test'
import assert from 'node:assert/strict'
import { forest, arrange, branchStatus, familyFrames, treeIndent } from './tree-model.js'
import { createTreeClient } from './tree-client.js'
import { bindSort, createSidebarAdapter, nativeRow } from './sidebar-adapter.js'

const ids = ['root', 'a', 'b', 'nested', 'other']
const edges = [
  { id: 'b', source: 'root', order: 2 }, { id: 'a', source: 'root', order: 1 },
  { id: 'nested', source: 'a', order: 3 },
]
function fixture() {
  return {
    sessions: Object.fromEntries(ids.map(id => [id, { id, title: id, retainedBy: {} }])),
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ids }], archivedSessionIds: [] },
    statuses: new Map([['nested', { pendingInteraction: 'approval' }], ['b', { running: true }]]),
    edges, views: new Map(), expand: true, selected: 'nested',
  }
}
const shown = (native, model) => arrange(native, forest(model)).filter(row => !row.hidden).map(row => row.id)

test('indent depends on depth only, including a leaf next to a parent and a paginated row', () => {
  const nodes = forest(fixture())
  const rows = arrange(['nested'], nodes)
  assert.deepEqual(rows.map(({ node }) => treeIndent(node.depth)), ['0px', '8px', '16px', '8px'])
})

test('family frames follow visible rows across pagination and shrink after folding', () => {
  const model = fixture()
  const frames = () => familyFrames(arrange(['nested', 'other'], forest(model)))
  const expanded = frames()
  assert.deepEqual([...expanded.keys()], ['root', 'a', 'nested', 'b'])
  const { tone } = expanded.get('root')
  assert.deepEqual(expanded.get('root'), { tone, start: true, end: false })
  assert.deepEqual(expanded.get('b'), { tone, start: false, end: true })
  model.views.set('root', { collapsed: true })
  assert.deepEqual([...frames()], [['root', { tone, start: true, end: true }]])
})

test('arrow hints count busy descendants whether the group is expanded or collapsed', () => {
  const data = fixture()
  const mark = (id, settings) => {
    const { running, total } = branchStatus(forest(data).get(id), { status: true, count: true, ...settings })
    return { running, total }
  }
  assert.deepEqual(mark('root'), { running: 1, total: 3 })
  assert.deepEqual(mark('b'), { running: 0, total: 0 })
  data.views.set('root', { collapsed: true })
  data.statuses.set('root', { running: true })
  assert.deepEqual(mark('root'), { running: 1, total: 3 })
  assert.deepEqual(mark('root', { status: false }), { running: 0, total: 3 })
  assert.deepEqual(mark('root', { count: false }), { running: 1, total: 0 })
  data.statuses.set('root', { completionUnread: true })
  assert.equal(forest(data).get('root').unread, true)
  assert.equal(mark('root').running, 1)
  data.statuses.set('b', { running: false, completionUnread: true })
  assert.deepEqual(mark('root'), { running: 0, total: 3 })
  data.statuses.set('nested', { running: true, pendingInteraction: 'approval' })
  assert.equal(mark('root').running, 0)
  data.statuses.set('nested', { running: true })
  assert.equal(mark('a').running, 1)
  assert.equal(mark('root').running, 1)
  data.views.set('a', { collapsed: true })
  data.statuses.set('a', { running: true })
  assert.deepEqual(mark('a'), { running: 1, total: 1 })
  assert.deepEqual(mark('root'), { running: 2, total: 3 })
  data.views.set('nested', { detached: true })
  assert.deepEqual(mark('root'), { running: 1, total: 2 })
  data.projections = { a: { values: { subagentCatalog: [{ id: 'worker' }] } } }
  data.statuses.set('worker', { running: true })
  assert.equal(mark('root').running, 1)
  data.statuses.delete('a')
  assert.equal(mark('root').running, 1)
  assert.equal(mark('a').running, 0)
})

test('manual root order moves a whole branch and child ranks stay within their parent', () => {
  const model = fixture()
  model.views.set('b', { rank: 0 })
  model.views.set('a', { rank: 1 })
  const peers = new Map([['root', { parent: null, workspace: 'w', rank: 1 }], ['other', { parent: null, workspace: 'w', rank: 0 }]])
  assert.deepEqual(arrange(ids, forest(model), peers).map(row => row.id), ['other', 'root', 'b', 'a', 'nested'])
})

test('native row drag reorders siblings without intercepting the host drag payload or copy-only drags', () => {
  const handlers = new Map()
  const group = { addEventListener: (key, fn) => handlers.set(key, fn), removeEventListener: key => handlers.delete(key) }
  const calls = []
  const store = { getSnapshot: () => ({ peers: new Map([['a', { parent: 'root' }]]) }), sort: (...args) => calls.push(args) }
  const dispose = bindSort(group, { siblings: new Map([['a', ['a', 'b', 'c']]]) }, store)
  const from = { dataset: { rowKey: 'session:a' }, draggable: true }
  const row = { dataset: { rowKey: 'session:b' }, getBoundingClientRect: () => ({ top: 10, height: 30 }) }
  let swallowed = false
  const transfer = { types: ['application/x-dsh-session'], setData() { throw new Error('Native payload must be left alone') } }
  const start = { target: { closest: () => from }, dataTransfer: transfer, stopPropagation() { swallowed = true } }
  const event = { target: { closest: () => row }, dataTransfer: transfer, clientY: 30, preventDefault() {}, stopPropagation() {} }
  handlers.get('dragstart')(start)
  assert.equal(swallowed, false)
  handlers.get('drop')(event)
  assert.deepEqual(calls, [])
  handlers.get('dragstart')(start)
  transfer.types.push('text/plain')
  handlers.get('dragover')({ ...event, type: 'dragover' })
  assert.equal(row.dataset.alpsDrop, 'after')
  handlers.get('drop')(event)
  assert.deepEqual(calls, [[['b', 'a', 'c'], 'root']])
  row.dataset.rowKey = 'session:nested'
  handlers.get('dragstart')(start)
  handlers.get('drop')(event)
  assert.equal(calls.length, 1)
  from.dataset.alpsCompanion = 'a'
  delete from.dataset.rowKey
  row.dataset.rowKey = 'session:b'
  transfer.types.length = 0
  transfer.setData = type => transfer.types.push(type)
  handlers.get('dragstart')(start)
  assert.equal(swallowed, true)
  assert.deepEqual(transfer.types, ['application/x-alps-session-sort'])
  handlers.get('drop')(event)
  assert.deepEqual(calls[1], [['b', 'a', 'c'], 'root'])
  dispose()
  assert.equal(handlers.size, 0)
  assert.equal(row.dataset.alpsDrop, undefined)
})

test('stable nested siblings, one family across pagination, unrelated sessions stay in order', () => {
  const model = fixture()
  assert.deepEqual(shown(['other', 'b', 'a', 'root'], model), ['other', 'root', 'a', 'nested', 'b'])
  assert.deepEqual(shown(['nested', 'other'], model), ['root', 'a', 'nested', 'b', 'other'])
  assert.deepEqual(shown(['other'], model), ['other'])
  const root = forest(model).get('root')
  assert.equal(root.size, 3)
  assert.equal(root.pendingBelow, true)
  assert.equal(root.containsSelection, true)
  model.statuses = new Map([['worker', { running: true }]])
  model.projections = { a: { values: { subagentCatalog: [{ id: 'worker' }] } } }
  assert.equal(forest(model).get('root').runningBelow, 1)
  model.views.set('a', { collapsed: true })
  assert.deepEqual(shown(ids, model), ['root', 'a', 'b', 'other'])
  model.views.set('root', { collapsed: true })
  assert.deepEqual(shown(ids, model), ['root', 'other'])
  model.views.set('root', { collapsed: false })
  assert.deepEqual(shown(ids, model), ['root', 'a', 'b', 'other'])
})

test('folded groups keep reminders alongside running descendants', () => {
  const data = fixture()
  data.views.set('root', { collapsed: true })
  for (const [status, summary] of [[{ completionUnread: true }, 'unread'], [{ completionFailed: true }, 'executionError'], [{ pendingInteraction: 'question' }, 'pending']]) {
    data.statuses.set('nested', status)
    const root = forest(data).get('root')
    assert.deepEqual(branchStatus(root, { status: true, count: true }), { running: 1, total: 3, reminders: [summary, 'descendantsRunning'] })
  }
})

test('unhandled errors coexist with pending questions, running work and nested folded branches', () => {
  const data = fixture()
  data.failures = new Map([['nested', 'first']])
  data.views.set('root', { collapsed: true })
  data.views.set('a', { collapsed: true })
  const alerts = id => branchStatus(forest(data).get(id), { status: true }).reminders
  for (const kind of ['approval', 'plan-review', 'question']) {
    data.statuses.set('nested', { pendingInteraction: { kind }, completionUnread: false, running: false })
    assert.deepEqual(alerts('a'), ['executionError', 'pending'])
    assert.deepEqual(alerts('root'), ['executionError', 'pending', 'descendantsRunning'])
  }
  data.statuses.set('nested', { running: true })
  assert.deepEqual(alerts('root'), ['descendantsRunning'])
  data.statuses.set('nested', { completionUnread: true })
  assert.deepEqual(alerts('root'), ['executionError', 'unread', 'descendantsRunning'])
  data.failures.clear()
  assert.deepEqual(alerts('root'), ['unread', 'descendantsRunning'])
})

test('detach keeps creator and grandchildren, hidden or missing parents never swallow children', () => {
  const model = fixture()
  model.views.set('a', { detached: true })
  assert.equal(forest(model).get('a').creator, 'root')
  assert.deepEqual(shown(ids, model), ['root', 'b', 'a', 'nested', 'other'])
  model.views.clear()
  model.workspaces.archivedSessionIds = ['root']
  assert.deepEqual(shown(['a', 'b'], model), ['a', 'nested', 'b'])
  model.workspaces.archivedSessionIds = []
  model.workspaces.items.push({ workspaceId: 'another', sessionIds: ['root'] })
  assert.deepEqual(shown(['a', 'b'], model), ['a', 'nested', 'b'])
  model.sessions.a.origin = 'subagent'
  assert.equal(forest(model).size, 0)
  delete model.sessions.a.origin
  model.edges = [{ id: 'b', source: 'a' }, { id: 'a', source: 'b' }]
  assert.deepEqual(shown(['a', 'b'], model), ['a', 'b'])
})

function observable(value) {
  const listeners = new Set()
  return { getSnapshot: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit() { for (const fn of listeners) fn() }, count: () => listeners.size }
}

test('only a matching explicit acknowledgement clears the saved reminder, including standalone rows', async t => {
  const data = fixture()
  const list = observable({ byId: data.sessions })
  const status = observable(data.statuses)
  const ctx = { sessions: { list }, uiSession: { sessionStatus: status }, workspaces: { list: observable(data.workspaces) }, on: () => () => {} }
  let failures = [{ id: 'other', token: 'v1' }, { id: 'nested', token: 'v2' }]
  const calls = []
  const store = createTreeClient(ctx, observable({ status: 'ready', value: {} }), async ({ sessionIds, ackFailure }) => {
    if (ackFailure) {
      calls.push(ackFailure)
      failures = failures.filter(row => row.token !== ackFailure)
    }
    return { relations: edges, views: [], failures: failures.filter(row => sessionIds.includes(row.id)) }
  })
  t.after(() => store.dispose())
  const waitUntil = predicate => new Promise(resolve => {
    const off = store.subscribe(() => { if (predicate(store.getSnapshot())) { off(); resolve() } })
  })
  await waitUntil(state => state.failures.size === 2)
  data.sessions.other.retainedBy.mainView = 1
  list.emit()
  data.statuses.set('other', { completionFailed: false, completionUnread: false })
  status.emit()
  await store.acknowledge('other', 'stale')
  assert.deepEqual(calls, [])
  assert.equal(store.getSnapshot().failures.get('other'), 'v1')
  data.statuses.set('other', { running: true, completionFailed: true })
  status.emit()
  assert.equal(store.getSnapshot().failures.has('other'), false)
  assert.equal(store.getSnapshot().sessionActivity.get('other').failed, false)
  data.statuses.set('other', { running: false })
  status.emit()
  const changed = waitUntil(state => state.failures.size === 1)
  await store.acknowledge('other', 'v1')
  await changed
  assert.deepEqual(calls, ['v1'])
  assert.equal(store.getSnapshot().nodes.get('nested').failed, true)
})

test('selection reveals ancestors only on navigation, preference failure rolls back, disabling clears view', async t => {
  const data = fixture()
  const list = observable({ byId: data.sessions })
  const status = observable(data.statuses)
  const projects = observable(data.workspaces)
  const form = observable({ status: 'ready', value: {} })
  const calls = []
  let fail = false
  const ctx = { sessions: { list }, uiSession: { sessionStatus: status }, workspaces: { list: projects }, on: () => () => {}, uiWorkspace: { openSession: id => calls.push(id) } }
  const store = createTreeClient(ctx, form, async ({ view }) => {
    if (view && fail) throw new Error('disk full')
    if (view) calls.push(view)
    return { relations: edges, views: [{ id: 'root', collapsed: true }, { id: 'a', collapsed: true }] }
  })
  t.after(() => store.dispose())
  await new Promise(resolve => { const off = store.subscribe(() => { if (store.getSnapshot().nodes.size) { off(); resolve() } }) })
  const collapsed = id => store.getSnapshot().nodes.get(id).collapsed
  assert.equal(collapsed('root'), true)
  data.sessions.nested.retainedBy.mainView = 1
  list.emit()
  assert.equal(collapsed('root'), false)
  assert.equal(collapsed('a'), false)
  await store.change('root', { collapsed: true })
  status.emit()
  assert.equal(collapsed('root'), true)
  fail = true
  await store.change('root', { collapsed: false })
  assert.equal(store.getSnapshot().saveFailed, 'root')
  assert.equal(collapsed('root'), true)
  store.open('a')
  assert.equal(collapsed('root'), false)
  assert.deepEqual(calls, [{ id: 'root', collapsed: true }, 'a'])
  form.getSnapshot().value.sessionTreeEnabled = false
  form.emit()
  assert.equal(store.getSnapshot().nodes.size, 0)
  store.dispose()
  for (const source of [list, projects, status, form]) assert.equal(source.count(), 0)
})

test('unknown row shape, unrelated session and search UI do not acquire sidebar decorations', () => {
  assert.equal(nativeRow(null, 'a'), undefined)
  const group = { getAttribute: () => 'tree' }
  const row = { dataset: { rowKey: 'session:a' }, closest: () => group, parentElement: group }
  const marker = { closest: () => row }
  assert.equal(nativeRow(marker, 'a'), row)
  assert.equal(nativeRow(marker, 'b'), undefined)
  group.getAttribute = () => 'group'
  assert.equal(nativeRow(marker, 'a'), undefined)
  group.firstElementChild = { dataset: { rowKey: 'workspace:w' } }
  assert.equal(nativeRow(marker, 'a'), row)
})

for (const mode of ['workspace', 'flat']) {
  test(`DSH HoverCard wrappers in ${mode} mode group three children far below their parent`, t => {
    let onRowsChanged
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'MutationObserver', previous)
      else delete globalThis.MutationObserver
    })
    globalThis.MutationObserver = class {
      constructor(callback) { onRowsChanged = callback }
      observe(group) { assert.equal(group, list) }
      disconnect() {}
    }
    const model = fixture()
    model.edges = ['a', 'b', 'nested'].map((id, i) => ({ id, source: 'root', order: i + 1 }))
    const tree = { getAttribute: () => 'tree' }
    const list = { dataset: {}, getAttribute: () => mode === 'flat' ? 'tree' : null, children: [], get firstElementChild() { return this.children[0] } }
    function card(key) {
      const outer = { tagName: 'SPAN', getAttribute: () => null, dataset: {}, parentElement: list, style: {
        setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] },
      } }
      outer.firstElementChild = { parentElement: outer, closest: () => tree, getAttribute: () => 'treeitem', dataset: { rowKey: key } }
      list.children.push(outer)
      return outer
    }
    if (mode === 'workspace') card('workspace:w')
    const cards = new Map(['root', 'other', 'nested', 'b', 'a'].map(id => [id, card(`session:${id}`)]))
    const store = observable({ nodes: forest(model) })
    const adapter = createSidebarAdapter(store)
    const rendered = new Map()
    for (const [id, outer] of cards) {
      adapter.mount({ closest: () => outer.firstElementChild }, id, value => rendered.set(id, value))
    }
    assert.equal(list.dataset.alpsTree, '')
    assert.equal(rendered.get('root').row, cards.get('root').firstElementChild)
    assert.equal(rendered.get('root').node.size, 3)
    assert.deepEqual(rendered.get('root').extras, [])
    const order = () => [...cards.keys()].sort((a, b) => cards.get(a).style['--alps-tree-index'] - cards.get(b).style['--alps-tree-index'])
    assert.deepEqual(order(), ['root', 'a', 'b', 'nested', 'other'])
    list.children.unshift(list.children.pop())
    onRowsChanged([{ addedNodes: [cards.get('a')], removedNodes: [] }])
    assert.deepEqual(order(), ['root', 'a', 'b', 'nested', 'other'])
    store.getSnapshot().nodes.get('root').collapsed = true
    store.emit()
    for (const id of ['a', 'b', 'nested']) {
      assert.equal(cards.get(id).dataset.alpsFolded, '')
      assert.equal(cards.get(id).style['--alps-tree-indent'], '8px')
    }
    assert.equal(cards.get('other').dataset.alpsFolded, undefined)
    adapter.dispose()
    assert.deepEqual(list.dataset, {})
    for (const wrapper of cards.values()) assert.deepEqual(wrapper.dataset, {})
  })
}

test('a mounted blank child is not backfilled and folding/disposal preserves native row ownership', t => {
  let disconnected = false
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'MutationObserver', previous)
    else delete globalThis.MutationObserver
  })
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() { disconnected = true }
  }
  const model = fixture()
  const group = { getAttribute: () => 'tree', dataset: {} }
  const rows = ['root', 'a'].map(id => ({ parentElement: group, closest: () => group, getAttribute: () => 'treeitem',
    dataset: { rowKey: 'session:' + id }, style: { setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] } } }))
  group.children = rows
  const store = observable({ nodes: forest(model) })
  const adapter = createSidebarAdapter(store)
  let state
  adapter.mount({ closest: () => rows[0] }, 'root', value => { state = value })
  assert.deepEqual(state.extras.map(extra => extra.node.id), ['nested', 'b'])
  assert.equal(rows[1].style['--alps-tree-indent'], '8px')
  store.getSnapshot().nodes.get('root').collapsed = true
  store.emit()
  assert.equal(rows[1].dataset.alpsFolded, '')
  assert.deepEqual(state.extras, [])
  adapter.dispose()
  assert.equal(store.count(), 0)
  assert.equal(disconnected, true)
  assert.deepEqual(group.dataset, {})
  assert.deepEqual(rows[1].dataset, { rowKey: 'session:a' })
  assert.equal(rows[1].style['--alps-tree-indent'], undefined)
})

test('sidebar adapter skips unchanged rows across selection switches and updates changed rows', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'MutationObserver', previous)
    else delete globalThis.MutationObserver
  })
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  const model = fixture()
  model.selected = 'other'
  const group = { getAttribute: () => 'tree', dataset: {} }
  const rows = Object.fromEntries(ids.map(id => [id, {
    parentElement: group,
    closest: () => group,
    getAttribute: () => 'treeitem',
    dataset: { rowKey: 'session:' + id },
    style: { setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] } },
  }]))
  group.children = ids.map(id => rows[id])
  const makeSnapshot = () => ({ nodes: forest(model), failures: new Map(), sessionActivity: new Map() })
  let snapshot = makeSnapshot()
  const listeners = new Set()
  const store = {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit() { snapshot = makeSnapshot(); for (const fn of listeners) fn() },
  }
  const adapter = createSidebarAdapter(store)
  const counts = Object.fromEntries(ids.map(id => [id, 0]))
  const latest = {}
  for (const id of ids) {
    adapter.mount({ closest: () => rows[id] }, id, value => { counts[id]++; latest[id] = value })
  }
  const afterMount = { ...counts }

  // Switching selection to 'nested' changes containsSelection on 'root' and 'a', leaving 'other' and 'b' unaffected.
  model.selected = 'nested'
  store.emit()
  assert.equal(counts.other, afterMount.other)
  assert.equal(counts.b, afterMount.b)
  assert.equal(counts.root, afterMount.root + 1)
  assert.equal(counts.a, afterMount.a + 1)
  assert.equal(latest.root.node.containsSelection, true)
  assert.equal(latest.a.node.containsSelection, true)

  // Updating collapsed state on 'root' re-renders 'root', while 'other' stays untouched.
  const beforeCollapse = { ...counts }
  model.views.set('root', { collapsed: true })
  store.emit()
  assert.equal(counts.root, beforeCollapse.root + 1)
  assert.equal(counts.other, beforeCollapse.other)

  adapter.dispose()
})
