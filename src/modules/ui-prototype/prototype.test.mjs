import test from 'node:test'
import assert from 'node:assert/strict'
import {
  blankPrototype, DEFAULT_PAGE_ASPECT_RATIO, DEFAULT_PAGE_LAYOUT, makeContainer, MAX_DEPTH, moveContainer,
  normalizePrototype, NODE_DOCK_MODES, PAGE_ASPECT_RATIOS, parseSavePayload, prepareReference, removeContainer, reparentContainer,
  serializeSaveCommand, SNAPSHOT_PATH,
} from './model.js'
import { computeLayout } from './geometry.js'
import { renderHtml } from './html.js'
import { createDraftStore } from './drafts.js'
import { registerHooks } from 'node:module'

// Source tests run without the optional dsh-tools peer supplied by the Host.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools' && context.parentURL?.endsWith('/collaboration-host.js')) {
      return { url: 'data:text/javascript,export const defineTool = definition => definition', shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { apply, saveSnapshot } = await import('./host.js').finally(() => hook.deregister())

function prototype() {
  return { title: '设置 <原型>', pages: [
    { id: 'settings', name: '设置', nodes: [{ id: 'save', type: 'button', x: 0, y: 30, w: 140, h: 40, text: '保存', target: 'done', notes: '失败时保留输入\n</script>' }] },
    { id: 'done', name: '完成', nodes: [{ id: 'input', type: 'input', x: 20, y: 30, w: 140, h: 40, text: '\" autofocus onfocus=\"', target: '', notes: '' }] },
  ] }
}

function nestedPage() {
  return {
    id: 'orders', name: '订单', layout: DEFAULT_PAGE_LAYOUT, nodes: [
      { ...makeContainer('viewport', '', { x: 20, y: 30, w: 300, h: 220 }), scroll: true, note: '订单列表 <占位>\n触底加载下一页' },
      { ...makeContainer('content', 'viewport', { x: 0, y: 0, w: 300, h: 700 }), note: '订单内容' },
    ],
  }
}

test('HTML exports actual nested containers, a fixed scroll viewport and linked escaped comments', () => {
  const html = renderHtml({ title: '订单 <原型>', pages: [nestedPage()] })
  assert.match(html, /^<!doctype html>/)
  assert.match(html, /订单 &lt;原型&gt;/)
  assert.match(html, /id="container-orders_viewport"[^>]*aria-describedby="note-container-orders_viewport"[^>]*style="left:2.5cqw;top:3.75cqw;width:37.5cqw;height:27.5cqw"/)
  assert.match(html, /id="container-orders_viewport"[^>]*>[\s\S]*?overflow-x:hidden;overflow-y:auto[\s\S]*?width:37.5cqw;height:87.5cqw[\s\S]*?id="container-orders_content"/)
  assert.match(html, /data-note="订单列表 &lt;占位&gt;\n触底加载下一页"/)
  assert.match(html, /<a href="#container-orders_viewport">viewport<\/a> 订单列表 &lt;占位&gt;/)
  assert.doesNotMatch(html, /<script|<link |<iframe|\bsrc=/)
})

test('overflowing screen content is clipped while an opted-in container can scroll', () => {
  const page = nestedPage()
  const overflow = makeContainer('off-screen', '', { x: 0, y: 480, w: 900, h: 280 })
  page.nodes.push(overflow)
  assert.equal(overflow.scroll, false)
  const legacy = { ...overflow }
  delete legacy.scroll
  assert.equal(normalizePrototype({ title: 'Screen', pages: [{ ...page, nodes: [legacy] }] }).pages[0].nodes[0].scroll, false)
  const html = renderHtml({ title: 'Screen', pages: [page] })
  assert.match(html, /class="frame page-frame" style="height:65cqw">\s*<div class="viewport" style="overflow:clip">/)
  assert.match(html, /id="container-orders_viewport"[^>]+data-overflow="auto"[^>]*>\s*<div class="viewport" tabindex="0"[^>]+overflow-y:auto/)
})

test('legacy drafts migrate interactive element roles, labels, notes and navigation into comments', () => {
  const source = prototype()
  const normalized = normalizePrototype(source)
  assert.deepEqual(parseSavePayload(serializeSaveCommand(source).slice('/alps-ui-prototype-save'.length)), normalized)
  assert.deepEqual(normalized.pages[0].nodes[0], {
    ...makeContainer('save', '', { x: 0, y: 30, w: 140, h: 40 }),
    note: '按钮\n保存\n失败时保留输入\n</script>\n点击后跳转至「完成」',
  })
  assert.match(renderHtml(source), /失败时保留输入\n&lt;\/script&gt;/)
  source.pages[0].nodes[0].x = 1000
  assert.equal(normalizePrototype(source).pages[0].nodes[0].x, 1000)
  assert.throws(() => parseSavePayload(' '.repeat(400_000)), /too large/)
  assert.throws(() => parseSavePayload('{"title":"bogus","pages":[{"id":"<bad>"}]}'), /Invalid/)
  source.pages[0].nodes.push(source.pages[0].nodes[0])
  assert.throws(() => normalizePrototype(source), /Invalid/)
})

test('page aspect ratios validate and round-trip while legacy pages keep their original shape', () => {
  assert.ok(Object.isFrozen(PAGE_ASPECT_RATIOS))
  assert.deepEqual(PAGE_ASPECT_RATIOS, ['20:13', '16:9', '16:10', '4:3', '1:1', '9:16'])
  assert.equal(DEFAULT_PAGE_ASPECT_RATIO, '20:13')

  const document = blankPrototype('Mixed screens', 'Legacy')
  document.pages.push({ ...nestedPage(), aspectRatio: '9:16' })
  assert.deepEqual(normalizePrototype(document), document)
  const payload = serializeSaveCommand(document)
  assert.deepEqual(parseSavePayload(payload.slice(payload.indexOf(' ') + 1)), document)
  assert.equal(Object.hasOwn(normalizePrototype(document).pages[0], 'aspectRatio'), false)

  for (const aspectRatio of ['3:2', '16/9', ' 16:9', null, 1]) {
    const invalid = { ...document, pages: [{ ...nestedPage(), aspectRatio }] }
    assert.throws(() => normalizePrototype(invalid), /Invalid UI prototype document/)
  }
})

test('each aspect ratio controls its own layout bounds and exported frame', () => {
  const fill = { ...makeContainer('fill', '', { x: 0, y: 0 }), sizing: 'fill' }
  const page = { ...nestedPage(), nodes: [fill] }
  const heights = [520, 450, 500, 600, 800, 1422]
  for (const [index, aspectRatio] of PAGE_ASPECT_RATIOS.entries()) {
    const { root, containers } = computeLayout({ ...page, aspectRatio })
    assert.deepEqual(root, { width: 800, height: heights[index], scrollWidth: 800, scrollHeight: heights[index] })
    assert.equal(containers.get('fill').height, heights[index])
  }

  const html = renderHtml({ title: 'Mixed screens', pages: [
    { ...page, id: 'legacy' },
    { ...page, id: 'wide', aspectRatio: '16:9' },
    { ...page, id: 'portrait', aspectRatio: '9:16' },
  ] })
  const frames = [...html.matchAll(/class="frame page-frame" style="height:([\d.]+)cqw"/g)]
  assert.deepEqual(frames.map(frame => Number(frame[1])), [65, 56.25, 177.75])
  assert.match(html, /id="container-portrait_fill"[^>]*style="left:0cqw;top:0cqw;width:100cqw;height:177.75cqw"/)
})

test('optional docking round-trips, validates each axis, and can be cleared', () => {
  assert.ok(Object.isFrozen(NODE_DOCK_MODES))
  assert.deepEqual(NODE_DOCK_MODES, ['start', 'center', 'end', 'stretch'])
  const page = nestedPage()
  page.nodes[0] = { ...page.nodes[0], dockX: 'center', dockY: 'end' }
  const prototypeDraft = { title: 'Docked screen', pages: [page] }
  const payload = serializeSaveCommand(prototypeDraft)
  assert.deepEqual(parseSavePayload(payload.slice(payload.indexOf(' ') + 1)), prototypeDraft)
  assert.equal(Object.hasOwn(normalizePrototype(prototypeDraft).pages[0].nodes[1], 'dockX'), false)

  page.nodes[0] = { ...page.nodes[0], dockX: undefined }
  const cleared = normalizePrototype(prototypeDraft).pages[0].nodes[0]
  assert.equal(Object.hasOwn(cleared, 'dockX'), false)
  assert.equal(cleared.dockY, 'end')
  for (const value of ['free', null, 1]) {
    for (const axis of ['dockX', 'dockY']) {
      page.nodes[0][axis] = value
      assert.throws(() => normalizePrototype(prototypeDraft), /Invalid UI prototype document/)
      page.nodes[0][axis] = undefined
    }
  }
})

test('docking follows screen ratio and nested padding and exports the computed frames', () => {
  const page = { id: 'docked', name: 'Docked screen', aspectRatio: '16:9', layout: { ...DEFAULT_PAGE_LAYOUT, padding: 12 }, nodes: [
    { ...makeContainer('panel'), layout: { ...DEFAULT_PAGE_LAYOUT, padding: 20 }, dockX: 'stretch', dockY: 'stretch' },
    { ...makeContainer('badge', 'panel', { w: 100, h: 80 }), dockX: 'center', dockY: 'end' },
    { ...makeContainer('rail', 'panel', { w: 50 }), dockX: 'start', dockY: 'stretch' },
    { ...makeContainer('one-axis', 'panel', { y: 60, h: 40 }), dockX: 'stretch' },
  ] }
  const frame = (layout, id) => {
    const { x, y, width, height } = layout.containers.get(id)
    return [x, y, width, height]
  }
  const wide = computeLayout(page)
  assert.deepEqual(frame(wide, 'panel'), [12, 12, 776, 426])
  assert.deepEqual(frame(wide, 'badge'), [338, 326, 100, 80])
  assert.deepEqual(frame(wide, 'rail'), [20, 20, 50, 386])
  assert.deepEqual(frame(wide, 'one-axis'), [20, 80, 736, 40])

  page.aspectRatio = '4:3'
  const taller = computeLayout(page)
  assert.deepEqual(frame(taller, 'panel'), [12, 12, 776, 576])
  assert.deepEqual(frame(taller, 'badge'), [338, 476, 100, 80])
  assert.deepEqual(frame(taller, 'rail'), [20, 20, 50, 536])
  assert.deepEqual(frame(taller, 'one-axis'), [20, 80, 736, 40])
  const html = renderHtml({ title: 'Docking', pages: [page] })
  assert.match(html, /id="container-docked_panel"[^>]*data-dock-x="stretch" data-dock-y="stretch"[^>]*style="left:1.5cqw;top:1.5cqw;width:97cqw;height:72cqw"/)
  assert.match(html, /id="container-docked_badge"[^>]*data-dock-x="center" data-dock-y="end"[^>]*style="left:42.25cqw;top:59.5cqw;width:12.5cqw;height:10cqw"/)
})

test('flow layouts suspend docking and content-sized parents resolve size before docking', () => {
  const page = { id: 'measured', name: 'Measured screen', layout: DEFAULT_PAGE_LAYOUT, nodes: [
    { ...makeContainer('panel'), sizing: 'content', layout: { ...DEFAULT_PAGE_LAYOUT, padding: 10 } },
    { ...makeContainer('badge', 'panel', { x: 40, y: 30, w: 100, h: 60 }), dockX: 'stretch', dockY: 'start' },
  ] }
  const docked = computeLayout(page).containers
  assert.deepEqual(docked.get('panel'), { x: 24, y: 24, width: 160, height: 110, scrollWidth: 160, scrollHeight: 110 })
  assert.deepEqual(docked.get('badge'), { x: 10, y: 10, width: 140, height: 60, scrollWidth: 140, scrollHeight: 60 })

  page.nodes[0].layout.mode = 'horizontal'
  const flowed = computeLayout(page).containers
  assert.equal(flowed.get('badge').width, 100)
  assert.equal(flowed.get('badge').height, 60)
  assert.doesNotMatch(renderHtml({ title: 'Flow', pages: [page] }), /data-dock-[xy]=/)
  assert.equal(normalizePrototype({ title: 'Flow', pages: [page] }).pages[0].nodes[1].dockX, 'stretch')
})

test('layout measures nested overflow only in the fixed outer container', () => {
  const page = nestedPage()
  const { root, containers } = computeLayout(page)
  assert.deepEqual(containers.get('viewport'), { x: 20, y: 30, width: 300, height: 220, scrollWidth: 300, scrollHeight: 700 })
  assert.deepEqual(root, { width: 800, height: 520, scrollWidth: 800, scrollHeight: 520 })
  page.nodes[0].sizing = 'content'
  const fitted = computeLayout(page)
  assert.equal(fitted.containers.get('viewport').height, 700)
  assert.equal(fitted.root.scrollHeight, 730)
})

test('automatic layout uses sibling order and reflows on resize without changing free coordinates', () => {
  const page = nestedPage()
  const first = page.nodes[1]
  first.x = 37
  first.y = 14
  first.w = 100
  first.h = 60
  page.nodes.push(makeContainer('next', 'viewport', { x: 204, y: 122, w: 120, h: 50 }))
  page.nodes[0].layout = { mode: 'horizontal', gap: 12, padding: 8 }
  let view = computeLayout(page).containers
  assert.deepEqual([view.get('content').x, view.get('next').x], [8, 120])
  first.w = 160
  view = computeLayout(page).containers
  assert.equal(view.get('next').x, 180)
  assert.equal(view.get('viewport').scrollWidth, 308)
  page.nodes[0].layout.mode = 'vertical'
  view = computeLayout(page).containers
  assert.deepEqual([view.get('content').y, view.get('next').y], [8, 80])
  const html = renderHtml({ title: '布局', pages: [page] })
  assert.match(html, /data-layout="vertical" data-padding="8" data-gap="12" style="width:37.5cqw;height:27.5cqw;padding:1cqw;gap:1.5cqw"/)
  assert.match(html, /id="container-orders_next"[^>]*style="width:15cqw;height:6.25cqw"/)
  page.nodes[0].layout.mode = 'free'
  view = computeLayout(page).containers
  assert.deepEqual([view.get('content').x, view.get('content').y], [45, 22])
})

test('weighted fill allocates remaining space and exports ratios and overflow intent', () => {
  const page = nestedPage()
  page.layout = { mode: 'horizontal', gap: 20, padding: 0 }
  page.nodes[0] = { ...page.nodes[0], sizing: 'fill', weight: 1, scroll: false }
  page.nodes.push({ ...makeContainer('main'), sizing: 'fill', weight: 2, scroll: true })
  const geometry = computeLayout(page).containers
  assert.deepEqual([geometry.get('viewport').width, geometry.get('main').width, geometry.get('main').x], [260, 520, 280])
  const html = renderHtml({ title: 'Proportional layout', pages: [page] })
  assert.match(html, /id="container-orders_viewport" data-sizing="fill" data-overflow="clip" data-weight="1"/)
  assert.match(html, /id="container-orders_main" data-sizing="fill" data-overflow="auto" data-weight="2"/)
  assert.match(html, /overflow:clip/)
  assert.doesNotMatch(html, /style="[^"]*(?:width|height):[\d.]+px/)
})

