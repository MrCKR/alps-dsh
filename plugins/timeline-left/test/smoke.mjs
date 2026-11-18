import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Isolated contract test: React is a local tree stub, not a real browser.
let stateOverride
let stateIndex = 0
let measuredGeometry = { mode: 'dock', width: 252, bottom: 208 }
let layoutCapture = false
const layoutEffects = []
const geometryUpdates = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) }),
  Fragment: Symbol('Fragment'),
  useState: initial => {
    const initialValue = typeof initial === 'function' ? initial() : initial
    const value = initialValue && typeof initialValue === 'object' && 'mode' in initialValue
      ? measuredGeometry : initialValue
    return [stateOverride ? stateOverride(stateIndex++, value) : value, next => {
      if (layoutCapture && value && typeof value === 'object' && 'bottom' in value) {
        geometryUpdates.push(typeof next === 'function' ? next(value) : next)
      }
    }]
  },
  useEffect: () => {}, useLayoutEffect: (effect, deps) => { if (layoutCapture) layoutEffects.push({ effect, deps }) }, useCallback: fn => fn,
  useRef: initial => ({ current: initial }),
}
function resolve(node) {
  if (Array.isArray(node)) return node.map(resolve)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return resolve(node.type({ ...node.props, children: node.children }))
  return { ...node, children: node.children.map(resolve) }
}
function all(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(x => all(x, predicate))
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(x => all(x, predicate))]
}
const byClass = (tree, cls) => all(tree, x => x.props.className === cls)
function literals(node) {
  if (Array.isArray(node)) return node.flatMap(literals)
  if (node && typeof node === 'object') return node.children.flatMap(literals)
  return node === null || node === undefined ? [] : [node]
}
function source(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    set(next) { value = next; for (const listener of [...listeners]) listener() },
  }
}
let plugin
let storedCollapse = null
globalThis.window = {
  __ModuleLoader__: { load: ({ factory }) => { plugin = factory(name => { assert.equal(name, 'react'); return React }) } },
  localStorage: { getItem: () => storedCollapse, setItem: (_, v) => { storedCollapse = v } },
}
const built = await build({
  entryPoints: [fileURLToPath(new URL('../src/modules/timeline/index.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', external: ['react'],
  loader: { '.css': 'text' }, write: false,
})
const bundle = 'window.__ModuleLoader__.load({ factory(require) { const module={exports:{}}; const exports=module.exports;\n'
  + built.outputFiles[0].text + '\nreturn module.exports; } });'
const css = await readFile(new URL('../src/modules/timeline/styles.css', import.meta.url), 'utf8')
// The module loader evaluates the same compiled browser module shape.
eval(bundle)
const baseTime = Date.parse('2026-11-17T15:00:00Z')
const entries = []
function event(type, data) {
  const seq = entries.length
  entries.push({ type: 'event', event: { type, seq, time: baseTime + seq * 1000, data } })
}
event('turn/start', { turn: 1 })
event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Change the file' }] })
event('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Checking the file' }, { type: 'reasoning', text: 'Recorded reasoning' }] } })
event('tool/call', { turn: 1, callId: 'read1', name: 'read', arguments: JSON.stringify({ file_path: 'docs/a #?.txt', offset: 12 }) })
event('tool/result', { turn: 1, message: { source: { callId: 'read1' }, content: [{ type: 'text', text: 'old file' }] } })
event('tool/call', { turn: 1, callId: 'edit1', name: 'edit', arguments: JSON.stringify({ file_path: 'docs/a #?.txt', old_string: 'old', new_string: '<script>new</script>' }) })
const diffSeq = entries.length
event('tool/result', { turn: 1, message: { source: { callId: 'edit1' }, content: [{ type: 'text', text: 'updated' }] }, meta: { path: 'D:/project/docs/a #?.txt', diffs: [{ path: 'D:/project/docs/a #?.txt', oldText: 'context\nold\ntail', newText: 'context\n<script>new</script>\ntail' }] } })
event('llm/retry', { turn: 1, reason: 'rate limit' })
event('tool/call', { turn: 1, callId: 'write1', name: 'write', arguments: JSON.stringify({ file_path: 'draft.txt', content: 'new text' }) })
event('tool/result', { turn: 1, message: { source: { callId: 'write1' } }, meta: { path: 'D:/project/actual #.txt' } })
event('tool/call', { turn: 1, callId: 'write2', name: 'write', arguments: JSON.stringify({ file_path: 'denied.txt', content: 'new text' }) })
event('tool/result', { turn: 1, message: { source: { callId: 'write2' }, isError: true, content: [{ type: 'text', text: 'Denied' }] } })
event('turn/end', { turn: 1, reason: { kind: 'completed' } })
event('turn/start', { turn: 2 })
event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Next input' }] })
event('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'failed' } } })
const events = source({ entries, revision: 1, hasMore: false })
const session = source({ running: false })
session.projections = { faceOf: () => ({ getSnapshot: () => 'D:/project' }) }
let pageLoads = 0
session.loadOlder = async () => { pageLoads++ }
const binding = { sessionId: 's1', eventSource: events, session }
const current = source({ key: 's1' })
const rootHooks = []
const slots = new Map()
const definitions = []
const opened = []
const cleanups = []
const dictionary = {}
const translate = key => dictionary[key] || key
const ctx = {
  slots: {
    provideRoot: value => { rootHooks.push(value.hooks); return () => {} },
    inject: (_, callback) => callback(),
    register: (options, Component) => { slots.set(options.name + ':' + (options.key || options.id), Component); return () => {} },
  },
  locale: { register: (_, dicts) => { Object.assign(dictionary, dicts.en); return () => {} }, bind: () => translate },
  effect: fn => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); return () => {} },
  sessions: { binding: id => id === 's1' ? binding : undefined, list: source({ byId: { s1: { cwd: 'D:/project' } } }) },
  uiSession: { adapter: { current } },
  sidebarRightTabs: { register: definition => { definitions.push(definition); return () => {} } },
  sidebarRight: { mounted: source('s1'), openResource: (address, options) => opened.push({ address, options }) },
}
plugin.apply(ctx)
const projection = rootHooks[0].runTimeline
const model = projection.getSnapshot()
assert.equal(model.turns[0].status, 'done')
assert.equal(model.turns[1].status, 'error')
assert.equal(model.records.find(x => x.callId === 'read1').duration, 1000)
assert.equal(model.records.find(x => x.kind === 'assistant').reasoning, 'Recorded reasoning')
const layer = slots.get('conversation.hero.frame:run-timeline')
const render = () => resolve(layer({ useRunTimeline: selector => selector(projection.getSnapshot()), t: translate, hero: false, children: 'BODY' }))
const tree = render()
assert.equal(literals(tree).filter(x => x === 'BODY').length, 1)
assert.equal(byClass(tree, 'dshrt-title').length, 0)
assert.equal(byClass(tree, 'dshrt-state').length, 0)
assert.equal(byClass(tree, 'dshrt-textbtn').length, 0)
assert.equal(byClass(tree, 'dshrt-footer').length, 1)
assert.equal(byClass(tree, 'dshrt-turnhead').length, 2)
const readRow = byClass(tree, 'dshrt-row').find(x => x.props.title === 'docs/a #?.txt')
assert.ok(readRow)
const headline = byClass(readRow, 'dshrt-rowhead')[0]
assert.deepEqual(literals(headline), ['Tool', 'read', '1s', new Date(baseTime + 3000).toLocaleTimeString(undefined, { hour12: false })])
assert.deepEqual(literals(byClass(readRow, 'dshrt-subject')[0]), ['docs/a #?.txt'])
const assistantRow = byClass(tree, 'dshrt-row').find(x => x.props['data-kind'] === 'assistant')
assert.deepEqual(literals(byClass(assistantRow, 'dshrt-rowhead')[0]), [
  'Assistant', new Date(baseTime + 2000).toLocaleTimeString(undefined, { hour12: false }),
])
assert.deepEqual(literals(byClass(assistantRow, 'dshrt-subject')[0]), ['Checking the file'])
const userRow = byClass(tree, 'dshrt-row').find(x => x.props['data-kind'] === 'user')
assert.deepEqual(literals(byClass(userRow, 'dshrt-subject')[0]), ['Change the file'])
readRow.props.onClick()
assert.equal(opened[0].address, 'dsh-resource://file/session/s1/D:/project/docs/a%20%23%3F.txt')
assert.equal(opened[0].options.params.line, 12)
assert.equal(opened[0].options.destination, 'sidebar')
const editRow = byClass(tree, 'dshrt-row').find(x => x.props.title === 'D:/project/docs/a #?.txt')
assert.ok(editRow)
editRow.props.onKeyDown({ key: 'Enter', preventDefault() {} })
assert.equal(opened[1].address, 'dsh-resource://run-timeline-edit/session/s1/' + diffSeq)
assert.equal(opened[1].options.kind, 'run-timeline-edit')
assert.ok(definitions[0].canOpen(opened[1].address))
assert.equal(definitions[0].canOpen('dsh-resource://run-timeline-edit/session/bad/%xx'), false)
const diffBody = slots.get('sidebar.right.pane.tab:@local/dsh-timeline-left/edit-diff')
const diffTree = resolve(diffBody({ sessionId: 's1', t: translate, useTabInfo: () => ({ tab: { contentId: opened[1].address } }) }))
const diffLines = byClass(diffTree, 'dshrt-diff-line')
assert.deepEqual(diffLines.map(x => x.props['data-kind']), ['context', 'removed', 'added', 'context'])
assert.ok(literals(diffTree).includes('<script>new</script>'))
assert.equal(all(diffTree, x => Object.hasOwn(x.props, 'dangerouslySetInnerHTML')).length, 0)
// An unrelated Session must never borrow this edit's cached diff.
const foreign = resolve(diffBody({ sessionId: 'other', t: translate, useTabInfo: () => ({ tab: { contentId: opened[1].address } }) }))
assert.ok(literals(foreign).includes('The diff for this edit is unavailable'))
ctx.sidebarRight.mounted.set('other')
readRow.props.onClick()
assert.equal(opened.length, 2, 'stale click must not open a file in another Session')
ctx.sidebarRight.mounted.set('s1')
const writeRow = byClass(tree, 'dshrt-row').find(x => x.props.title === 'D:/project/actual #.txt')
assert.ok(writeRow)
writeRow.props.onClick()
assert.equal(opened[2].address, 'dsh-resource://file/session/s1/D:/project/actual%20%23.txt')
assert.equal(opened[2].options.destination, 'sidebar')
const failedWrite = byClass(tree, 'dshrt-row').find(x => x.props['data-record-id'] === 'tool:write2')
assert.equal(failedWrite.props['aria-expanded'], false)
failedWrite.props.onClick()
assert.equal(opened.length, 3, 'failed write must not open a file')
// Force the reader-away state to verify the floating affordance remains icon-only.
stateIndex = 0
stateOverride = (index, value) => index === 3 ? false : value
const away = render()
stateOverride = undefined
assert.equal(byClass(away, 'dshrt-jump').length, 1)
assert.equal(literals(byClass(away, 'dshrt-jump')[0]).length, 0)
assert.match(css, /bottom:38px;right:12px;z-index:4/)
assert.equal(pageLoads, 0)
storedCollapse = '1'
const collapsed = render()
assert.equal(byClass(collapsed, 'dshrt-panel').length, 0)
assert.equal(byClass(collapsed, 'dshrt-rail').length, 1)
assert.equal(literals(collapsed).filter(x => x === 'BODY').length, 1)
storedCollapse = null
session.set({ running: true })
assert.equal(projection.getSnapshot().running, true)
// Regression: a blank/hero render mounts no anchor. The same Session's first
// visible record must re-admit the measurement effect, then observe the composer.
layoutCapture = true
resolve(layer({ useRunTimeline: selector => selector(projection.getSnapshot()), t: translate, hero: true, children: 'BODY' }))
const blankMeasure = layoutEffects[0]
layoutEffects.length = 0
const activeTree = render()
const activeMeasure = layoutEffects[0]
assert.notDeepEqual(blankMeasure.deps, activeMeasure.deps, 'first message must restart geometry measurement')
const observed = []
let resize
const composer = { top: 700, getBoundingClientRect() { return { top: this.top, height: 200 } } }
const scroller = {}
const host = {
  clientWidth: 1400,
  getBoundingClientRect: () => ({ left: 0, width: 1400, bottom: 900 }),
  querySelector: selector => selector === '[data-composer-seat]' ? composer : scroller,
}
const anchor = byClass(activeTree, 'dshrt-anchor')[0]
let contentLeft = 300
const ruler = {
  closest: selector => selector === '[data-conversation-content]' ? host : null,
  getBoundingClientRect: () => ({ left: contentLeft, width: 800 }),
}
anchor.props.ref.current = ruler
window.getComputedStyle = () => { throw new Error('CSS expressions must not be parsed as numbers') }
window.addEventListener = () => {}
window.removeEventListener = () => {}
globalThis.ResizeObserver = class {
  constructor(callback) { resize = callback }
  observe(element) { observed.push(element) }
  disconnect() {}
}
const stopMeasure = activeMeasure.effect()
assert.equal(geometryUpdates.at(-1).bottom, 208)
assert.ok(observed.includes(composer), 'composer resize must be observed directly')
composer.top = 620
resize()
assert.equal(geometryUpdates.at(-1).bottom, 288)
assert.equal(geometryUpdates.at(-1).width, 252)
assert.equal(geometryUpdates.at(-1).mode, 'dock')
assert.ok(observed.includes(ruler), 'content ruler must be observed when its CSS width changes')
contentLeft = 180
resize()
assert.equal(geometryUpdates.at(-1).mode, 'hidden')
measuredGeometry = geometryUpdates.at(-1)
assert.equal(byClass(render(), 'dshrt-panel').length, 0)
assert.equal(byClass(render(), 'dshrt-rail').length, 0)
contentLeft = 310
resize()
assert.equal(geometryUpdates.at(-1).mode, 'dock')
measuredGeometry = geometryUpdates.at(-1)
assert.equal(byClass(render(), 'dshrt-panel').length, 1)
assert.match(css, /\.dshrt-frame:not\(:has\(\[data-slot="conversation\.chat\.flow"\]\)\)/)
assert.doesNotMatch(bundle, /setChipOpen|RAIL_MIN_GUTTER/)
assert.match(css, /z-index:10;isolation:isolate/)
stopMeasure()
layoutCapture = false
for (const cleanup of cleanups.reverse()) cleanup()
console.log('PASS: file/diff routing, chat-only CSS gate, content-edge sizing, narrow-column hide/restore, composer clearance')
