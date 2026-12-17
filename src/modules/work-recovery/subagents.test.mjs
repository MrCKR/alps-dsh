import test from 'node:test'
import assert from 'node:assert/strict'
import { describeSubagent, resumeSubagent } from './subagents.js'

// Synthetic identities only. No Host, profile, live Sessions, network or model.
function fixture() {
  const controller = new AbortController()
  const signal = controller.signal
  const root = { id: 'r', session: { header: { id: 'r' } } }
  const header = { id: 'c', parentSession: 'p', origin: 'subagent' }
  const child = { id: 'c', session: { header, isOwnSeq: seq => seq >= 4 } }
  const item = { sessionId: 'c', kind: 'subagent', supported: true, parentId: 'p', rootId: 'r' }
  const row = { kind: 'child', id: 'c', mode: 'continuable', activity: 'inactive', parentId: 'p', depth: 2 }
  const identity = { mode: 'continuable', seq: 4 }
  const live = new Map([[root.id, root]])
  const calls = []
  const observation = {
    source: 'prepared', header, inheritedEventCount: 4, projections: { values: { subagent: identity } },
    [Symbol.dispose]() { calls.push('released') },
  }
  const ctx = {
    agents: { get: id => live.get(id) },
    sessionProjections: { getProjections(session, keys) {
      assert.deepEqual(keys, ['subagent'])
      return { values: { subagent: session === child.session ? identity : null } }
    } },
    subagents: {
      rootOf(agent) { assert.ok(agent === root || agent === child); return root },
      async listDescendants(id, token) {
        assert.equal(id, root.id)
        assert.equal(token, signal)
        calls.push('catalog')
        return [{ kind: 'child', id: 'p', parentId: 'r', depth: 1, mode: 'continuable', activity: 'inactive' }, row]
      },
      async sendMessage(sender, target, content, options) {
        calls.push('send')
        assert.equal(sender, root)
        assert.equal(target, 'c')
        assert.deepEqual(content, [{ type: 'text', text: 'continue' }])
        assert.equal(options.signal, signal)
        return 'msg-1'
      },
    },
    sessionQuery: { async observeSession(id, options) {
      assert.equal(id, 'c')
      assert.equal(options.signal, signal)
      calls.push('read')
      return observation
    } },
  }
  return { controller, signal, ctx, root, child, row, identity, item, live, calls, observation,
    resume: () => resumeSubagent(ctx, item, 'continue', signal) }
}

test('recognizes continuable children synchronously and ignores ordinary sessions and inherited fork seeds', () => {
  const f = fixture()
  const ctx = { get: name => f.ctx[name] }
  assert.equal(describeSubagent(ctx, f.root), undefined)
  assert.deepEqual(describeSubagent(ctx, f.child), { kind: 'subagent', parentId: 'p', rootId: 'r', supported: true })
  delete f.child.session.header.origin
  assert.equal(describeSubagent(ctx, f.child).supported, true)
  f.identity.seq = 3
  assert.equal(describeSubagent(ctx, f.child), undefined)
})

test('a marked subagent never falls through to ordinary recovery on missing, one-shot or unowned identity', () => {
  for (const corrupt of [
    f => { f.identity.seq = 3 }, f => { f.identity.mode = 'one-shot' }, f => { delete f.ctx.subagents },
    f => { delete f.ctx.sessionProjections }, f => { delete f.ctx.sessionQuery }, f => { delete f.child.session.header.parentSession },
    f => { f.ctx.subagents.rootOf = () => { throw new Error('unavailable') } }, f => { f.ctx.subagents.rootOf = () => f.child },
  ]) {
    const f = fixture()
    corrupt(f)
    const row = describeSubagent(f.ctx, f.child)
    assert.equal(row.kind, 'subagent')
    assert.equal(row.supported, false)
    assert.ok(row.reason)
  }
})

test('native cold delivery uses only the exact live root, releases the lease and preserves the acceptance receipt', async () => {
  const f = fixture()
  assert.deepEqual(await f.resume(), { accepted: true, messageId: 'msg-1' })
  assert.deepEqual(f.calls, ['catalog', 'read', 'released', 'send'])
  assert.equal(f.live.has('p'), false)
})

test('unknown, mismatched, already online or unsupported children never receive a wake', async () => {
  for (const corrupt of [
    f => { f.item.supported = false }, f => { f.item.kind = 'ordinary' }, f => { f.item.rootId = 'c' },
    f => { f.live.clear() }, f => { f.live.set('c', f.child) }, f => { f.ctx.subagents.rootOf = () => f.child },
    f => { f.row.kind = 'diagnostic' }, f => { f.row.id = 'wrong' }, f => { f.row.parentId = 'wrong' },
    f => { f.row.activity = 'running' }, f => { f.row.mode = 'external' }, f => { f.row.mode = 'one-shot' },
    f => { f.observation.source = 'live' }, f => { f.observation.header.parentSession = 'other' },
    f => { f.identity.mode = 'one-shot' }, f => { f.identity.seq = 3 }, f => { delete f.observation.projections },
    f => { delete f.ctx.sessionQuery }, f => { delete f.ctx.subagents },
  ]) {
    const f = fixture()
    corrupt(f)
    await assert.rejects(f.resume())
    assert.ok(!f.calls.includes('send'))
    if (f.calls.includes('read')) assert.equal(f.calls.at(-1), 'released')
  }
})

test('cancellation, target activation or root replacement during checks suppress dispatch', async () => {
  for (const mutate of [f => f.controller.abort(), f => f.live.set('r', { ...f.root }), f => f.live.set('c', f.child)]) {
    const f = fixture()
    f.ctx.sessionQuery.observeSession = async () => { mutate(f); return f.observation }
    await assert.rejects(f.resume())
    assert.deepEqual(f.calls, ['catalog', 'released'])
  }
  const f = fixture()
  f.controller.abort()
  await assert.rejects(f.resume(), { name: 'AbortError' })
  assert.deepEqual(f.calls, [])
})

test('native delivery failure or ambiguous receipt is never retried and late cancellation cannot undo acceptance', async () => {
  for (const receipt of ['ok', undefined, new Error('capacity')]) {
    const f = fixture()
    let attempts = 0
    f.ctx.subagents.sendMessage = async () => {
      attempts++
      if (receipt instanceof Error) throw receipt
      f.controller.abort()
      return receipt
    }
    if (receipt === 'ok') assert.deepEqual(await f.resume(), { accepted: true, messageId: 'ok' })
    else await assert.rejects(f.resume(), receipt instanceof Error ? /capacity/ : /回执不明/)
    assert.equal(attempts, 1)
  }
})
