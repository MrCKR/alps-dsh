import test from 'node:test'
import assert from 'node:assert/strict'
import { forest, arrange } from './tree-model.js'
import { createTreeClient } from './tree-client.js'
import { createSidebarAdapter, nativeRow } from './sidebar-adapter.js'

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

test('stable nested siblings, one family across pagination, unrelated sessions stay in order', () => {
  const model = fixture()
  assert.deepEqual(shown(['other', 'b', 'a', 'root'], model), ['other', 'root', 'a', 'nested', 'b'])
  assert.deepEqual(shown(['nested', 'other'], model), ['root', 'a', 'nested', 'b', 'other'])
  assert.deepEqual(shown(['other'], model), ['other'])
  const root = forest(model).get('root')
  assert.equal(root.size, 3)
  assert.equal(root.summary, 3)
  assert.equal(root.containsSelection, true)
  model.statuses = new Map([['worker', { running: true }]])
  model.projections = { a: { values: { subagentCatalog: [{ id: 'worker' }] } } }
  assert.equal(forest(model).get('root').summary, 2)
  model.views.set('a', { collapsed: true })
  assert.deepEqual(shown(ids, model), ['root', 'a', 'b', 'other'])
  model.views.set('root', { collapsed: true })
  assert.deepEqual(shown(ids, model), ['root', 'other'])
  model.views.set('root', { collapsed: false })
  assert.deepEqual(shown(ids, model), ['root', 'a', 'b', 'other'])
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
      assert.equal(cards.get(id).style['--alps-tree-indent'], '16px')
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
  assert.equal(rows[1].style['--alps-tree-indent'], '16px')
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
