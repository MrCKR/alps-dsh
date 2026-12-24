import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import { registerSessionMessages } from '../src/modules/session-messages/host.js'
import { createDshMcpRuntime } from '../src/modules/dsh-mcp/host.js'
import { callExposedTool, listExposedTools } from '../src/modules/dsh-mcp/tools.js'
import { sendSessionMessage } from '../src/modules/session-messages/send-message.js'

const exec = callId => ({ agent: { id: 'source-session' }, callId, signal: new AbortController().signal })

test('sends exactly the supplied text plus sender identity, queueing by default', async () => {
  const calls = []
  const controller = { prompt: async (...args) => { calls.push(args); return { accepted: true } } }
  const caller = exec('call-1')
  const receipt = await sendSessionMessage(controller, { session_id: 'target-session', message: 'Read docs/74.md and start.' }, caller)
  assert.deepEqual(receipt, { accepted: true, source_session_id: 'source-session', session_id: 'target-session' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0].mode, 'queue')
  assert.equal(calls[0][0].sessionId, 'target-session')
  assert.deepEqual(calls[0][0].content, [{ type: 'text', text: '[Message from DSH session source-session]\n\nRead docs/74.md and start.' }])
  assert.equal(calls[0][1], caller.signal)
  assert.equal('source' in calls[0][0], false)
})

test('explicit steer and queue preserve requested delivery mode', async () => {
  const modes = []
  const controller = { prompt: async request => { modes.push(request.mode); return { accepted: true } } }
  await sendSessionMessage(controller, { session_id: 'target', message: 'A separate task', mode: 'queue' }, exec('1'))
  await sendSessionMessage(controller, { session_id: 'target', message: 'Stop right now', mode: 'steer' }, exec('2'))
  assert.deepEqual(modes, ['queue', 'steer'])
})

test('an exact tool-call retry reuses the native request identity across delivery modes', async () => {
  const identities = []
  const controller = { prompt: async request => { identities.push(request.requestId); return { accepted: true } } }
  const args = { session_id: 'target', message: 'hello' }
  await sendSessionMessage(controller, { ...args, mode: 'queue' }, exec('same-call'))
  await sendSessionMessage(controller, args, exec('same-call'))
  await sendSessionMessage(controller, args, exec('new-call'))
  assert.equal(identities[0], identities[1])
  assert.notEqual(identities[1], identities[2])
})

test('rejects disabled, blank, unattributed, invalid mode or cancelled calls before sending', async () => {
  let calls = 0
  const controller = { prompt: async () => { calls++; return { accepted: true } } }
  const args = { session_id: 'target', message: 'hello' }
  await assert.rejects(sendSessionMessage(controller, args, exec('1'), false), /disabled/)
  await assert.rejects(sendSessionMessage(controller, { ...args, session_id: ' ' }, exec('1')), /empty/)
  await assert.rejects(sendSessionMessage(controller, { ...args, message: '\n' }, exec('1')), /empty/)
  await assert.rejects(sendSessionMessage(controller, args, { ...exec('1'), agent: undefined }), /originating/)
  await assert.rejects(sendSessionMessage(controller, { ...args, mode: 'context' }, exec('1')), /mode must be/)
  await assert.rejects(sendSessionMessage(controller, { ...args, mode: null }, exec('1')), /mode must be/)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(sendSessionMessage(controller, args, { ...exec('1'), signal: aborted.signal }), { name: 'AbortError' })
  assert.equal(calls, 0)
})

test('native session ownership and missing-session failures propagate without fallback', async () => {
  for (const code of ['session/not-found', 'session/agent-busy', 'session/writer-held']) {
    const failure = Object.assign(new Error(code), { code })
    const controller = { prompt: async () => { throw failure } }
    await assert.rejects(sendSessionMessage(controller, { session_id: 'target', message: 'hello' }, exec('1')), error => error === failure)
  }
})

test('only an actual accepted receipt becomes a successful tool result', async () => {
  const controller = { prompt: async () => ({ accepted: false }) }
  await assert.rejects(sendSessionMessage(controller, { session_id: 'target', message: 'hello' }, exec('1')), /did not accept/)
})

const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../src/modules/session-messages/host.js', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', external: ['@deepseek-ai/dsh-tools'], write: false,
})
const nativeRequire = createRequire(import.meta.url)
const module = { exports: {} }
new Function('require', 'module', compiled.outputFiles[0].text)(name =>
  name === '@deepseek-ai/dsh-tools' ? { defineTool: definition => definition } : nativeRequire(name), module)