test('reparent, order and deletion preserve hierarchy and reject impossible moves', () => {
  const page = nestedPage()
  page.nodes.push(makeContainer('second', 'viewport'), makeContainer('elsewhere'))
  assert.equal(reparentContainer(page, 'viewport', 'content'), page)
  assert.equal(reparentContainer(page, 'viewport', 'viewport'), page)
  assert.equal(reparentContainer(page, 'viewport', 'missing'), page)
  const shifted = reparentContainer(page, 'content', 'viewport', { x: 35, y: 47 })
  assert.deepEqual(shifted.nodes.map(node => node.id), ['viewport', 'content', 'second', 'elsewhere'])
  assert.deepEqual([shifted.nodes[1].x, shifted.nodes[1].y], [35, 47])
  const moved = reparentContainer(page, 'content', 'elsewhere', { x: 7, y: 11 })
  assert.deepEqual(moved.nodes.map(node => node.id), ['viewport', 'second', 'elsewhere', 'content'])
  assert.deepEqual(moved.nodes[3], { ...page.nodes[1], parentId: 'elsewhere', x: 7, y: 11 })
  assert.deepEqual(moveContainer(page, 'second', -1).nodes.map(node => node.id), ['viewport', 'second', 'content', 'elsewhere'])
  assert.deepEqual(removeContainer(page, 'viewport').nodes.map(node => node.id), ['elsewhere'])
  const depth = nestedPage()
  depth.nodes = Array.from({ length: MAX_DEPTH }, (_, index) => makeContainer(`level-${index}`, index === 0 ? '' : `level-${index - 1}`))
  depth.nodes.push(makeContainer('outside'))
  assert.equal(reparentContainer(depth, 'outside', `level-${MAX_DEPTH - 1}`), depth)
  depth.nodes.at(-1).parentId = 'outside'
  assert.throws(() => normalizePrototype({ title: 'cycle', pages: [depth] }), /Invalid/)
})

