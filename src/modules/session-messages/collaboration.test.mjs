import assert from 'node:assert/strict'
import test from 'node:test'
import { createCollaboration } from './collaboration.js'

function fixture() {
  const events = []
  const prompts = []
  const agents = new Map()
  const workspace = { id: 'w', path: '/project', title: 'project', sessionIds: [] }
  const workspaces = [workspace]
  const flags = { notify: true, inherit: false, create: true, enabled: true }
  let count = 0
  let wsCount = 1
  function add(id, permission = 'workspace-write', targetWs = workspace) {
    const session = { id, header: { cwd: targetWs.path }, permission, turn: 1 }
    let selection = { provider: 'p', model: 'm' }
    const agent = { id, session, status: 'idle', runMaintenance: fn => fn(new AbortController().signal),
      model: { current: () => selection, select(selected) { selection = selected; events.push(['select', selected]) } } }
    agents.set(id, agent)
    if (!targetWs.sessionIds.includes(id)) targetWs.sessionIds.push(id)
    return agent
  }
  const root = add('root', 'danger-full-access')
  const target = add('target')
  const ctx = {
    workspaceRegistry: {
      list: () => workspaces,
      archivedSessionIds: [],
      async create(path) {
        const existing = workspaces.find(w => w.path === path)
        if (existing) return existing
        const created = { id: `w-${++wsCount}`, path, title: path.split('/').at(-1), sessionIds: [] }
        workspaces.push(created)
        events.push(['workspace-create', path])
        return created
      },
      async archiveSession(id, options = {}) {
        const agent = agents.get(id)
        if (!agent) throw new Error(`Unknown session: ${id}`)
        if (agent.status === 'running' && options.stopActivity !== true) throw new Error('Session is active')
        if (agent.status === 'running' && options.stopActivity === true) agent.status = 'idle'
        if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id)
        events.push(['archive', id, Boolean(options.stopActivity)])
      },
      async unarchiveSession(id) {
        this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id)
        events.push(['unarchive', id])
      },
    },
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
      async create(request) {
        events.push(['create', request])
        const targetWs = request.workspaceId
          ? workspaces.find(w => w.id === request.workspaceId)
          : (workspaces.find(w => w.path === request.cwd) ?? workspace)
        return { sessionId: add('child-' + ++count, ctx.permissionPresets.defaultPreset, targetWs).id, agentPreset: request.agentPreset }
      },
      async resolveAgent(id) {
        const agent = agents.get(id)
        return agent ? { agent } : { error: { message: `Session "${id}" not found` } }
      },
      async rename({ title }) { events.push(['rename', title]); return { title } },
      async prompt(request) { events.push(['prompt']); prompts.push(request); return { accepted: true } },
      async list() {
        return {
          items: [...agents.values()].map(a => ({
            sessionId: a.id,
            cwd: a.session.header.cwd,
            running: a.status === 'running',
            agentAvailable: true,
            updatedAt: 10,
            blank: false,
            projections: { values: { title: `Title ${a.id}`, permissions: { currentValue: a.session.permission } } },
          })),
        }
      },
    },
  }
  const service = createCollaboration(ctx, () => flags.enabled, { canCreate: () => flags.create, inherit: () => flags.inherit, notify: () => flags.notify })
  let seq = 0
  const run = (name, args = {}, agent = root, callId = `call-${++seq}`, signal = new AbortController().signal) => service.execute('session_' + name, args, { agent, signal, callId })
  const send = (extra = {}) => run('send_message', { session_id: 'target', message: 'work', track: true, ...extra })
  function claim(id, agent = target) { service.observe(agent.session, { type: 'user/message', data: { source: { kind: 'user', rpcId: id } } }) }
  function end(reason = 'completed', agent = target) { service.observe(agent.session, { type: 'turn/end', data: { turn: agent.session.turn, reason: { kind: reason } } }) }
  return { ctx, events, prompts, root, target, agents, workspaces, add, flags, service, run, send, claim, end }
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

test('configuration rejects invalid routes, busy targets, unknown targets and escalation before mutation', async () => {
  const f = fixture()
  const configure = args => f.run('configure', { session_id: 'target', ...args })
  await assert.rejects(configure({}), /Provide/)
  await assert.rejects(configure({ session_id: 'root', permission: 'read-only' }), /originating/)
  await assert.rejects(configure({ session_id: 'missing', permission: 'read-only' }), /not found/)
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
  await assert.rejects(f.send({ session_id: 'missing-session' }), /not found/)
})