test('registers collaboration tools with the original send parameters and live switches', async () => {
  const registered = new Map()
  let enabled = true
  let create = true
  let sends = 0
  const events = new Map()
  const dispose = module.exports.registerSessionMessages({
    on(name, handler) { events.set(name, handler); return () => events.delete(name) },
    tools: { register: definition => { registered.set(definition.name, definition); return () => registered.delete(definition.name) } },
    sessionController: { prompt: async () => { sends++; return { accepted: true } } },
  }, () => enabled, { canCreate: () => create, subscribe(handler) {
    events.set('loader/volatile-update', handler)
    return () => events.delete('loader/volatile-update')
  } })
  const expected = ['session_send_message', 'session_create', 'session_move', 'session_configure', 'session_archive', 'session_unarchive', 'session_list', 'session_wait']
  assert.deepEqual([...registered.keys()], expected)
  const moveTool = registered.get('session_move')
  const configureTool = registered.get('session_configure')
  const archiveTool = registered.get('session_archive')
  const unarchiveTool = registered.get('session_unarchive')
  const sendTool = registered.get('session_send_message')
  const createTool = registered.get('session_create')
  assert.deepEqual(Object.keys(sendTool.parameters).slice(0, 3), ['session_id', 'message', 'mode'])
  assert.equal(events.has('session/event'), true)
  create = false
  events.get('loader/volatile-update')()
  assert.equal(registered.has('session_create'), false)
  assert.equal(registered.has('session_move'), false)
  assert.equal(registered.has('session_configure'), false)
  assert.equal(registered.has('session_archive'), false)
  assert.equal(registered.has('session_unarchive'), false)
  await assert.rejects(configureTool.execute({}, exec('configure')), /disabled/)
  await assert.rejects(archiveTool.execute({}, exec('archive')), /disabled/)
  await assert.rejects(unarchiveTool.execute({}, exec('unarchive')), /disabled/)
  await assert.rejects(moveTool.execute({}, exec('move')), /disabled/)
  await assert.rejects(createTool.execute({}, exec('1')), /disabled/)
  enabled = false
  events.get('loader/volatile-update')()
  assert.equal(events.has('session/event'), false)
  assert.equal(registered.size, 0)
  await assert.rejects(sendTool.execute({ session_id: 'target', message: 'hi' }, exec('1')), /disabled/)
  create = true
  enabled = true
  events.get('loader/volatile-update')()
  assert.equal(events.has('session/event'), true)
  assert.deepEqual([...registered.keys()], expected)
  dispose()
  assert.equal(events.size, 0)
  assert.equal(registered.size, 0)
  assert.equal(sendTool.parameters.session_id.required, true)
  assert.equal(sendTool.parameters.message.required, true)
  assert.notEqual(sendTool.parameters.mode.required, true)
  assert.deepEqual(sendTool.parameters.mode.enum, ['steer', 'queue'])
  assert.equal(sends, 0)
})