test('draft insertion preserves selections, honors draft revisions and requires plain mode', () => {
  let call
  let revision = 10
  const input = {
    captureInsertion: () => ({ start: 2, end: 8, draftRev: revision }),
    insertText: (text, span) => { call = { text, span }; return span.draftRev === revision },
  }
  const path = `C:/workspace with spaces/prototypes/ui-prototype-${'1'.repeat(24)}.html`
  assert.equal(prepareReference(input, 'sending'), undefined)
  const insert = prepareReference(input, 'plain')
  assert.equal(insert('../outside.html'), false)
  assert.equal(call, undefined)
  assert.equal(insert(path), true)
  assert.deepEqual(call, { text: `\n@"${path}"\n`, span: { start: 8, end: 8, draftRev: 10 } })
  revision++
  assert.equal(insert(path), false)
})

test('drafts are isolated per session, retained across mounts and recover from storage failure', () => {
  const map = new Map()
  const storage = () => ({ getItem: key => map.get(key), setItem: (key, value) => map.set(key, value) })
  const initial = blankPrototype('UI prototype', 'Page 1')
  const a = createDraftStore(storage, 'a', initial)
  const b = createDraftStore(storage, 'b', initial)
  let events = 0
  const stop = a.subscribe(() => events++)
  a.commit(prototype())
  stop()
  a.commit(prototype())
  assert.equal(events, 1)
  assert.deepEqual(b.getSnapshot().document, initial)
  assert.deepEqual(createDraftStore(storage, 'a', initial).getSnapshot().document, normalizePrototype(prototype()))
  const off = createDraftStore(() => undefined, 'offline', initial)
  off.commit(prototype())
  assert.equal(off.getSnapshot().warning, 'draftSaveFailed')
  assert.deepEqual(off.getSnapshot().document, normalizePrototype(prototype()))
})

