import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionNavigation, en, zh } from './client/session-nav.js'

function record(role, value, kind = role === 'user' ? 'user' : 'model') {
  const message = { role, source: { kind }, content: [{ type: 'text', text: value }] }
  return { type: 'event', event: {
    type: `${role}/message`, surfaceOp: 'append', data: role === 'user' ? message : { message },
  } }
}

function page(...records) { return { ok: true, value: { cursor: 10, records, hasMore: false } } }

function fixture() {
  const rows = [
    { id: 'a', title: 'A', updatedAt: 10 }, { id: 'b', title: 'B', updatedAt: 20 },
    { id: 'c', displayTitle: 'C', updatedAt: 5 }, { id: 'd', title: 'D' }, { id: 'e', title: 'E' },
    { id: 'child', origin: 'subagent', parentId: 'a' }, { id: 'side', origin: 'side', parentId: 'a' },
    { id: 'hidden', blank: true }, { id: 'archive' },
  ]
  const list = {
    ids: rows.map(row => row.id), phase: 'ready',
    byId: { ...Object.fromEntries(rows.map(row => [row.id, row])), stale: { id: 'stale' } },
  }
  const workspaces = {
    items: [
      { workspaceId: 'one', title: 'One', sessionIds: ['a', 'b', 'c', 'hidden', 'child', 'side', 'archive'] },
      { workspaceId: 'empty', title: 'Empty', sessionIds: [] },
      { workspaceId: 'two', title: 'Two', sessionIds: ['d'] },
    ],
    archivedSessionIds: ['archive'], pinnedSessionIds: [], phase: 'ready',
  }
  const actions = []
  const reads = []
  const toasts = []
  const patches = []
  const timers = new Map()
  let current = 'a'
  let next = 0
  let now = 0
  const ctx = {
    remote: { session: { events(request, signal) {
      return new Promise((resolve, reject) => reads.push({ request, signal, resolve, reject }))
    } } },
    uiWorkspace: {
      openSession: id => actions.push(['open', id]), startSession: id => actions.push(['new', id]),
      openWorkspace: id => actions.push(['unexpected', id]),
    },
  }
  const nav = createSessionNavigation({
    ctx, getSessionId: () => current, getSessions: () => list, getWorkspaces: () => workspaces,
    patch: change => patches.push(change.sessionNav), onClose: committed => actions.push(['close', committed]),
    t: key => en[key], showToast: message => toasts.push(message),
    setTimer(fn, delay) { timers.set(next, { fn, at: now + delay }); return next++ },
    clearTimer(id) { timers.delete(id) },
  })
  function advance(ms) {
    const end = now + ms
    while (timers.size) {
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (timer.at > end) break
      now = timer.at
      timers.delete(id)
      timer.fn()
    }
    now = end
  }
  return {
    nav, list, workspaces, actions, reads, patches, toasts, timers, advance, ctx,
    setCurrent(id) { current = id },
    get state() { return patches.at(-1) },
    get selected() { return this.state.items[this.state.index]?.id },
    press(name, phase) { return nav.handle(`context.${name}`, { phase }) },
  }
}

test('starts on the active row, filters as DSH does and waits 300 ms on the last target only', async () => {
  const f = fixture()
  assert.equal(f.press('confirm'), false)
  f.nav.open('sessions')
  assert.deepEqual(f.state.items.map(item => item.id), ['b', 'a', 'c'])
  assert.equal(f.selected, 'a')
  f.advance(1000)
  f.press('up')
  f.advance(299)
  f.press('up')
  f.advance(299)
  assert.equal(f.selected, 'c')
  assert.equal(f.state.items[f.state.index].label, 'C')
  assert.equal(f.reads.length, 0)
  f.advance(1)
  assert.equal(f.reads.length, 1)
  assert.deepEqual(f.reads[0].request, { address: { kind: 'session', sessionId: 'c' }, maxMessages: 8 })
  assert.equal(f.state.preview.status, 'loading')
  const assistant = record('assistant', 'Recent reply')
  assistant.event.data.message.content.unshift({ type: 'reasoning', text: 'internal' }, { type: 'tool-call', arguments: '{}' })
  const replacement = record('user', 'replacement')
  replacement.event.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 2 }
  f.reads[0].resolve(page(record('user', 'First'), record('assistant', 'Earlier'),
    record('user', 'Prompt ghp_12345678'), record('user', 'context', 'injection'), assistant,
    { type: 'event', event: { type: 'tool/result', data: { text: 'tool output' } } }, replacement))
  await Promise.resolve()
  assert.deepEqual(f.state.preview.messages, [
    { role: 'assistant', text: 'Earlier' }, { role: 'user', text: 'Prompt •••' }, { role: 'assistant', text: 'Recent reply' },
  ])
  assert.deepEqual(f.actions, [])
  assert.equal(f.press('back'), true)
  assert.equal(f.state, null)
  assert.deepEqual(f.actions, [['close', false]])
})