test('cross-workspace create auto-registers new cwd, list stays local by default, and archive/unarchive work across workspaces', async () => {
  const f = fixture()
  await assert.rejects(f.run('create', { cwd: 'relative/path' }), /absolute/)

  // Creating in an unopened directory registers a new workspace and creates the child session there.
  const cross = await f.run('create', { cwd: '/project-b', title: 'Other Repo', permission: 'read-only' })
  assert.equal(cross.cwd, '/project-b')
  assert.equal(f.workspaces.length, 2)
  assert.equal(f.workspaces[1].path, '/project-b')

  // Default session_list stays scoped to the caller's own workspace unless cwd or all_workspaces is passed.
  const localList = await f.run('list')
  assert.deepEqual(localList.items.map(i => i.session_id), ['root', 'target'])
  assert.equal(localList.workspaces, undefined)

  const targetWsList = await f.run('list', { cwd: '/project-b' })
  assert.deepEqual(targetWsList.items.map(i => i.session_id), [cross.session_id])

  const allList = await f.run('list', { all_workspaces: true })
  assert.deepEqual(allList.items.map(i => i.session_id), ['root', 'target', cross.session_id])
  assert.equal(allList.workspaces.length, 2)

  // Cross-workspace configure & send_message succeed while respecting permissions.
  const reconf = await f.run('configure', { session_id: cross.session_id, permission: 'workspace-write' })
  assert.equal(reconf.permission, 'workspace-write')
  const sent = await f.run('send_message', { session_id: cross.session_id, message: 'inspect repo b', track: true })
  assert.equal(sent.accepted, true)

  // Archive & unarchive across workspaces, respecting self-protection, permission ceiling, and running guard.
  await assert.rejects(f.run('archive', { session_id: 'root' }), /originating/)
  await assert.rejects(f.run('archive', { session_id: 'root' }, f.target), /Cannot delegate/)

  const crossAgent = f.agents.get(cross.session_id)
  crossAgent.status = 'running'
  await assert.rejects(f.run('archive', { session_id: cross.session_id }), /active/)
  const archived = await f.run('archive', { session_id: cross.session_id, stop_activity: true })
  assert.deepEqual(archived, { session_id: cross.session_id, archived: true, already_archived: false })
  assert.deepEqual(await f.run('archive', { session_id: cross.session_id }), { session_id: cross.session_id, archived: true, already_archived: true })

  assert.deepEqual((await f.run('list', { cwd: '/project-b' })).items, [])
  const withArchived = await f.run('list', { cwd: '/project-b', include_archived: true })
  assert.equal(withArchived.items.length, 1)
  assert.equal(withArchived.items[0].archived, true)

  const restored = await f.run('unarchive', { session_id: cross.session_id })
  assert.deepEqual(restored, { session_id: cross.session_id, archived: false, was_archived: true })
  assert.deepEqual(await f.run('unarchive', { session_id: cross.session_id }), { session_id: cross.session_id, archived: false, was_archived: false })
  assert.deepEqual((await f.run('list', { cwd: '/project-b' })).items.map(i => i.session_id), [cross.session_id])
})

test('standalone execution (no originating agent) lists all workspaces and coordinates tracked tasks', async () => {
  const f = fixture()
  const runStandalone = (name, args = {}, callId = `mcp-${Math.random()}`) =>
    f.service.execute('session_' + name, args, { agent: undefined, signal: new AbortController().signal, callId })

  const list = await runStandalone('list')
  assert.equal(list.workspaces.length, 1)
  assert.deepEqual(list.items.map(i => i.session_id), ['root', 'target'])

  const dispatched = await runStandalone('send_message', { session_id: 'target', message: 'check build', track: true }, 'mcp-call-1')
  assert.equal(dispatched.source_session_id, 'mcp')
  f.claim(dispatched.message_id)
  await f.run('send_message', { session_id: 'mcp', reply_to: dispatched.message_id, outcome: 'completed', message: 'all green' }, f.target)
  const waited = await runStandalone('wait', { message_ids: [dispatched.message_id], timeout_ms: 0 })
  assert.equal(waited.timed_out, false)
  assert.equal(waited.tasks[0].result, 'all green')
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
  // Both task completions were synchronously consumed by active session_wait calls, so no duplicate wakeup prompts were sent.
  assert.equal(f.prompts.length, 2)
})