const policy = { mode: 'workspace-write', workspaceRoot: 'C:/workspace' }
function filesystem(options = {}) {
  const files = new Map()
  const calls = []
  return {
    files, calls,
    async resolve(path, { cwd } = {}) { return cwd ? options.resolved ?? `${cwd}/${path}` : path },
    async lstat(path) {
      if (path === 'prototypes') return options.folder
      return options.file ?? (files.has(`${policy.workspaceRoot}/${path}`) ? { type: 'file' } : undefined)
    },
    contains: (root, child) => child.startsWith(`${root}/`),
    processPath: path => path,
    async writeText(path, text, guard, signal, writePolicy) {
      calls.push({ guard, writePolicy })
      if (files.has(path)) throw Object.assign(new Error('Already created'), { code: 'FS_NOT_OBSERVED' })
      signal.throwIfAborted()
      files.set(path, text)
    },
    async readBytes(path, signal, maxBytes) {
      signal.throwIfAborted()
      const bytes = Buffer.from(files.get(path))
      if (bytes.length > maxBytes) throw new Error('Too large')
      return bytes
    },
  }
}

test('publishing creates one immutable workspace file and reuses identical snapshots', async () => {
  const fs = filesystem()
  const signal = new AbortController().signal
  const p = prototype()
  const [a, b] = await Promise.all([saveSnapshot(fs, policy, p, signal), saveSnapshot(fs, policy, p, signal)])
  assert.equal(a, b)
  assert.match(a, SNAPSHOT_PATH)
  assert.equal(fs.files.size, 1)
  assert.deepEqual(fs.calls[0], { guard: { kind: 'createIfAbsent' }, writePolicy: policy })
  assert.equal(await saveSnapshot(fs, policy, p, signal), a)
  p.title = '新版'
  assert.notEqual(await saveSnapshot(fs, policy, p, signal), a)
  assert.match(fs.files.get(a), /设置 &lt;原型&gt;/)
  fs.files.set(a, 'other data')
  await assert.rejects(saveSnapshot(fs, policy, prototype(), signal), /different file/)
  assert.equal(fs.files.get(a), 'other data')
})

