import test from 'node:test'
import assert from 'node:assert/strict'
import { createTimelineSource } from '../src/modules/timeline/session-source.js'

function observable(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of [...listeners]) fn() },
    count: () => listeners.size,
  }
}
function binding(label) {
  return {
    eventSource: observable({ revision: 1, hasMore: false, entries: [
      { type: 'event', event: { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } } },
      { type: 'event', event: { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: label }] } } },
    ] }),
    session: Object.assign(observable({ running: false }), { loadOlder: async () => {} }),
  }
}

test('same-session generation replacement detaches the old event sources', () => {
  const old = binding('old instance')
  const next = binding('new instance')
  let active = old
  const current = observable({ key: 'session' })
  const list = observable({})
  const timeline = createTimelineSource({
    uiSession: { adapter: { current } },
    sessions: { binding: () => active, list },
  })
  assert.equal(timeline.source.getSnapshot().records[0].detail, 'old instance')
  assert.equal(old.eventSource.count(), 1)
  active = next
  current.set({ key: 'session' })
  assert.equal(timeline.source.getSnapshot().records[0].detail, 'new instance')
  assert.equal(old.eventSource.count(), 0)
  assert.equal(old.session.count(), 0)
  assert.equal(next.eventSource.count(), 1)
  timeline.dispose()
  assert.equal(next.eventSource.count(), 0)
  assert.equal(next.session.count(), 0)
  assert.equal(current.count(), 0)
  assert.equal(list.count(), 0)
})

test('a binding that arrives after main selection is attached once', () => {
  let active
  const current = observable({ key: 'session' })
  const list = observable({})
  const timeline = createTimelineSource({
    uiSession: { adapter: { current } },
    sessions: { binding: () => active, list },
  })
  assert.equal(timeline.source.getSnapshot().sessionId, undefined)
  active = binding('ready')
  list.set({ updated: true })
  list.set({ updated: true })
  assert.equal(timeline.source.getSnapshot().records[0].detail, 'ready')
  assert.equal(active.eventSource.count(), 1)
  timeline.dispose()
  assert.equal(active.eventSource.count(), 0)
})
