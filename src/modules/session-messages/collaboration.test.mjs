import assert from 'node:assert/strict'
import test from 'node:test'
import { createCollaboration } from './collaboration.js'

function fixture() {
  const events = []
  const prompts = []
  const agents = new Map()
  const workspace = { id: 'w', path: '/project', sessionIds: [] }
  const flags = { notify: true, inherit: false, create: true, enabled: true }
  let count = 0
  function add(id, permission = 'workspace-write') {
    const session = { id, header: { cwd: workspace.path }, permission, turn: 1 }
    let selection = { provider: 'p', model: 'm' }
    const agent = { id, session, status: 'idle', runMaintenance: fn => fn(new AbortController().signal),
      model: { current: () => selection, select(selected) { selection = selected; events.push(['select', selected]) } } }
    agents.set(id, agent)
    workspace.sessionIds.push(id)
    return agent
  }
  const root = add('root', 'danger-full-access')
  const target = add('target')
  const ctx = {
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    agentPresets: { presetForSession: () => 'standard' },
    agents: { get: id => agents.get(id), turnBoundaryOf: session => ({ lastTurn: session.turn }) },
    llm: { resolveCallConfig: async () => ({}) },
    permissionPresets: {
      defaultPreset: 'workspace-write', current: session => session.permission,
      resolve: name => ({ sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }),
      set(session, name) { events.push(['permission', name]); session.permission = name },
    },
    modelController: {
      async catalog() { return { routableProviders: ['p'], groups: [{ id: 'p', models: ['m', 'other'].map(id => ({ id, reasoning: { efforts: [{ id: 'high' }] } })) }] } },
    },
    sessionController: {
      async create(request) { events.push(['create', request]); return { sessionId: add('child-' + ++count, ctx.permissionPresets.defaultPreset).id, agentPreset: request.agentPreset } },
      async resolveAgent(id) { return { agent: agents.get(id) } },
      async rename({ title }) { events.push(['rename', title]); return { title } },
      async prompt(request) { events.push(['prompt']); prompts.push(request); return { accepted: true } },
      async list() { return { items: [...agents.keys()].map(sessionId => ({ sessionId, agentAvailable: true, updatedAt: 10, blank: false, projections: { values: { title: `Title ${sessionId}` } } })) } },
    },
  }
  const service = createCollaboration(ctx, () => flags.enabled, { canCreate: () => flags.create, inherit: () => flags.inherit, notify: () => flags.notify })
  let seq = 0
  const run = (name, args = {}, agent = root, callId = `call-${++seq}`, signal = new AbortController().signal) => service.execute('session_' + name, args, { agent, signal, callId })
  const send = (extra = {}) => run('send_message', { session_id: 'target', message: 'work', track: true, ...extra })
  function claim(id, agent = target) { service.observe(agent.session, { type: 'user/message', data: { source: { kind: 'user', rpcId: id } } }) }
  function end(reason = 'completed', agent = target) { service.observe(agent.session, { type: 'turn/end', data: { turn: agent.session.turn, reason: { kind: reason } } }) }
  return { ctx, events, prompts, root, target, agents, flags, service, run, send, claim, end }
}

test('configure another session independently, carry compatible effort and reset to model default', async () => {
  const f = fixture()
  const configure = args => f.run('configure', { session_id: 'target', ...args })
  const first = await configure({ permission: 'read-only' })
  assert.deepEqual(first, { session_id: 'target', provider: 'p', model: 'm', permission: 'read-only' })
  assert.deepEqual(f.events, [['permission', 'read-only']])
  assert.deepEqual(await configure({ reasoning_effort: 'high' }), { ...first, reasoning_effort: 'high' })
  const updated = await configure({ provider: 'p', model: 'other', permission: 'workspace-write' })
  assert.deepEqual(updated, { ...first, permission: 'workspace-write', model: 'other', reasoning_effort: 'high' })
  const row = (await f.run('list', { query: 'target' })).items[0]
  assert.equal(row.model, 'other')
  assert.equal(row.reasoning_effort, 'high')
  assert.equal((await configure({ reasoning_effort: 'default' })).reasoning_effort, undefined)
  assert.deepEqual(f.root.model.current(), { provider: 'p', model: 'm' })
  assert.equal(f.prompts.length, 0)
})

