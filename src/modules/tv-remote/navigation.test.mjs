import test from 'node:test'
import assert from 'node:assert/strict'
import { createNavigation } from './client/navigation.js'
import { fileUrlToResourceAddress } from './client/actions.js'
import { createGestureTracker } from './hid-map.js'
import { normalizeSettings } from './contract.js'

// Isolated DSH 0.3.0-rc.3 shapes. Rectangles move only inside their own
// scrollport. An unexpected scroll or synthetic click is directly observable.
class Element {
  constructor(tagName, attrs, top, left, parentElement) {
    Object.assign(this, { tagName, attrs, top, left, parentElement, children: [], isConnected: true,
      clientWidth: 80, clientHeight: 20, scrollHeight: 20, scrollTop: 0, clicks: 0 })
  }
  add(tag, attrs = {}, top = 0, left = 0) {
    const el = new Element(tag, attrs, top, left, this)
    this.children.push(el)
    return el
  }
  get firstElementChild() { return this.children[0] }
  getAttribute(name) { return this.attrs[name] ?? null }
  hasAttribute(name) { return name in this.attrs }
  click() { this.clicks++ }
  matches(selector) {
    return selector.split(',').some(part => {
      const [, tag, key, value] = /^(\w+|\*)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(part.trim())
      return (!tag || tag === '*' || tag.toUpperCase() === this.tagName) &&
        (!key || this.hasAttribute(key) && (value == null || this.attrs[key] === value))
    })
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  getBoundingClientRect() {
    const top = this.top - (this.sticky ? 0 : this.parentElement?.closest('[data-conversation-scroll]')?.scrollTop ?? 0)
    return { top, left: this.left, width: this.clientWidth, height: this.clientHeight, bottom: top + this.clientHeight }
  }
}

function fixture() {
  const doc = new Element('DOCUMENT', {}, 0, 0)
  doc.baseURI = 'https://offline.invalid/'
  const session = (id, variant = 'main') => {
    const view = doc.add('DIV', { 'data-conversation-content': '', 'data-conversation-session': id, 'data-conversation-variant': variant })
    const root = view.add('DIV', { 'data-conversation-scroll': '' })
    Object.assign(root, { clientHeight: 500, scrollHeight: 2000 })
    root.add('DIV', { 'data-chat-flow': '' })
    const seat = root.add('DIV', { 'data-composer-seat': '' }, 400)
    seat.sticky = true
    seat.add('BUTTON')
    return root
  }
  session('other')
  session('s', 'embedded')
  const root = session('s')
  const flow = root.children[0]
  const row = (type, top) => flow.add('DIV', { 'data-chat-flow-kind': type, 'data-chat-flow-key': `row-${top}` }, top)
  const user = row('user', 10)
  const reply = row('assistant-step', 90)
  const messages = reply.add('DIV', { 'data-text-interaction-source': '' }, 90)
  const state = { id: 's', mounted: 's', zone: 'center', expanded: false, full: false, calls: [], left: 0, menus: 0 }
  const tasks = new Map()
  let now = 0, count = 0
  function advance(ms) {
    const end = now + ms
    while (tasks.size) {
      const [id, { at, fn }] = [...tasks].sort((a, b) => a[1].at - b[1].at)[0]
      if (at > end) break
      tasks.delete(id)
      now = at
      fn()
    }
    now = end
  }
  let serial = 0
  const tabs = []
  const sidebarRight = {
    mounted: { getSnapshot: () => state.mounted },
    tabsIn: sid => sid === 's' ? tabs : [],
    active: () => tabs.find(t => t.id === state.active),
    focus: id => { state.active = id },
    isExpanded: () => state.expanded,
    toggleExpanded() { state.expanded = !state.expanded },
    isFullscreen: () => state.full,
    enterFullscreen() { state.expanded = state.full = true },
    exitFullscreen() { state.full = false },
    tabDomain: { occurrence: (_, tab) => tab.life },
    openResource(address, options) {
      state.calls.push({ address, options })
      if (options.replaceTab) this.closeIn('s', options.replaceTab)
      const tab = { id: `temp-${++serial}`, contentId: address, revision: 1 }
      tab.life = { signal: { aborted: false }, navigation: { getSnapshot: () => ({ revision: tab.revision }) } }
      tabs.push(tab)
      state.active = tab.id
      state.expanded = true
    },
    closeIn(sid, id) {
      assert.equal(sid, 's')
      assert.match(id, /^temp-/)
      tabs.splice(tabs.findIndex(tab => tab.id === id), 1)
      if (!tabs.length) state.full = state.expanded = false
    },
  }
  const nav = createNavigation({
    ctx: { sidebarRight }, doc, win: { getComputedStyle: () => ({ overflowY: 'auto' }),
      getSelection: () => ({ selectAllChildren: el => { state.code = el } }) },
    getSessionId: () => state.id, getCwd: () => 'D:\\work', fileUrlToResourceAddress,
    onLeft: () => { state.left++ }, onZone: zone => { state.zone = zone }, openMenu: () => { state.menus++ },
    mark: (el, kind) => { state.focus = el; state.kind = kind }, clearMark: () => { state.focus = null },
    setTimer(fn, ms) { tasks.set(++count, { at: now + ms, fn }); return count }, clearTimer: id => tasks.delete(id),
  })
  const press = (key, phase) => nav.handle(key.includes('.') ? key : `context.${key}`, { phase })
  return { nav, doc, session, root, state, row, user, reply, messages, sidebarRight, tabs, tasks, advance, press }
}

test('main chat only: document order, shallowest headings per reply, code and buttons, inert anchors', () => {
  const { nav, root, state, row, user, reply, messages, press } = fixture()
  assert.equal(nav.getRoot(), root)
  const h1 = messages.add('H2', {}, 150)
  const first = messages.add('A', { href: 'https://example.invalid' }, 190)
  messages.add('H3', {}, 230)
  messages.add('BUTTON', { disabled: '' }, 250)
  messages.add('DIV', { hidden: '' }, 260).add('BUTTON')
  messages.add('DIV', { 'data-approval-key': 'never' }).add('BUTTON')
  messages.add('DIV', { 'data-chat-flow': '', 'data-step-process-content': '' }).add('BUTTON')
  const second = messages.add('BUTTON', {}, 270)
  const code = messages.add('DIV', { 'data-code-block-content': '' }, 330)
  code.add('PRE')
  const h2 = messages.add('H2', {}, 540)
  row('assistant-step', 590).attrs['data-chat-group-part'] = 'reasoning'
  const newReply = row('assistant-step', 600)
  const h3 = newReply.add('H3', {}, 650)
  for (const el of [user, reply, h1, first, second, code, h2, newReply, h3]) {
    assert.ok(press('down'))
    assert.equal(state.focus, el)
    assert.equal(state.kind, [first, second, code].includes(el) ? 'action' : 'anchor')
    if (el !== first) press('confirm')
  }
  assert.equal(state.code, code)
  assert.equal(second.clicks, 1)
  assert.equal(user.clicks + reply.clicks + h1.clicks + h2.clicks + h3.clicks, 0)
  assert.equal(root.scrollTop, 650 - 400 * 0.2)
  press('prevAnchor'); press('prevAnchor'); press('prevAnchor')
  assert.equal(state.focus, h1)
  press('nextAnchor')
  assert.equal(state.focus, h2)
  press('confirmDouble')
  assert.equal(root.scrollTop, 1500)
  press('chat.scrollTop')
  assert.equal(root.scrollTop, 0)
})

test('011B 402 arrow replay moves real navigation focus and never activates adjacent controls', t => {
  const { nav, state, messages, press } = fixture()
  const left = messages.add('BUTTON', {}, 180, 50)
  const right = messages.add('BUTTON', {}, 181, 180)
  press('down'); press('down'); press('down'); press('right')
  assert.equal(state.focus, right)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tracker = createGestureTracker({ getSettings: () => normalizeSettings({}),
    onAction: msg => nav.handle(msg.action, msg) })
  t.after(() => { tracker.dispose(); nav.dispose() })
  let ts = 100
  // Real usage sequence from the isolated 402 run, synthetic timing, no live input.
  for (const [usage, expected] of [[0x42,left],[0x43,right],[0x44,left],[0x45,right]]) {
    const msg = { source: 'bth-402', stream: 402, page: 12, usage, dshForeground: true }
    tracker.handleKey({ ...msg, edge: 'down', ts })
    t.mock.timers.tick(85)
    tracker.handleKey({ ...msg, edge: 'up', ts: ts + 85 })
    t.mock.timers.tick(500)
    assert.equal(state.focus, expected)
    ts += 585
  }
  assert.equal(left.clicks + right.clicks, 0)
  assert.equal(state.left, 0)
})

test('row navigation precedes region changes, stale controls and ambiguous views never activate', () => {
  const { nav, state, session, messages, press } = fixture()
  const a = messages.add('BUTTON', {}, 180, 50)
  const b = messages.add('BUTTON', {}, 181, 180)
  press('down'); press('down'); press('down'); press('right')
  assert.equal(state.focus, b)
  press('left')
  assert.equal(state.focus, a)
  press('left'); press('menu')
  assert.equal(state.left, 1)
  assert.equal(state.menus, 1)
  a.disabled = true
  press('confirm')
  a.disabled = false
  a.attrs['aria-label'] = 'different control'
  press('confirm')
  session('s')
  assert.equal(nav.getRoot(), null)
  assert.equal(press('confirm'), false)
  assert.equal(a.clicks + b.clicks, 0)
})

test('accelerated long press, no second scroll on release, stop on suspend, reset or session change', () => {
  const { root, state, tasks, messages, advance, press, nav } = fixture()
  const headings = Array.from({ length: 14 }, (_, i) => messages.add('H2', {}, 100 * i + 120))
  press('scrollDown', 'long')
  advance(96)
  const first = root.scrollTop
  advance(96)
  const end = root.scrollTop
  assert.ok(end > first * 2)
  press('scrollDown', 'longEnd')
  const near = headings.sort((a, b) => Math.abs(a.top - end - 200) - Math.abs(b.top - end - 200))[0]
  assert.equal(state.focus, near)
  advance(500)
  assert.equal(root.scrollTop, end)
  press('scrollUp', 'long')
  const saved = root.scrollTop
  nav.suspend()
  assert.equal(tasks.size, 0)
  assert.equal(state.focus, null)
  root.scrollTop = 1000
  nav.resume()
  assert.equal(root.scrollTop, saved)
  assert.equal(state.focus, near)
  press('scrollDown', 'long'); state.id = 'other'; advance(100)
  assert.equal(tasks.size, 0)
  state.id = 's'; press('scrollUp', 'long'); nav.reset()
  assert.equal(tasks.size, 0)
  assert.equal(press('scrollUp', 'longEnd'), false)
})

test('debounced file previews replace only their own tab and restore expansion, original tab and fullscreen', () => {
  const { state, messages, tabs, advance, press, nav } = fixture()
  const existing = { id: 'existing', contentId: 'dsh-resource://file/session/s/f3.js' }
  tabs.push(existing)
  state.active = existing.id
  for (const i of [1, 2, 3]) messages.add('A', { href: `file:///D:/work/f${i}.js#L12` }, i * 40 + 110)
  const card = messages.add('DIV', { 'data-presented-file': '' }).add('BUTTON', { title: 'D:\\work\\a b.png' }, 310)
  press('chat.linkNext'); advance(200); press('chat.linkNext'); advance(200); press('chat.linkNext'); advance(299)
  assert.equal(state.calls.length, 0)
  advance(1)
  assert.deepEqual(state.calls, [{ address: existing.contentId, options: { kind: 'text', revealIfOpened: false, params: { line: 12 } } }])
  press('down'); advance(300)
  assert.equal(state.calls[1].options.replaceTab, 'temp-1')
  assert.equal(state.calls[1].address, 'dsh-resource://file/session/s/a%20b.png')
  assert.equal(tabs.length, 2)
  press('confirm')
  assert.equal(state.calls.length, 2)
  assert.equal(card.clicks, 0)
  assert.equal(state.zone, 'rightbar')
  assert.equal(state.full, true)
  press('back')
  assert.equal(state.full, false)
  assert.equal(state.expanded, true)
  press('back')
  assert.equal(state.expanded, false)
  assert.equal(state.active, 'existing')
  assert.deepEqual(tabs, [existing])
  assert.equal(state.focus, card)
  state.expanded = state.full = true
  press('chat.linkPrev'); advance(300)
  press('chat.linkOpen')
  nav.dispose()
  assert.deepEqual(tabs, [existing])
  assert.equal(state.expanded && state.full, true)
  assert.equal(press('confirm'), false)
})

test('dwell never clicks or follows external, scripted, traversal, network, cross-session or stale targets', () => {
  const { state, messages, press, advance, nav, tasks } = fixture()
  for (const href of ['https://example.invalid', 'javascript:alert(0)', 'file:///D:/work/demo.html', 'file://server/share',
    'file:///D:/elsewhere/f.js', 'dsh-resource://file/session/s/%2e%2e/file', 'dsh-resource://file/session/other/a.js']) {
    const link = messages.add('A', { href }, 180)
    press('chat.linkNext'); advance(400)
    assert.equal(state.focus, link)
    assert.equal(link.clicks, 0)
  }
  const el = messages.add('A', { href: 'file:///D:/work/ok.js' }, 200)
  press('chat.linkNext'); el.isConnected = false; advance(400)
  el.isConnected = true
  nav.reset(); press('chat.linkPrev'); state.id = 'other'; advance(400)
  state.id = 's'; nav.reset(); press('chat.linkPrev'); nav.suspend(); advance(400); nav.resume()
  nav.reset(); press('chat.linkPrev'); nav.dispose(); advance(400)
  assert.equal(state.calls.length, 0)
  assert.equal(tasks.size, 0)
})

test('native Markdown buttons and local images map only to safe workspace resources, user navigation revokes ownership', () => {
  const { state, messages, tabs, press, advance, nav } = fixture()
  const file = messages.add('BUTTON', { tabindex: '0', title: 'dir/test.txt' }, 120)
  file.add('svg')
  const img = messages.add('BUTTON', {}, 190)
  img.add('IMG', { src: 'https://offline.invalid/api/file?path=D%3A%5Cwork%5Cimage.jpg' }, 190)
  messages.add('BUTTON', {}, 260).add('IMG', { src: 'https://other.invalid/api/file?path=D%3A%5Cwork%5Cno.jpg' })
  press('chat.linkNext'); advance(300)
  press('down'); advance(300)
  assert.equal(state.focus, img)
  press('down'); advance(300)
  assert.deepEqual(state.calls.map(c => c.address), ['dsh-resource://file/session/s/dir/test.txt', 'dsh-resource://file/session/s/image.jpg'])
  tabs[0].revision++
  nav.reset()
  assert.equal(tabs.length, 1)
})

test('rightbar uses only the mounted active tab body, supports tab cycle, independent scroll and fullscreen', () => {
  const { state, tabs, doc, root, advance, press } = fixture()
  tabs.push({ id: 'a' }, { id: 'b' })
  state.active = 'b'
  const body = (sid, id) => {
    const owner = doc.add('DIV', { 'data-sidebar-right-session': sid, 'data-sidebar-right-open': '' })
    const pane = owner.add('DIV', { 'data-sidebar-right-tab': id })
    const content = pane.add('DIV', { 'data-textpreview-body': '' })
    Object.assign(content, { clientHeight: 400, scrollHeight: 2400 })
    return content
  }
  const inactive = body('other', 'b')
  const active = body('s', 'b')
  press('right')
  press('down')
  assert.equal(active.scrollTop, 260)
  press('scrollDown', 'long'); advance(120); press('scrollDown', 'longEnd')
  assert.ok(active.scrollTop > 260)
  press('nextAnchor'); assert.equal(active.scrollTop, 2000)
  press('prevAnchor'); assert.equal(active.scrollTop, 0)
  assert.equal(inactive.scrollTop + root.scrollTop, 0)
  press('right'); assert.equal(state.active, 'a')
  press('rightbar.tabPrev'); assert.equal(state.active, 'b')
  press('confirm'); assert.ok(state.full)
  press('left'); assert.ok(!state.full && state.expanded && state.zone === 'center')
  press('right'); press('back'); assert.ok(!state.expanded && state.zone === 'center')
  press('rightbar.fullscreen'); press('rightbar.close')
  assert.ok(!state.full && !state.expanded)
  state.mounted = 'other'
  assert.equal(press('rightbar.open'), false)
  assert.equal(state.expanded, false)
})

test('boxless wrappers preserve heading anchors without activating their child', () => {
  const { root, press, messages, state } = fixture()
  const heading = messages.add('H2', {}, 300)
  const child = heading.add('BUTTON', {}, 300)
  for (const el of [heading, root.children[0]]) {
    el.ownerDocument = { defaultView: { getComputedStyle: () => ({ display: 'contents' }) } }
    el.clientWidth = el.clientHeight = 0
  }
  press('nextAnchor'); press('nextAnchor'); press('nextAnchor'); press('confirm')
  assert.equal(state.kind, 'anchor')
  assert.equal(state.focus, child)
  assert.equal(child.clicks, 0)
})

test('longEnd matches the owning physical press, not an old release or an unrelated action', () => {
  const { nav, root, advance, tasks } = fixture()
  const send = (phase, pressId) => nav.handle('context.scrollDown', { phase, pressId })
  send('long', 1); send('long', 2)
  const before = root.scrollTop
  assert.equal(send('longEnd', 1), false)
  assert.equal(nav.handle('context.confirm', { phase: 'longEnd', pressId: 2 }), false)
  advance(100)
  assert.ok(root.scrollTop > before)
  assert.equal(send('longEnd', 2), true)
  assert.equal(tasks.size, 0)
})

test('unsupported tab lifetimes and occluded targets cannot open or click anything', () => {
  const { doc, sidebarRight, messages, state, press, advance } = fixture()
  delete sidebarRight.tabDomain
  messages.add('A', { href: 'file:///D:/work/ok.js' }, 200)
  press('chat.linkNext'); advance(300); press('confirm')
  assert.equal(state.calls.length, 0)
  const next = messages.add('BUTTON', {}, 270)
  next.contains = () => false
  doc.elementFromPoint = () => null
  press('down'); press('confirm')
  assert.equal(next.clicks, 0)
})

test('a session hand-off never uses the previous session’s tab id as replaceTab', () => {
  const { doc, state, messages, press, advance, nav, tabs } = fixture()
  messages.add('A', { href: 'file:///D:/work/a.js' }, 170)
  press('chat.linkNext'); advance(300)
  assert.equal(tabs.length, 1)
  const other = doc.querySelector('[data-chat-flow]')
  other.add('A', { href: 'file:///D:/work/b.js' }, 170)
  state.id = state.mounted = 'other'
  press('chat.linkNext'); advance(300)
  assert.equal(state.calls.length, 1)
  nav.reset()
  assert.equal(tabs.length, 0)
  assert.equal(state.expanded, false)
})