test('unwaited task reports queue by default, coalesce with pending pure notices, and retract if later consumed by session_wait', async () => {
  const f = fixture()
  const peer = f.add('peer', 'danger-full-access')
  let msgSeq = 0
  for (const a of f.agents.values()) {
    const queue = []
    a.inbox = {
      get nextTurn() { return queue },
      replace(id, nextMsg) {
        const idx = queue.findIndex(m => m.id === id)
        if (idx < 0) return false
        queue[idx] = nextMsg
        return true
      },
      remove(id) {
        const idx = queue.findIndex(m => m.id === id)
        if (idx < 0) return false
        queue.splice(idx, 1)
        return true
      },
    }
  }
  f.ctx.sessionController.prompt = async request => {
    f.events.push(['prompt'])
    f.prompts.push(request)
    const targetAgent = f.agents.get(request.sessionId)
    if (request.mode === 'queue' && targetAgent?.status === 'running') {
      targetAgent.inbox.nextTurn.push({
        id: `msg-${++msgSeq}`,
        role: 'user',
        content: request.content,
        source: { kind: 'user', rpcId: request.requestId },
      })
    }
    return { accepted: true }
  }
  f.ctx.sessionController.updateQueue = async ({ sessionId, itemId, action }) => {
    const targetAgent = f.agents.get(sessionId)
    const ok = action.kind === 'edit'
      ? targetAgent.inbox.replace(itemId, {
        ...targetAgent.inbox.nextTurn.find(m => m.id === itemId),
        content: action.content,
      })
      : targetAgent.inbox.remove(itemId)
    if (!ok) throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' })
    return { accepted: true }
  }

  // Simulate root being busy in an active turn while receiving pure notices and unwaited task reports.
  f.root.status = 'running'

  // 1. Default untracked notes use mode='queue' and coalesce in root's pending nextTurn queue.
  const [n1, n2, n2Retry] = await Promise.all([
    f.run('send_message', { session_id: 'root', message: 'Build finished, no reload.' }, peer, 'peer-n1'),
    f.run('send_message', { session_id: 'root', message: 'Released build lock.' }, peer, 'peer-n2'),
    f.run('send_message', { session_id: 'root', message: 'Released build lock.' }, peer, 'peer-n2'),
  ])
  assert.equal(n1.tracked, false)
  assert.equal(n2.tracked, false)
  assert.equal(n2Retry.message_id, n2.message_id)
  assert.equal(f.root.inbox.nextTurn.length, 1)
  assert.match(f.root.inbox.nextTurn[0].content[0].text, /Build finished, no reload\.[\s\S]*---[\s\S]*Released build lock\./)
  assert.equal((f.root.inbox.nextTurn[0].content[0].text.match(/Released build lock\./g) ?? []).length, 1)

  // 2. Explicit mode='steer' bypasses queue coalescing and steers immediately.
  await f.run('send_message', { session_id: 'root', message: 'STOP NOW!', mode: 'steer' }, peer, 'peer-urgent')
  assert.equal(f.prompts.at(-1).mode, 'steer')
  assert.equal(f.root.inbox.nextTurn.length, 1)

  // 3. Unwaited tracked task completion report defaults to mode='queue' and coalesces into the same pending notice item!
  const taskA = await f.send({ message: 'task A' })
  const taskB = await f.send({ message: 'task B' })
  f.claim(taskA.message_id)
  await f.run('send_message', { session_id: 'root', reply_to: taskA.message_id, outcome: 'completed', message: 'A done' }, f.target)
  f.end()
  f.target.session.turn++
  f.claim(taskB.message_id)
  await f.run('send_message', { session_id: 'root', reply_to: taskB.message_id, outcome: 'completed', message: 'B done' }, f.target)
  f.end()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(f.root.inbox.nextTurn.length, 1)
  assert.match(f.root.inbox.nextTurn[0].content[0].text, /A done[\s\S]*---[\s\S]*B done/)

  // 4. If root calls session_wait for taskA before its turn ends, taskA's report is retracted from the merged notice while peer's notes & taskB remain!
  const waitedA = await f.run('wait', { message_ids: [taskA.message_id], timeout_ms: 0 })
  assert.equal(waitedA.tasks[0].result, 'A done')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.root.inbox.nextTurn.length, 1)
  assert.doesNotMatch(f.root.inbox.nextTurn[0].content[0].text, /A done/)
  assert.match(f.root.inbox.nextTurn[0].content[0].text, /Build finished[\s\S]*B done/)

  // 5. If a standalone queued report is the only item in another session's queue and session_wait consumes it, the queue item is removed completely.
  peer.status = 'running'
  const peerTask = await f.run('send_message', { session_id: 'target', message: 'for peer', track: true }, peer, 'peer-task')
  f.target.session.turn++
  f.claim(peerTask.message_id)
  await f.run('send_message', { session_id: 'peer', reply_to: peerTask.message_id, outcome: 'completed', message: 'peer result' }, f.target)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.inbox.nextTurn.length, 1)
  const peerWaited = await f.run('wait', { message_ids: [peerTask.message_id], timeout_ms: 0 }, peer)
  assert.equal(peerWaited.tasks[0].result, 'peer result')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.inbox.nextTurn.length, 0)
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