test('configuration rejects invalid routes, busy targets, escalation and cross-workspace writes before mutation', async () => {
  const f = fixture()
  const configure = args => f.run('configure', { session_id: 'target', ...args })
  await assert.rejects(configure({}), /Provide/)
  await assert.rejects(configure({ session_id: 'root', permission: 'read-only' }), /originating/)
  await assert.rejects(configure({ session_id: 'external', permission: 'read-only' }), /outside/)
  await assert.rejects(configure({ permission: 'read-only', model: 'other' }), /both/)
  await assert.rejects(configure({ provider: 'p', model: 'missing' }), /unavailable/)
  await assert.rejects(configure({ permission: 'read-only', reasoning_effort: 'invalid' }), /Unsupported/)
  f.target.status = 'running'
  await assert.rejects(configure({ permission: 'read-only' }), /busy/)
  f.target.status = 'idle'
  f.root.session.permission = 'workspace-write'
  await assert.rejects(configure({ permission: 'danger-full-access' }), /Cannot delegate/)
  f.ctx.llm.resolveCallConfig = async () => { f.ctx.workspaceRegistry.archivedSessionIds.push('target') }
  await assert.rejects(configure({ reasoning_effort: 'high' }), /changed/)
  assert.deepEqual(f.events, [])
})

test('failed model write restores the previous permission and selection', async () => {
  const f = fixture()
  const select = f.target.model.select
  f.target.model.select = value => { select(value); if (value.model === 'other') throw new Error('write failed') }
  await assert.rejects(f.run('configure', { session_id: 'target', provider: 'p', model: 'other', permission: 'read-only' }), /write failed/)
  assert.equal(f.target.session.permission, 'workspace-write')
  assert.deepEqual(f.target.model.current(), { provider: 'p', model: 'm' })
})

test('independent creation follows the workspace, DSH defaults and local model without sending a task', async () => {
  const f = fixture()
  const result = await f.run('create')
  assert.equal(result.permission, 'workspace-write')
  assert.equal(result.accepted, false)
  assert.deepEqual(f.events, [['create', { workspaceId: 'w', agentPreset: 'standard' }], ['select', { provider: 'p', model: 'm' }]])
  f.flags.inherit = true
  assert.equal((await f.run('create')).permission, 'danger-full-access')
  assert.equal((await f.run('create', { permission: 'default' })).permission, 'workspace-write')
})

test('creation is idempotent and configures permissions, model and title before queueing', async () => {
  const f = fixture()
  const create = () => f.run('create', { title: 'Task', message: 'review', permission: 'read-only', provider: 'p', model: 'other', reasoning_effort: 'high' }, f.root, 'same')
  const [first, second] = await Promise.all([create(), create()])
  assert.deepEqual(first, second)
  assert.equal(first.message_id, f.prompts[0].requestId)
  assert.equal(f.prompts[0].mode, 'queue')
  assert.deepEqual(f.events.map(([name]) => name), ['create', 'permission', 'select', 'rename', 'prompt'])
  assert.equal(first.model.reasoningEffort, 'high')
  assert.equal(first.tracked, true)
  assert.equal(first.accepted, true)
})

test('refuse escalation including defaults, invalid model and failed permission verification before dispatch', async () => {
  const f = fixture()
  f.ctx.permissionPresets.defaultPreset = 'danger-full-access'
  await assert.rejects(f.run('create', {}, f.target), /Cannot delegate/)
  await assert.rejects(f.run('create', { permission: 'danger-full-access' }, f.target), /Cannot delegate/)
  await assert.rejects(f.run('send_message', { message: 'test', session_id: 'root' }, f.target), /Cannot delegate/)
  await assert.rejects(f.run('create', { provider: 'p', model: 'absent' }), /unavailable/)
  assert.deepEqual(f.events, [])
  f.ctx.permissionPresets.set = () => {}
  const fail = () => f.run('create', { permission: 'read-only', message: 'work' }, f.root, 'same')
  await assert.rejects(fail(), /child-1.*verification/)
  await assert.rejects(fail(), /child-1.*verification/)
  assert.equal(f.events.length, 1)
  assert.equal(f.prompts.length, 0)
})