test('dsh-mcp and session-messages share the exact session_* tools through ctx.tools and toggle independently', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alps-cross-mod-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {}, section: () => () => {}, getSectionOrder: () => 0 })
  await ctx.plugin(Tools)

  // Unscoped PTC-style root hides direct tools, matching real DSH Desktop.
  const runCodeDef = {
    name: 'run_code',
    description: 'PTC',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ptc' },
  }
  ctx.tools.setRoot({
    register: () => () => {},
    include: () => () => {},
    get: name => (name === 'run_code' ? runCodeDef : undefined),
    getAll: () => [runCodeDef],
  })

  const archivedSessionIds = []
  const workspaceA = { id: 'ws-a', path: '/repo-a', title: 'repo-a', sessionIds: ['s-a'] }
  const workspaceB = { id: 'ws-b', path: '/repo-b', title: 'repo-b', sessionIds: ['s-b'] }
  const agents = new Map([
    ['s-a', { id: 's-a', status: 'idle', session: { id: 's-a', turn: 1, permission: 'workspace-write', header: { cwd: '/repo-a' } }, model: { current: () => ({ provider: 'p', model: 'm' }) } }],
    ['s-b', { id: 's-b', status: 'idle', session: { id: 's-b', turn: 1, permission: 'workspace-write', header: { cwd: '/repo-b' } }, model: { current: () => ({ provider: 'p', model: 'm' }) } }],
  ])

  ctx.provide('profileContext', { dir })
  ctx.provide('workspaceRegistry', {
    get archivedSessionIds() { return archivedSessionIds },
    list: () => [workspaceA, workspaceB],
    async archiveSession(id) { if (!archivedSessionIds.includes(id)) archivedSessionIds.push(id) },
    async unarchiveSession(id) {
      const idx = archivedSessionIds.indexOf(id)
      if (idx >= 0) archivedSessionIds.splice(idx, 1)
    },
  })
  ctx.provide('agents', {
    get: id => agents.get(id),
    list: () => [...agents.values()],
    turnBoundaryOf: s => ({ lastTurn: s.turn }),
  })
  ctx.provide('permissionPresets', {
    defaultPreset: 'workspace-write',
    current: s => s.permission,
    resolve: name => ({ sandbox: name, approval: 'ask' }),
    set(s, p) { s.permission = p },
  })
  ctx.provide('sessionController', {
    async list() {
      return {
        items: [...agents.values()].map(a => ({
          sessionId: a.id,
          cwd: a.session.header.cwd,
          running: false,
          agentAvailable: true,
          updatedAt: 100,
          blank: false,
          projections: { values: { title: `Session ${a.id}`, permissions: { currentValue: a.session.permission } } },
        })),
      }
    },
    async resolveAgent(id) { return { agent: agents.get(id) } },
    async prompt() { return { accepted: true } },
  })

  let collabEnabled = true
  const listeners = new Set()
  const disposeCollab = registerSessionMessages(ctx, () => collabEnabled, {
    canCreate: () => true,
    inherit: () => false,
    notify: () => true,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  })
  t.after(() => disposeCollab())

  const mcpRuntime = createDshMcpRuntime(ctx, {
    listen: async () => ({ port: 17879, async close() {} }),
    tunnel: { sync() {}, stop() {}, dispose() {}, snapshot: () => ({ status: 'stopped', error: '', installed: true }) },
  })
  t.after(() => mcpRuntime.dispose())
  await mcpRuntime.start()
  const hooks = {
    onActivateSession: agent => mcpRuntime.guardMcpAgent(agent),
    getToolScope: () => mcpRuntime.getToolScope(),
    getToolContext: () => mcpRuntime.getToolContext(),
  }

  // 1. Both modules active: dsh-mcp exposes & runs the exact session_* tools from session-messages before activation.
  const toolsOn = (await listExposedTools(ctx, mcpRuntime.store, hooks)).map(t => t.name)
  for (const name of ['session_list', 'session_create', 'session_send_message', 'session_wait', 'session_configure', 'session_move', 'session_archive', 'session_unarchive']) {
    assert.ok(toolsOn.includes(name), `expected ${name} in exposed MCP tools`)
  }

  const crossList = await callExposedTool(ctx, mcpRuntime.store, 'session_list', { cwd: '/repo-b' }, new AbortController().signal, hooks)
  assert.equal(crossList.isError, false)
  assert.deepEqual(JSON.parse(crossList.content[0].text).items.map(i => i.session_id), ['s-b'])

  const archRes = await callExposedTool(ctx, mcpRuntime.store, 'session_archive', { session_id: 's-b' }, new AbortController().signal, hooks)
  assert.equal(archRes.isError, false)
  assert.deepEqual(archivedSessionIds, ['s-b'])

  const unarchRes = await callExposedTool(ctx, mcpRuntime.store, 'session_unarchive', { session_id: 's-b' }, new AbortController().signal, hooks)
  assert.equal(unarchRes.isError, false)
  assert.deepEqual(archivedSessionIds, [])

  // 2. Independence: disabling session-messages cleanly removes session_* from dsh-mcp without breaking dsh-mcp.
  collabEnabled = false
  for (const fn of listeners) fn()

  const toolsOff = (await listExposedTools(ctx, mcpRuntime.store, hooks)).map(t => t.name)
  assert.equal(toolsOff.includes('session_list'), false)
  assert.equal(toolsOff.includes('dsh_mcp_status'), true)
  const deniedWhenOff = await callExposedTool(ctx, mcpRuntime.store, 'session_list', {}, new AbortController().signal, hooks)
  assert.equal(deniedWhenOff.isError, true)

  // Re-enabling session-messages restores shared session_* tools immediately.
  collabEnabled = true
  for (const fn of listeners) fn()
  const toolsRestored = (await listExposedTools(ctx, mcpRuntime.store, hooks)).map(t => t.name)
  assert.equal(toolsRestored.includes('session_archive'), true)
})
