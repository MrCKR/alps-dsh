import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { openStore } from './store.js'
import { createRuleTool, registerRuleTool, RULE_TOOL } from './rule-tool.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'alps-tool-rules-'))
  t.after(async () => {
    assert.equal(dirname(dir), tmpdir())
    await rm(dir, { recursive: true, force: true })
  })
  const store = openStore(dir)
  const owner = id => ({ id, session: { id, header: {} } })
  const agent = owner('a'), other = owner('b')
  const agents = new Map([[agent.id, agent], [other.id, other]])
  const lifetime = new AbortController()
  const questions = []
  const answer = selected => ({ answers: [{ id: 'change-rule', selected }] })
  const ctx = {
    agents: { get: id => agents.get(id), list: () => agents.values() },
    userQuestions: { ask: async request => { questions.push(request); return answer(['允许']) } },
  }
  const tool = createRuleTool(ctx, store, lifetime.signal)
  const signal = new AbortController().signal
  const call = async (args, caller = agent) => JSON.parse(await tool.execute(args, { agent: caller, signal }))
  const list = caller => call({ action: 'list' }, caller)
  const user = args => store.write({ sessionId: agent.id, revision: store.snapshot(agent.id).revision, ...args }, signal)
  const change = async args => call({ reason: '用户确认', revision: (await list()).revision, ...args })
  return { ctx, agent, agents, other, answer, store, tool, call, list, change, user, lifetime, questions }
}

const add = { action: 'add', position: 'prefix', text: '沿用已确认的缓存方案' }

test('automatic by default, current-session-only list and reversible writes with stable IDs', async t => {
  const { user, list, call, change, other, questions, store } = await fixture(t)
  const start = await list()
  assert.equal(start.mode, 'auto')
  await user({ action: 'addFavorite', text: 'unrelated global text' })
  assert.deepEqual(await list(), start)
  const first = await change(add)
  assert.equal(first.revision, (await list()).revision)
  assert.equal(first.undoId, store.snapshot('a').undo.id)
  assert.deepEqual((await list()).rules, [{ id: first.id, position: 'prefix', text: add.text, locked: false, author: 'ai' }])
  assert.deepEqual((await list(other)).rules, [])
  const second = await call({ action: 'update', revision: first.revision, id: first.id, text: '新版', reason: '新要求' })
  const third = await call({ action: 'delete', revision: second.revision, id: first.id, reason: '已取消' })
  assert.equal(third.text, '新版')
  assert.deepEqual((await list()).rules, [])
  assert.equal(questions.length, 0)
  await user({ action: 'undo', id: third.undoId })
  assert.equal((await list()).rules[0].text, '新版')
  await assert.rejects(change({ action: 'delete', id: first.id, revision: second.revision }), /revision/)
})

test('both directions of a system transition require a fresh explicit answer', async t => {
  const { list, change, questions, agent, ctx, answer } = await fixture(t)
  const { id } = await change({ ...add, position: 'system' })
  await change({ action: 'update', id, position: 'prefix' })
  await change({ action: 'update', id, position: 'system' })
  await change({ action: 'delete', id })
  await change(add)
  assert.equal(questions.length, 4)
  assert.ok(questions.every(q => q.agent === agent && !q.wait && !q.timeoutMs && q.questions[0].intent.kind === 'approval'))
  assert.match(questions[1].questions[0].detail, /系统追加[\s\S]*消息前缀/)
  const previous = await list()
  for (const result of [answer([]), answer(['拒绝']), answer(['允许', '拒绝']), { answers: [{ id: 'other', selected: ['允许'] }] }]) {
    ctx.userQuestions.ask = async () => result
    assert.equal((await change({ ...add, position: 'system', text: 'must not be stored' })).status, 'declined')
  }
  assert.deepEqual(await list(), previous)
})

test('stale, unauthorized and cross-session calls cannot approve or mutate rules', async t => {
  const { agent, user, list, call, other, change, questions, agents } = await fixture(t)
  const { rules: [locked] } = await user({ action: 'saveRule', position: 'system', text: 'locked' })
  await assert.rejects(change({ action: 'delete', id: locked.id }), /read-only/)
  await assert.rejects(change({ ...add, sessionId: other.id }))
  await assert.rejects(change({ ...add, confirmed: true }))
  await assert.rejects(change({ ...add, locked: false }))
  await assert.rejects(change({ ...add, reason: ' ' }))
  await assert.rejects(change({ action: 'setMode', mode: 'auto' }))
  await assert.rejects(call({ action: 'list' }, { ...agent }), /live/)
  const child = { id: 'c', session: { id: 'c', header: { origin: 'subagent' } } }
  agents.set('c', child)
  await assert.rejects(list(child), /ordinary/)
  const initial = await list()
  await user({ action: 'setMode', mode: 'off' })
  assert.equal((await list()).mode, 'off')
  await assert.rejects(change(add), /disabled/)
  await user({ action: 'setMode', mode: 'auto' })
  await assert.rejects(call({ ...add, reason: 'stale', revision: initial.revision }), /revision/)
  assert.equal(questions.length, 0)
  assert.deepEqual((await list()).rules, [locked])
})

test('concurrent policy change or module unload during approval invalidates the write', async t => {
  const { ctx, answer, user, change, store, lifetime } = await fixture(t)
  ctx.userQuestions.ask = async () => {
    await user({ action: 'setMode', mode: 'off' })
    return answer(['允许'])
  }
  await assert.rejects(change({ ...add, position: 'system' }), /changed/)
  await user({ action: 'setMode', mode: 'auto' })
  ctx.userQuestions.ask = async () => { lifetime.abort(); return answer(['允许']) }
  await assert.rejects(change({ ...add, position: 'system' }), { name: 'AbortError' })
  assert.deepEqual(store.rules('a'), [])
})

test('tool stays available for reads when disabled and respects agent disposal', async t => {
  const { ctx, agent, other, user, store } = await fixture(t)
  const disposers = []
  let registry, created
  ctx.effect = fn => disposers.push(fn())
  ctx.tools = { include(value) { registry = value; return () => { registry = null } } }
  ctx.on = (event, cb) => { assert.equal(event, 'agent/created'); created = cb }
  registerRuleTool(ctx, store)
  const def = registry.get(RULE_TOOL, agent)
  assert.equal(def.name, RULE_TOOL)
  await user({ action: 'setMode', mode: 'off' })
  assert.equal(registry.get(RULE_TOOL, agent), def)
  assert.equal(registry.get(RULE_TOOL, other), def)
  const fresh = { id: 'd', session: { id: 'd', header: {} } }
  created({ agent: fresh })
  assert.equal(registry.get(RULE_TOOL, fresh), def)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registry, null)
  await assert.rejects(def.execute({ action: 'list' }, { agent, signal: new AbortController().signal }), { name: 'AbortError' })
})