test('limits counts per turn and depth independently, filters creator and archived rows', async () => {
  const f = fixture()
  for (let i = 0; i < 5; i++) await f.run('create')
  await assert.rejects(f.run('create'), /five/)
  f.root.session.turn++
  await f.run('create')
  const second = await f.run('create', {}, f.agents.get('child-1'))
  await assert.rejects(f.run('create', {}, f.agents.get(second.session_id)), /depth/)
  f.ctx.workspaceRegistry.archivedSessionIds.push('child-1')
  const page = await f.run('list', { created_by: 'root', query: 'title', limit: 2, status: 'idle' })
  assert.deepEqual(page.items.map(item => item.session_id), ['child-2', 'child-3'])
  assert.equal(page.next_offset, 2)
  await assert.rejects(f.send({ session_id: 'child-1' }), /archived/)
  await assert.rejects(f.send({ session_id: 'another-project' }), /outside/)
})

test('wait any/all tracks exact RPC and turn, accepts only the recipient report and prevents reply loops', async () => {
  const f = fixture()
  const a = await f.send()
  const b = await f.send()
  const message_ids = [a.message_id, b.message_id]
  f.claim(a.message_id)
  const progress = await f.run('wait', { message_ids, timeout_ms: 0 })
  assert.equal(progress.timed_out, true)
  assert.deepEqual(progress.tasks.map(task => task.status), ['running', 'queued'])
  const any = f.run('wait', { message_ids, condition: 'any' })
  const all = f.run('wait', { message_ids })
  const reply = { session_id: 'root', message: 'tested', reply_to: a.message_id }
  await assert.rejects(f.run('send_message', reply), /matching/)
  await assert.rejects(f.run('wait', { message_ids }, f.target), /Unknown/)
  await f.run('send_message', reply, f.target)
  await assert.rejects(f.run('send_message', reply, f.target), /matching/)
  assert.equal((await any).tasks[0].result, 'tested')
  f.end()
  f.target.session.turn++
  f.claim(b.message_id)
  f.end()
  const result = await all
  assert.deepEqual(result.tasks.map(task => task.status), ['completed', 'turn_ended'])
  assert.equal(f.prompts.length, 4)
  assert.equal(f.prompts[2].sessionId, 'root')
  assert.match(f.prompts[2].content[0].text, /tested/)
})

test('immediate claim inside prompt and the matching turn end are observed before acknowledgement', async () => {
  const f = fixture()
  f.ctx.sessionController.prompt = request => {
    f.claim(request.requestId)
    f.end('aborted')
    return { accepted: true }
  }
  const receipt = await f.send({ notify_on_complete: false })
  const snapshot = await f.run('wait', { message_ids: [receipt.message_id], timeout_ms: 0 })
  assert.equal(snapshot.tasks[0].status, 'aborted')
  assert.equal(snapshot.timed_out, false)
})

test('abort, failed turn, silent task, reset and module disposal clean up waits', async () => {
  const f = fixture()
  const a = await f.send({ notify_on_complete: false })
  const controller = new AbortController()
  const pending = f.run('wait', { message_ids: [a.message_id] }, f.root, 'wait', controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  f.claim(a.message_id)
  f.end('error')
  assert.equal((await f.run('wait', { message_ids: [a.message_id] })).tasks[0].status, 'error')
  assert.equal(f.prompts.length, 1)
  for (const action of ['reset', 'dispose']) {
    const b = await f.send()
    const waiting = f.run('wait', { message_ids: [b.message_id] })
    f.service[action]()
    await assert.rejects(waiting, /disabled/)
  }
  await assert.rejects(f.run('list'), /disabled/)
})
