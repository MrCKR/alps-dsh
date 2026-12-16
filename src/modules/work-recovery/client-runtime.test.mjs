import test from 'node:test'
import assert from 'node:assert/strict'
import { createRecoveryClient, orderedRows, requestRecovery, sessionTarget } from './client-runtime.js'
import { zh, en } from './client-locales.js'

const tasks = [
  { id: 'child', kind: 'child', state: 'running', parentId: 'root' },
  { id: 'root', kind: 'session', state: 'waiting' },
  { id: 'pending', kind: 'subagent', parentId: 'child', state: 'pending' },
  { id: 'unsafe', kind: 'session', state: 'uncertain' },
]
const data = (phase = 'live', values = {}) => ({
  phase,
  ...(phase === 'live' ? {} : { ticket: 'receipt' }),
  items: phase === 'live' ? [] : tasks,
  ...values,
})

function setup(t, start = data(), opts = {}) {
  const queue = []
  const calls = []
  const timers = new Map()
  const locations = []
  let seq = 0
  const model = createRecoveryClient({
    later(fn, ms) { timers.set(++seq, { fn, ms }); return seq },
    clear(id) { timers.delete(id) },
    async request(body, signal) {
      calls.push(body)
      const answer = queue.shift() ?? start
      if (typeof answer === 'function') return answer(signal)
      return answer
    },
    navigate: id => locations.push(id),
    ...opts,
  })
  t.after(() => model.dispose())
  return { model, calls, queue, timers, locations, state: model.getSnapshot }
}

test('requests are same-origin JSON POST and reject HTTP failures', async () => {
  const input = { action: 'status' }
  const signal = new AbortController().signal
  const result = await requestRecovery(input, signal, async (url, options) => {
    assert.equal(url, '/api/alps-dsh/work-recovery')
    assert.equal(options.signal, signal)
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(options.body), input)
    return Response.json(data())
  })
  assert.deepEqual(result, data())
  await assert.rejects(requestRecovery(input, signal, async () => new Response('', { status: 409 })), /409/)
})

test('live state stays invisible and review surfaces a non-blocking toast with one-click resume', async t => {
  const live = setup(t, data('live'))
  await live.model.start()
  assert.equal(live.state().open, false)
  assert.equal(live.state().notice, false)

  const f = setup(t, data('review'))
  await f.model.start()
  assert.equal(f.state().open, false)
  assert.equal(f.state().notice, true)
  f.queue.push(data('restoring'))
  await f.model.resume()
  assert.deepEqual(f.calls.at(-1), { action: 'resume', ticket: 'receipt' })
  assert.equal(f.state().data.phase, 'restoring')
  assert.equal(f.timers.size, 1)
})

test('dismissing a review or done toast discards the host record and clears the UI', async t => {
  const f = setup(t, data('done', { automatic: true }))
  await f.model.start()
  assert.equal(f.state().notice, true)
  assert.equal(f.state().open, false)
  f.model.open()
  assert.equal(f.state().open, true)
  f.model.close()
  assert.equal(f.state().open, false)
  assert.equal(f.state().notice, true)
  f.queue.push(data('live'))
  await f.model.dismiss()
  assert.deepEqual(f.calls.at(-1), { action: 'discard', ticket: 'receipt' })
  assert.equal(f.state().data.phase, 'live')
  assert.equal(f.state().notice, false)
})

test('dismissing while restoring hides the toast without discarding background work', async t => {
  const f = setup(t, data('restoring'))
  await f.model.start()
  assert.equal(f.state().notice, true)
  f.model.dismiss()
  assert.equal(f.state().notice, false)
  assert.equal(f.calls.length, 1)
  f.queue.push(data('done', { automatic: true }))
  await f.model.status()
  assert.equal(f.state().notice, true)
})

test('jumping from details navigates directly and resolves subagent addresses', async t => {
  const f = setup(t, data('done'))
  await f.model.start()
  f.model.open()
  f.model.jump('child')
  assert.deepEqual(f.locations, ['child'])
  assert.equal(f.state().open, false)
  const list = { byId: { root: { id: 'root', retainedBy: { mainView: 1 } } } }
  assert.equal(sessionTarget('child', tasks, list), 'child')
  assert.deepEqual(sessionTarget('pending', tasks, list), { kind: 'subagent', parentSessionId: 'child', childSessionId: 'pending', mode: 'unknown' })
})

test('disposal aborts in-flight requests and clears timers', async t => {
  const f = setup(t, data('review'))
  await f.model.start()
  let resolve, signal
  f.queue.push(s => new Promise(done => { signal = s; resolve = done }))
  const action = f.model.resume()
  f.model.dispose()
  assert.equal(signal.aborted, true)
  resolve(data('restoring'))
  await action
  assert.equal(f.timers.size, 0)
})

test('parent-first display handles missing parents and cycles, translations cover both languages', () => {
  assert.deepEqual(orderedRows(tasks).map(({ item, level }) => [item.id, level]), [['root', 0], ['child', 1], ['pending', 2], ['unsafe', 0]])
  assert.equal(orderedRows([{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }]).length, 2)
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
})