test('late results cannot cross movement, back, reopen or disposal, even if the RPC ignores abort', async () => {
  const f = fixture()
  f.nav.open('sessions')
  f.press('down')
  f.advance(300)
  f.press('up')
  assert.ok(f.reads[0].signal.aborted)
  assert.equal(f.state.preview, null)
  f.press('down')
  f.advance(300)
  f.reads[0].resolve(page(record('user', 'stale')))
  await Promise.resolve()
  assert.equal(f.state.preview.status, 'loading')
  f.press('back')
  assert.ok(f.reads[1].signal.aborted)
  f.nav.open('sessions')
  f.press('up')
  f.advance(300)
  f.reads[1].reject(new Error('late'))
  await Promise.resolve()
  assert.equal(f.state.preview.status, 'loading')
  f.nav.dispose()
  f.nav.dispose()
  f.nav.close()
  assert.ok(f.reads[2].signal.aborted)
  const before = f.patches.length
  f.reads[2].resolve(page(record('assistant', 'stale')))
  await Promise.resolve()
  assert.equal(f.patches.length, before)
  assert.equal(f.nav.open('sessions'), false)
  assert.equal(f.timers.size, 0)
  assert.deepEqual(f.actions, [['close', false], ['close', false]])
})

test('anchors cross nonempty groups including ungrouped; collapse keeps the selected workspace', () => {
  const f = fixture()
  f.nav.open('sessions')
  f.press('nextAnchor')
  assert.equal(f.selected, 'd')
  f.press('nextAnchor')
  assert.deepEqual(f.state.items.map(s => s.id), ['e'])
  f.press('prevAnchor')
  f.press('left')
  assert.equal(f.state.mode, 'workspaces')
  assert.equal(f.selected, 'two')
  f.advance(500)
  assert.equal(f.reads.length, 0)
  f.press('up')
  f.press('confirm')
  assert.equal(f.toasts.at(-1), en['tvRemote.nav.emptyGroup'])
  f.press('down')
  f.press('right')
  assert.equal(f.selected, 'd')
  assert.deepEqual(f.actions, [])
  f.press('right')
  assert.deepEqual(f.actions, [['open', 'd'], ['close', true]])
  assert.equal(f.state, null)
  assert.equal(f.timers.size, 0)
})

test('creation requires explicit OK in newWorkspace and never targets ungrouped or removed workspaces', () => {
  const f = fixture()
  f.nav.open('newWorkspace')
  assert.deepEqual(f.state.items.map(w => w.id), ['one', 'empty', 'two'])
  f.press('down')
  f.press('right')
  f.advance(500)
  assert.deepEqual(f.actions, [])
  assert.equal(f.reads.length, 0)
  f.press('confirm')
  assert.deepEqual(f.actions, [['new', 'empty'], ['close', true]])
  assert.equal(f.press('confirm'), false)
  f.nav.open('newWorkspace')
  f.workspaces.items.shift()
  f.press('confirm')
  assert.deepEqual(f.actions.at(-1), ['close', false])
  assert.equal(f.actions.length, 3)
})

test('long press repeats without previewing intermediate rows, matching longEnd stops and allows dwell', () => {
  const f = fixture()
  f.nav.open('sessions')
  f.press('scrollDown', 'long')
  assert.equal(f.selected, 'c')
  f.advance(100)
  f.press('scrollUp', 'longEnd')
  f.advance(220)
  assert.equal(f.selected, 'b')
  f.press('scrollDown', 'longEnd')
  f.advance(169)
  assert.equal(f.reads.length, 0)
  f.advance(1)
  assert.equal(f.reads.length, 1)
  assert.equal(f.timers.size, 0)
  f.press('scrollUp', 'long')
  f.nav.close()
  f.advance(1000)
  assert.equal(f.timers.size, 0)
  assert.equal(f.reads.length, 1)
})

test('changes of current session, archive or catalog membership invalidate stale actions and previews', async () => {
  const f = fixture()
  f.nav.open('sessions')
  f.press('up')
  f.advance(300)
  f.workspaces.archivedSessionIds.push('b')
  f.reads[0].resolve(page(record('assistant', 'archived')))
  await Promise.resolve()
  assert.equal(f.state, null)
  f.nav.open('sessions')
  f.press('down')
  f.list.ids = f.list.ids.filter(id => id !== f.selected)
  f.press('confirm')
  f.nav.open('sessions')
  f.press('nextAnchor')
  f.setCurrent('e')
  f.advance(300)
  assert.equal(f.reads.length, 1)
  assert.deepEqual(f.actions, [['close', false], ['close', false], ['close', false]])
})

test('RPC and migration errors stay local to the preview, and no message body is required for explicit navigation', async () => {
  const f = fixture()
  f.list.byId.b.formatStatus = 'migration-required'
  f.nav.open('sessions')
  f.press('up')
  f.advance(300)
  assert.equal(f.state.preview.status, 'failed')
  assert.equal(f.reads.length, 0)
  f.press('up')
  f.advance(300)
  f.reads[0].resolve({ ok: false, error: { message: 'private diagnostic' } })
  await Promise.resolve()
  assert.deepEqual(f.state.preview, { status: 'failed', messages: [] })
  assert.deepEqual(f.actions, [])
  f.press('confirm')
  assert.deepEqual(f.actions, [['open', 'c'], ['close', true]])
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

test('an incomplete archive baseline or moved session cannot be used to open a target', () => {
  const f = fixture()
  f.workspaces.phase = 'pending'
  f.nav.open('sessions')
  assert.equal(f.state.items.length, 0)
  f.press('confirm')
  assert.deepEqual(f.actions, [])
  f.workspaces.phase = 'ready'
  f.nav.open('sessions')
  f.press('up')
  f.workspaces.items[0].sessionIds = ['a', 'c']
  f.workspaces.items[1].sessionIds.push('b')
  f.press('confirm')
  assert.deepEqual(f.actions, [['close', false]])
  assert.equal(f.timers.size, 0)
})