test('publishing refuses read-only sessions, alias paths and closed occurrences', async () => {
  const signal = new AbortController().signal
  const fs = filesystem()
  await assert.rejects(saveSnapshot(fs, { ...policy, mode: 'read-only' }, prototype(), signal), /read-only/)
  await assert.rejects(saveSnapshot(filesystem({ folder: { type: 'symlink' } }), policy, prototype(), signal), /real directory/)
  await assert.rejects(saveSnapshot(filesystem({ file: { type: 'symlink' } }), policy, prototype(), signal), /regular file/)
  await assert.rejects(saveSnapshot(filesystem({ resolved: 'C:\\another/file' }), policy, prototype(), signal), /outside/)
  await assert.rejects(saveSnapshot(filesystem({ resolved: 'C:/workspace/another/file' }), policy, prototype(), signal), /link/)
  await assert.rejects(saveSnapshot(fs, policy, prototype(), AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(fs.calls.length, 0)
})

test('Host registers a disposable command that derives the workspace from the addressed session', async () => {
  const definitions = new Map()
  const disposers = []
  const fs = filesystem()
  const session = { header: { cwd: policy.workspaceRoot } }
  apply({ fs, sandboxPolicy: { resolve: input => { assert.equal(input.session, session); return policy } },
    commands: { register: entry => { definitions.set(entry.name, entry); return () => definitions.delete(entry.name) } },
    connection: { fetch: { register: entry => { definitions.set(entry.path, entry); return () => definitions.delete(entry.path) } } },
    effect: setup => { disposers.push(setup()) },
    inject() {},
  })
  const definition = definitions.get('alps-ui-prototype-save')
  assert.ok(definitions.has('/api/alps-dsh/ui-prototype/drafts'))
  assert.equal(definition.recordInput, false)
  const handler = definition.handler
  const rawInput = serializeSaveCommand(prototype()).slice('/alps-ui-prototype-save'.length)
  const req = { agent: { session }, rawInput, signal: new AbortController().signal }
  assert.equal((await handler(req)).kind, 'success')
  assert.equal((await handler({ ...req, agent: { session: { header: {} } } })).kind, 'error')
  for (const dispose of disposers) dispose()
  assert.equal(definitions.size, 0)
  assert.equal((await handler(req)).kind, 'error')
})
