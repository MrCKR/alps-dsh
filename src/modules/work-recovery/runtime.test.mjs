import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntime, createRecoveryBridge } from './runtime.js'
import { recoveryFiles } from './storage.js'
import { handleRecovery, path } from './host.js'
import { capture, resumeOne, assess } from './sessions.js'

const signal = new AbortController().signal
function sample(id = 'a') { return { id, kind: 'session', turn: 1, start: 0, seq: 2, state: 'running', permission: 'workspace-write', workspace: 'w', createdAt: 12 } }
async function fixture(t) {
  const root = await realpath(tmpdir())
  const dir = await mkdtemp(join(root, 'alps-recovery-'))
  const files = recoveryFiles(dir)
  const config = { auto: true, checkpoints: true, sessions: true, links: true, children: true, subagents: true }
  const calls = []
  const data = { time: 1000, items: [sample(), { ...sample('b'), kind: 'child', parentId: 'a' }, { ...sample('c'), state: 'pending' }] }
  const bridge = createRecoveryBridge()
  const active = []
  function start(boot, overrides = {}) {
    const runtime = createRuntime({ ctx: { agents: { get: () => ({}) } }, files, config: () => config, bridge, boot, now: () => data.time,
      collect: async () => structuredClone({ items: data.items, collaboration: { tasks: [] } }),
      dispatch: async (_, item) => { calls.push(item.id); return { state: 'resumed' } }, ...overrides })
    active.push(runtime)
    return runtime
  }
  t.after(async () => {
    for (const runtime of active) await runtime.dispose()
    assert.equal(dirname(dir), root)
    assert.equal(await realpath(dir), dir)
    await rm(dir, { recursive: true, force: true })
  })
  return { files, config, start, calls, data, bridge, dir }
}
const status = runtime => runtime.handle({ action: 'status' })

test('restart within 3 minutes automatically resumes all eligible tasks once, restores waits first and clears checkpoint', async t => {
  const f = await fixture(t)
  f.bridge.attach({ restore: () => f.calls.push('restore') })
  const first = f.start('first')
  await first.save()
  await first.dispose()
  const second = f.start('second')
  await second.settled()
  const result = await status(second)
  assert.equal(result.phase, 'done')
  assert.equal(result.automatic, true)
  assert.deepEqual(result.items.map(row => row.state), ['resumed', 'resumed', 'pending'])
  assert.deepEqual(f.calls, ['restore', 'a', 'b'])
  assert.equal(await f.files.read('checkpoint'), null)
  const dismissed = await second.handle({ action: 'discard', ticket: result.ticket })
  assert.equal(dismissed.phase, 'live')
  await second.dispose()
  await f.start('third').settled()
  assert.deepEqual(f.calls, ['restore', 'a', 'b'])
})

test('dismissing a done toast keeps the new boot checkpoint intact', async t => {
  const f = await fixture(t)
  const first = f.start('first')
  await first.save()
  await first.dispose()
  const second = f.start('second')
  await second.settled()
  await second.save()
  assert.equal((await f.files.read('checkpoint')).boot, 'second')
  const result = await status(second)
  await second.handle({ action: 'discard', ticket: result.ticket })
  assert.equal((await f.files.read('checkpoint')).boot, 'second')
})

for (const mode of ['same process', 'expired', 'crash during dispatch', 'only pending']) {
  test(`${mode} does not automatically dispatch prompts`, async t => {
    const f = await fixture(t)
    if (mode === 'only pending') f.data.items = [{ ...sample('c'), state: 'pending' }]
    const first = f.start('before')
    await first.save()
    if (mode === 'expired') f.data.time += 180001
    if (mode === 'crash during dispatch') {
      const record = await f.files.read('checkpoint')
      record.claimed = true
      record.items[0].state = 'uncertain'
      await f.files.write('checkpoint', record)
    }
    await first.dispose()
    const second = f.start(mode === 'same process' ? 'before' : 'after')
    await second.settled()
    const report = await status(second)
    assert.equal(report.phase, mode === 'same process' ? 'live' : 'review')
    assert.deepEqual(f.calls, [])
    if (mode === 'expired') {
      await second.handle({ action: 'resume', ticket: report.ticket })
      await second.settled()
      assert.deepEqual(f.calls, ['a', 'b'])
    } else if (mode === 'only pending') {
      await assert.rejects(second.handle({ action: 'resume', ticket: report.ticket }), /No eligible/)
      const cleared = await second.handle({ action: 'discard', ticket: report.ticket })
      assert.equal(cleared.phase, 'live')
      assert.equal(await f.files.read('checkpoint'), null)
    }
  })
}

