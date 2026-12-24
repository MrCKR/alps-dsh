import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequestController } from './client/requests.js'
import { createRemoteActionController } from './client/actions.js'

// Deliberately no real sessions, Browser, React internals, or network. Model
// the rc.3 composer overlay and just the selectors used by the adapter.
function fixture() {
  const listeners = new Set(), pending = new Map(), frames = new Map(), boxes = new Map()
  const log = [], decisions = [], toasts = []
  let observer, pressed = 0, nextFrame = 0
  const state = { id: 'main', focused: true, marked: null, covered: false }
  const doc = {
    hasFocus: () => state.focused,
    elementFromPoint: x => state.covered ? null : boxes.get(x),
  }
  class Field {
    get value() { return this.text || '' }
    set value(value) { this.text = value }
  }
  const win = {
    HTMLTextAreaElement: Field, Event,
    KeyboardEvent: class extends Event {
      constructor(type, init) { super(type, init); this.key = init.key }
    },
    MutationObserver: class {
      constructor(fn) { this.notify = fn }
      observe() { observer = this.notify }
      disconnect() { observer = null }
    },
    requestAnimationFrame(fn) { frames.set(++nextFrame, fn); return nextFrame },
    cancelAnimationFrame(id) { frames.delete(id) },
  }
  function node(attrs = {}, children = {}, target = {}) {
    const x = boxes.size * 20 + 10
    boxes.set(x, target)
    return Object.assign(target, {
      attrs, children, isConnected: true, scrollTop: 0,
      closest: () => null, contains: () => false,
      getBoundingClientRect: () => ({ left: x - 10, top: 0, bottom: 20, width: 20, height: 20 }),
      getAttribute: key => attrs[key] ?? null,
      querySelectorAll: selector => children[selector] || [],
      querySelector: selector => children[selector]?.[0] || null,
    })
  }
  const seat = node(), content = node({ 'data-conversation-variant': 'main', 'data-conversation-session': state.id })
  const root = node({}, { ':scope > [data-composer-seat]': [seat] })
  root.closest = selector => selector === '[data-conversation-content]' ? content : null
  const source = {
    getSnapshot: () => pending,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const dict = { allowOnce: 'Allow once', reject: 'Reject', 'nav.prev': 'Previous', 'nav.next': 'Next',
    'action.skip': 'Skip', submit: 'Submit', 'error.incomplete': 'Incomplete' }
  const controller = createRequestController({
    ctx: { uiSession: { pendingInteractions: source }, locale: { bind: () => key => dict[key] } },
    doc, win, getSessionId: () => state.id, getRoot: () => root,
    mark: target => { state.marked = target }, clearMark: () => { state.marked = null },
    onTakeover: () => log.push('takeover'), onRestore: () => log.push('restore'), showToast: text => toasts.push(text),
  })
  function mount(...cards) {
    seat.children['[data-approval-key], [data-question-key]'] = cards
    observer?.()
  }
  function publish(req, id = req?.sessionId || 'main') {
    if (req) pending.set(id, req)
    else pending.delete(id)
    for (const fn of listeners) fn()
  }
  function button(name, fn) {
    return Object.assign(node(), { textContent: name, click: fn })
  }
  function approval(id = 'main', key = 'approval:1') {
    const req = { kind: 'approval', sessionId: id, answerable: true, key }
    function settle(decision) { decisions.push(decision); req.answerable = false }
    const allow = button('Allow once', () => settle('allowed-once'))
    const reject = button('Reject', () => settle('rejected'))
    // Reverse the order and place an unrelated button in the detail region.
    const actions = node({}, { button: [allow, reject] })
    const detail = node({}, { button: [button('Allow once', () => assert.fail('clicked detail'))] })
    detail.nextElementSibling = actions
    const card = node({ 'data-approval-key': key, 'aria-busy': 'false' }, { '[data-approval-scroll]': [detail] })
    return { req, card, actions, allow, reject }
  }
  function question(counts = [2, 2]) {
    const status = { index: 0, channel: 'waterfall', closed: false, submits: 0, choices: 0, edits: 0 }
    const req = { kind: 'question', key: 'question:main:call', sessionId: state.id, snapshot: () => status,
      questions: counts.map((n, i) => ({ options: Array(n).fill({}), multiSelect: i === 1 })) }
    const pages = counts.map(() => ({ selected: new Set(), text: '' }))
    const section = node(), body = node(), footer = node()
    const card = node({ 'data-question-key': req.key }, { ':scope > section': [section] })
    section.children[':scope > [data-question-scroll]'] = [body]
    section.children[':scope > footer'] = [footer]
    function submit() {
      const missing = pages.findIndex(p => !p.selected.size && !p.text.trim() && !p.skipped)
      if (missing < 0) status.submits++
      else render(missing)
    }
    function render(i) {
      const page = pages[i], multi = req.questions[i].multiSelect
      status.index = i
      section.attrs['aria-labelledby'] = `question-${req.key}-${i}`
      const group = node()
      body.children[`:scope > [role="${multi ? 'group' : 'radiogroup'}"]`] = [group]
      page.options = req.questions[i].options.map((_, j) => {
        const option = button(`choice ${j}`, () => {
          status.choices++
          if (!multi) { page.selected.clear(); page.text = '' }
          if (page.selected.has(j)) page.selected.delete(j)
          else page.selected.add(j)
          render(multi ? i : Math.min(i + 1, pages.length - 1))
        })
        option.attrs['aria-checked'] = String(page.selected.has(j))
        option.dispatchEvent = event => {
          assert.equal(event.key, 'Enter'); assert.equal(event.type, 'keydown'); assert.ok(event.bubbles)
          submit()
        }
        return option
      })
      group.children[`:scope > [data-option-row] > button[role="${multi ? 'checkbox' : 'radio'}"]`] = page.options
      const field = node({}, {}, new Field())
      field.value = page.text
      field.dispatchEvent = event => {
        assert.equal(event.type, 'input'); assert.ok(event.bubbles)
        if (!multi) page.selected.clear()
        page.text = field.value
        status.edits++
      }
      group.children.textarea = [field]
      const prev = button('', () => render(i - 1)), next = button('', () => render(i + 1))
      prev.attrs['aria-label'] = 'Previous'; next.attrs['aria-label'] = 'Next'
      prev.disabled = i === 0; next.disabled = i === pages.length - 1
      const skip = button('Skip', () => {
        page.skipped = true
        if (next.disabled) submit()
        else render(i + 1)
      })
      footer.children.button = [prev, next, skip, button(next.disabled ? 'Submit' : 'Next', next.disabled ? submit : () => assert.fail('used footer Next'))]
      observer?.()
    }
    render(0)
    mount(card)
    publish(req)
    return { status, pages, req, card, render }
  }
  function press(action, overrides = {}) {
    const phase = action === 'context.confirmDouble' ? 'double' : 'short'
    const firstPressId = phase === 'double' ? ++pressed : undefined
    const msg = { physical: true, buttonId: 'select', phase, firstPressId, pressId: ++pressed, ...overrides }
    if (firstPressId) controller.refresh({ ...msg, pressId: firstPressId, edge: 'down' })
    controller.refresh({ ...msg, edge: 'down' })
    return controller.handle(action, msg)
  }
  function voice(state, voiceId, text, physical = true) {
    return controller.handleVoice({ state, voiceId, text, physical, releaseAction: 'send' })
  }
  function flush() {
    for (let i = 0; frames.size; i++) {
      assert.ok(i < 20)
      const [id, fn] = frames.entries().next().value
      frames.delete(id)
      fn()
    }
  }
  return { controller, state, listeners, pending, log, decisions, content, toasts, approval, question, mount, publish, press, voice, flush, root, doc, win, source, dict }
}

test('router fences held, delayed, replayed and background OK across main-view takeovers', () => {
  const f = fixture()
  f.controller.dispose()
  f.doc.querySelectorAll = selector => selector === '[data-conversation-scroll]' ? [f.root] : []
  f.doc.querySelector = () => null
  const ctrl = createRemoteActionController({ ctx: { uiSession: { pendingInteractions: f.source },
    locale: { bind: () => key => f.dict[key] } }, doc: f.doc, win: f.win })
  ctrl.setBridge({ sessionId: 'main' })
  const raw = (pressId, edge, dshForeground = true) => ctrl.handleServerEvent({ type: 'raw-key',
    key: { pressId, edge, buttonId: 'select', ts: Date.now() + 1, dshForeground } })
  const accept = pressId => ctrl.handleServerEvent({ type: 'action', phase: 'short',
    action: 'context.confirm', buttonId: 'select', pressId, physical: true })
  const a = f.approval()
  raw(1, 'down'); raw(1, 'up'); raw(2, 'down')
  f.mount(a.card); f.publish(a.req)
  assert.equal(ctrl.getState().requestHint, 'once')
  accept(1); raw(2, 'up'); accept(2)
  raw(3, 'down', false); raw(3, 'up', false); accept(3)
  ctrl.runAction('context.confirm')
  assert.deepEqual(f.decisions, [])
  raw(4, 'down'); raw(4, 'up'); accept(4); accept(4)
  assert.deepEqual(f.decisions, ['allowed-once'])
  ctrl.dispose()
  assert.equal(f.listeners.size, 0)
})

test('only the elected main-session approval takes over, even before the overlay mounts', () => {
  const f = fixture(), bg = f.approval('other', 'approval:9'), a = f.approval()
  f.mount(bg.card); f.publish(bg.req)
  assert.equal(f.controller.isActive(), false)
  assert.equal(f.press('context.confirm'), false)
  f.publish(a.req)
  assert.deepEqual(f.log, ['takeover'])
  assert.equal(f.press('context.confirm'), true)
  assert.deepEqual(f.decisions, [])
  f.mount(a.card)
  assert.equal(f.state.marked, a.allow)
  f.press('context.confirm')
  assert.deepEqual(f.decisions, ['allowed-once'])
  f.publish(null)
  assert.deepEqual(f.log, ['takeover', 'restore'])
  assert.equal(f.state.marked, null)
  assert.equal(f.controller.isActive(), false)
})

test('back suspends without rejection, re-entry consumes OK, left/right choose only one-shot outcomes', () => {
  const f = fixture(), a = f.approval()
  f.mount(a.card); f.publish(a.req)
  f.press('context.back')
  assert.equal(f.press('context.up'), false)
  assert.equal(f.controller.isActive(), false)
  f.press('context.confirm')
  assert.equal(f.controller.isActive(), true)
  assert.deepEqual(f.decisions, [])
  f.press('context.left'); assert.equal(f.state.marked, a.reject)
  f.press('context.right'); assert.equal(f.state.marked, a.allow)
  f.press('context.left'); f.press('context.confirm')
  assert.deepEqual(f.decisions, ['rejected'])
  f.publish(null)
  assert.deepEqual(f.log, ['takeover', 'restore', 'takeover', 'restore'])
})

test('no guessed, persistent, stale, obscured, disabled, or off-session approval', () => {
  for (const mutate of [
    (f, a) => { a.allow.textContent = 'Always allow' },
    (f, a) => { a.actions.children['input, [role="checkbox"]'] = [{}] },
    (f, a) => { a.actions.children.button.push(a.allow) },
    (f, a) => { a.card.attrs['aria-busy'] = 'true' },
    (f, a) => { a.allow.disabled = true },
    (f, a) => { a.allow.isConnected = false },
    (f, a) => { a.allow.checkVisibility = () => false },
    (f, a) => { a.req.answerable = false },
    (f, a) => { f.mount(a.card, a.card) },
    f => { f.state.covered = true }, f => { f.state.focused = false },
    f => { f.content.attrs['data-conversation-variant'] = 'embedded' },
    f => { f.content.attrs['data-conversation-session'] = 'other' },
    f => { f.state.id = 'other' },
  ]) {
    const f = fixture(), a = f.approval()
    f.mount(a.card); f.publish(a.req); mutate(f, a); f.press('context.confirm')
    assert.deepEqual(f.decisions, [], String(mutate))
  }
})

test('simulated, held, double, repeated or legacy shortcuts cannot approve', () => {
  const f = fixture(), a = f.approval()
  f.mount(a.card); f.publish(a.req)
  for (const overrides of [{ physical: false }, { repeat: true }, { phase: 'long' }, { buttonId: 'ui' }, { pressId: null }]) {
    f.press('context.confirm', overrides)
  }
  for (const action of ['approval.allow', 'approval.reject', 'approval.toggleRemember', 'context.confirmDouble', 'input.submit']) f.press(action)
  assert.deepEqual(f.decisions, [])
})

test('a physical down must see the same live request and target as the delayed action', () => {
  const f = fixture(), a = f.approval(), b = f.approval('main', 'approval:2')
  const key = { edge: 'down', buttonId: 'select', pressId: 101, physical: true, phase: 'short' }
  f.controller.refresh(key)
  f.mount(a.card); f.publish(a.req)
  f.controller.handle('context.confirm', key)
  f.controller.refresh({ ...key, pressId: 102 })
  f.mount(b.card); f.publish(b.req)
  f.controller.handle('context.confirm', { ...key, pressId: 102 })
  f.mount(); f.controller.refresh({ ...key, pressId: 103 }); f.mount(b.card)
  f.controller.handle('context.confirm', { ...key, pressId: 103 })
  f.controller.refresh({ ...key, pressId: 104 }); f.press('context.left')
  f.controller.handle('context.confirm', { ...key, pressId: 104 })
  assert.deepEqual(f.decisions, [])
})

test('shared application-consent card cannot be mistaken for an allow-once tool request', () => {
  const f = fixture(), a = f.approval('main', 'question:main:cua')
  f.mount(a.card)
  f.publish({ kind: 'question', key: a.req.key, sessionId: 'main', snapshot: () => ({ closed: false, channel: 'waterfall' }),
    questions: [{ id: 'cua-app-access', intent: { kind: 'approval', approve: 'Allow for this session' } }] })
  f.press('context.confirm')
  assert.deepEqual(f.decisions, [])
})

test('native single choice advances; multiple choice toggles; double OK validates without choosing', () => {
  const f = fixture(), q = f.question()
  f.press('context.right'); assert.equal(q.status.index, 1)
  f.press('context.confirmDouble')
  assert.equal(q.status.index, 0); assert.equal(q.status.choices, 0); assert.equal(q.status.submits, 0)
  f.press('context.down'); f.press('context.confirm')
  assert.deepEqual([...q.pages[0].selected], [1]); assert.equal(q.status.index, 1)
  f.press('question.toggle'); f.press('context.up'); f.press('context.confirm')
  assert.deepEqual([...q.pages[1].selected], [0, 1]); assert.equal(q.status.index, 1)
  f.press('question.skip'); assert.equal(q.status.submits, 0)
  f.press('question.prev'); f.press('question.next'); f.press('context.left')
  assert.equal(q.status.index, 0)
  f.press('context.confirmDouble')
  assert.equal(q.status.choices, 3); assert.equal(q.status.submits, 1)
})

test('voice appends only final text to this question and never submits, even in send mode', () => {
  const f = fixture(), q = f.question()
  f.press('context.right'); f.press('context.confirm')
  for (const id of [1, 2]) {
    assert.equal(f.voice('recording', id), true)
    f.voice('partial', id, 'ignore')
    f.voice('final', id, ' 段落' + id)
  }
  assert.equal(q.pages[1].text, '段落1 段落2'); assert.deepEqual([...q.pages[1].selected], [0])
  assert.equal(q.status.edits, 2); assert.equal(q.status.submits, 0)
  assert.equal(f.controller.handleVoice({ action: 'voice.doubleTap' }), true)
  assert.equal(f.press('voice.doubleTap'), true)
  f.press('question.submit')
  assert.equal(q.status.index, 1); assert.equal(q.status.submits, 0)
  f.press('context.confirmDouble')
  assert.equal(q.status.index, 0); assert.equal(q.status.submits, 0)
})

test('voice cannot migrate after navigation, expiry, takeover loss, cancellation or session change', () => {
  const f = fixture(), q = f.question()
  f.voice('recording', 1); f.press('question.next'); f.voice('final', 1, 'wrong')
  f.voice('recording', 2); f.voice('cancelled', 2); f.voice('final', 2, 'wrong')
  f.voice('recording', 3, '', false); f.voice('final', 3, 'wrong')
  f.voice('recording', 4); f.controller.suspend(); f.press('context.confirm'); f.voice('final', 4, 'wrong')
  f.voice('recording', 5); q.status.channel = 'none'; f.voice('final', 5, 'wrong')
  q.status.channel = 'waterfall'; f.voice('recording', 6)
  f.state.id = 'other'; f.controller.refresh()
  assert.equal(f.voice('final', 6, 'wrong'), true)
  assert.equal(f.voice('recording', 7), false)
  assert.equal(q.status.edits, 0); assert.equal(q.status.submits, 0)
})

test('text-only batch stops at missing answer, and pending traversal is cancellable', () => {
  const f = fixture(), q = f.question([0, 0])
  f.press('context.right'); f.press('context.confirmDouble'); f.flush()
  assert.equal(q.status.index, 0); assert.equal(q.status.submits, 0); assert.deepEqual(f.toasts, ['Incomplete'])
  f.voice('recording', 1); f.voice('final', 1, 'a'); f.press('question.next')
  f.voice('recording', 2); f.voice('final', 2, 'b')
  f.press('context.confirm'); assert.equal(q.status.submits, 0)
  f.press('question.submit'); f.flush(); assert.equal(q.status.submits, 0)
  f.press('context.confirmDouble'); f.flush(); assert.equal(q.status.submits, 1)
  f.press('context.confirmDouble'); f.controller.dispose(); f.flush()
  assert.equal(q.status.submits, 1); assert.equal(f.listeners.size, 0)
  assert.equal(f.state.marked, null); assert.equal(f.press('context.confirm'), false)
})
