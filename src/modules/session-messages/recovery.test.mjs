import assert from 'node:assert/strict'
import test from 'node:test'
import { createCollaboration } from './collaboration.js'

function fixture() {
  let participant
  let changes = 0
  let count = 0
  let seq = 0
  const preparing = new Set()
  const prompts = []
  const workspace = { id: 'w', path: '/project', sessionIds: ['root', 'child', 'other'] }
  const agents = new Map()
  const agent = id => {
    if (!agents.has(id)) agents.set(id, { id, session: { id, turn: 1, header: { cwd: '/project' } }, model: { current() {} } })
    return agents.get(id)
  }
  const bridge = {
    isPreparing: id => preparing.has(id),
    changed() { changes++ },
    attach(api) { participant = api; return () => { participant = undefined } },
  }
  const ctx = {
    agents: { turnBoundaryOf: session => ({ lastTurn: session.turn }) },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    permissionPresets: { defaultPreset: 'read-only', current: () => 'read-only', resolve: name => ({ sandbox: name, approval: 'ask' }) },
    sessionController: {
      async prompt(value) { prompts.push(value); return { accepted: true } },
      async resolveAgent(id) { return { agent: agent(id) } },
      async create() { count++; return { sessionId: 'child' } },
    },
  }
  const service = createCollaboration(ctx, () => true, { recovery: bridge, notify: () => true, canCreate: () => true, inherit: () => false,
    tree: () => ({ get: id => id === 'child' ? { source: 'root', depth: 1 } : undefined, record() {} }) })
  const run = (name, args, id = 'root', callId = `invoke-${++seq}`, signal = new AbortController().signal) => service.execute('session_' + name, args, { agent: agent(id), callId, signal })
  function claim(id, rpcId, turn) {
    const { session } = agent(id)
    session.turn = turn
    service.observe(session, { type: 'user/message', data: { source: { kind: 'user', rpcId } } })
  }
  const end = (id, turn, kind) => service.observe(agent(id).session, { type: 'turn/end', data: { turn, reason: { kind } } })
  const save = () => JSON.parse(JSON.stringify(participant.snapshot()))
  return { run, claim, end, save, preparing, prompts, service, ctx, get api() { return participant }, get changes() { return changes }, get count() { return count } }
}
const dispatch = { message: 'review confidential input', session_id: 'child', track: true }
const report = id => ({ reply_to: id, session_id: 'root', message: 'checked', outcome: 'completed' })