function nativeFixture() {
  const events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }, { seq: 1, type: 'user/message', data: {} }]
  const item = sample()
  const calls = []
  const model = { provider: 'model-provider', model: 'test' }
  const agent = { id: 'a', status: 'running', session: { header: { createdAt: 12, cwd: '/w' }, seq: 2 }, inbox: { nextStep: [], nextTurn: [] }, model: { current: () => model } }
  const snapshot = { kind: 'sequenced', asOfSeq: 1, values: { title: 'session', permissions: { currentValue: item.permission }, inbox: { 'next-step': [], 'next-turn': [] } } }
  const ctx = {
    agents: { list: () => [agent], get: () => agent, turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: 0 }) },
    agentPresets: { presetForSession: () => 'standard' }, permissionPresets: { current: () => item.permission },
    workspaceRegistry: { list: () => [{ id: 'w', sessionIds: ['a'] }], archivedSessionIds: [] }, sessions: { flush: async () => true }, jobs: { list: () => [] },
    sessionController: { state: async () => ({ pendingInput: [] }), events: async () => ({ records: events.map(event => ({ event })) }),
      projections: async () => snapshot, resolveAgent: async () => ({ agent }), prompt: async input => { calls.push(input); return { accepted: true } } },
  }
  return { events, agent, snapshot, ctx, calls }
}

test('the native adapter checks the original log, keeps the original ID and never repeats a finished turn', async () => {
  const f = nativeFixture()
  const config = { sessions: true, links: true }
  const { items: [item] } = await capture(f.ctx, undefined, config, signal, true)
  assert.equal(item.state, 'running')
  f.agent.status = 'idle'
  f.events.push({ seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
  const links = { prepareResume: (id, requestId) => `hint ${id} ${requestId}` }
  const resume = () => resumeOne(f.ctx, item, links, 'ticket', config, signal)
  assert.equal((await resume()).state, 'resumed')
  assert.equal(f.calls[0].sessionId, 'a')
  assert.match(f.calls[0].content[0].text, /hint a alps-resume-ticket-a/)
  f.events[2].data.reason = { kind: 'completed' }
  assert.equal((await resume()).state, 'skipped')
  f.events[2].data.reason = { kind: 'aborted', reason: { kind: 'user' } }
  assert.equal((await resume()).state, 'skipped')
  f.snapshot.values.permissions.currentValue = 'danger-full-access'
  assert.equal((await resume()).state, 'uncertain')
  assert.equal(f.calls.length, 1)
})

test('unknown tool outcomes, pending approval and background jobs do not trigger blind retries', async () => {
  const f = nativeFixture()
  f.events.push({ type: 'tool/call', data: { name: 'pwsh', callId: 'tool' }, seq: 2 })
  assert.equal(assess(f.events, sample(), true).state, 'uncertain')
  f.events.push({ type: 'approval/asked', data: { id: 'approval' }, seq: 3 })
  assert.equal(assess(f.events, sample(), true).state, 'pending')
  f.events.length = 2
  f.ctx.jobs.list = () => [{ status: 'running' }]
  assert.equal((await capture(f.ctx, undefined, { sessions: true }, signal)).items[0].state, 'uncertain')
})

test('local route validates origin and returns only public task metadata', async t => {
  const f = await fixture(t)
  const first = f.start('old')
  await first.save()
  await first.dispose()
  f.data.time += 180001
  const r = f.start('boot')
  const post = origin => handleRecovery(new Request('http://127.0.0.1:4567' + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) }), r)
  assert.equal((await post('https://other.example')).status, 403)
  const response = await post('http://127.0.0.1:4567')
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.phase, 'review')
  assert.equal(body.items[0].permission, undefined)
  assert.equal((await readdir(f.dir)).includes('alps-dsh'), true)
})