test('restart interruption preserves running and queued work, waits and exact cross-turn replies', async () => {
  const first = fixture()
  const a = await first.run('send_message', dispatch, 'root', 'a')
  const b = await first.run('send_message', { ...dispatch, message: 'later' }, 'root', 'b')
  first.claim('child', a.message_id, 1)
  const selected = { message_ids: [a.message_id, b.message_id], condition: 'any', timeout_ms: 30000 }
  const controller = new AbortController()
  const pending = first.run('wait', selected, 'root', 'wait', controller.signal)
  first.preparing.add('root')
  first.preparing.add('child')
  first.end('child', 1, 'aborted')
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const checkpoint = first.save()
  assert.deepEqual(checkpoint.waits, [{ source: 'root', ...selected }])
  assert.deepEqual(checkpoint.tasks.map(row => row.status), ['running', 'queued'])
  assert.ok(!JSON.stringify(checkpoint).includes(dispatch.message))
  assert.equal(first.prompts.length, 2)
  assert.ok(first.changes > 0)
  first.service.dispose()
  assert.equal(first.api, undefined)

  const next = fixture()
  next.api.restore(checkpoint)
  next.api.restore(checkpoint)
  assert.equal(next.api.parentOf('child'), 'root')
  assert.equal(next.save().tasks.length, 2)
  assert.deepEqual(next.prompts, [])
  next.end('child', 1, 'interrupted')
  const childPrompt = next.api.prepareResume('child', 'recover:child')
  assert.ok(childPrompt.includes(`reply_to=${a.message_id}`))
  assert.ok(!childPrompt.includes(b.message_id))
  const rootPrompt = next.api.prepareResume('root', 'recover:root')
  assert.ok(rootPrompt.includes('session_wait') && rootPrompt.includes(a.message_id) && rootPrompt.includes(b.message_id))
  next.claim('root', 'recover:root', 2)
  next.claim('child', 'unrelated', 2)
  await assert.rejects(next.run('send_message', report(a.message_id), 'child'), /matching/)
  next.end('child', 2, 'completed')
  next.claim('other', 'recover:child', 3)
  next.claim('child', 'recover:child', 3)
  next.api.restore(checkpoint)
  next.end('child', 1, 'aborted')
  const retried = await next.run('send_message', dispatch, 'root', 'new-call')
  assert.equal(retried.message_id, a.message_id)
  assert.equal(next.prompts.length, 0)
  const waiting = next.run('wait', selected)
  await assert.rejects(next.run('send_message', report(a.message_id), 'other'), /matching/)
  await next.run('send_message', report(a.message_id), 'child')
  await assert.rejects(next.run('send_message', report(a.message_id), 'child'), /matching/)
  const results = await waiting
  assert.deepEqual(results.tasks.map(task => task.status), ['completed', 'queued'])
  assert.equal(next.prompts.length, 0)
  next.claim('child', b.message_id, 4)
  next.end('child', 4, 'completed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(next.prompts.length, 1)
  assert.equal(next.prompts[0].requestId, `${b.message_id}-report`)
  assert.equal(next.prompts[0].mode, 'queue')
  const done = next.save()
  assert.deepEqual(done.waits, [])
  assert.equal(done.tasks[1].status, 'turn_ended')
  const third = fixture()
  third.api.restore(done)
  assert.equal((await third.run('wait', selected)).tasks[0].result, 'checked')
  assert.equal(third.api.prepareResume('child', 'restore-again'), '')
  assert.deepEqual(third.prompts, [])
})

test('creating a session is deduplicated by original call and by exact intent during the resumed turn', async () => {
  const first = fixture()
  const request = { message: 'work' }
  const receipt = await first.run('create', request, 'root', 'original')
  first.claim('child', receipt.message_id, 10)
  const next = fixture()
  next.api.restore(first.save())
  const retry = await next.run('create', request, 'root', 'original')
  assert.equal(retry.message_id, receipt.message_id)
  next.api.prepareResume('root', 'wake')
  next.claim('root', 'wake', 2)
  assert.equal((await next.run('create', request, 'root', 'retry')).session_id, receipt.session_id)
  assert.equal(next.count, 0)
  assert.deepEqual(next.prompts, [])
  next.end('root', 2, 'completed')
  await next.run('create', request, 'root', 'another')
  assert.equal(next.count, 1)
})

test('a fast child report stays readable without waking an unselected or not-yet-resumed parent', async () => {
  const first = fixture()
  const { message_id } = await first.run('send_message', dispatch)
  first.claim('child', message_id, 1)
  const next = fixture()
  next.api.restore(first.save())
  next.api.prepareResume('child', 'wake')
  next.claim('child', 'wake', 2)
  await next.run('send_message', report(message_id), 'child')
  assert.deepEqual(next.prompts, [])
  assert.ok(next.api.prepareResume('root', 'resume-root').includes(message_id))
  next.claim('root', 'resume-root', 5)
  const result = await next.run('wait', { message_ids: [message_id] })
  assert.equal(result.tasks[0].result, 'checked')
  assert.deepEqual(next.prompts, [])
})

test('restore does not replace a live promise or accept a malformed record, real cancellations still settle', async () => {
  const f = fixture()
  const task = await f.run('send_message', dispatch)
  f.claim('child', task.message_id, 3)
  const wait = f.run('wait', { message_ids: [task.message_id] })
  const record = f.api.snapshot().tasks[0]
  record.done = true
  record.status = 'completed'
  f.api.restore({ tasks: [null, {}, { ...record, id: 'bad' }, record], waits: [null], creations: [null] })
  assert.equal(f.save().tasks.length, 1)
  assert.equal(f.save().tasks[0].status, 'running')
  f.end('child', 3, 'aborted')
  assert.equal((await wait).tasks[0].status, 'aborted')
  assert.equal(f.prompts.length, 1)
})
