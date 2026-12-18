import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { sendSessionMessage } from '../src/modules/session-messages/send-message.js'

const exec = callId => ({ agent: { id: 'source-session' }, callId, signal: new AbortController().signal })

test('sends exactly the supplied text plus sender identity, steering by default', async () => {
  const calls = []
  const controller = { prompt: async (...args) => { calls.push(args); return { accepted: true } } }
  const caller = exec('call-1')
  const receipt = await sendSessionMessage(controller, { session_id: 'target-session', message: 'Read docs/74.md and start.' }, caller)
  assert.deepEqual(receipt, { accepted: true, source_session_id: 'source-session', session_id: 'target-session' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0].mode, 'steer')
  assert.equal(calls[0][0].sessionId, 'target-session')
  assert.deepEqual(calls[0][0].content, [{ type: 'text', text: '[Message from DSH session source-session]\n\nRead docs/74.md and start.' }])
  assert.equal(calls[0][1], caller.signal)
  assert.equal('source' in calls[0][0], false)
})

test('explicit queue preserves delivery as a separate turn', async () => {
  const modes = []
  const controller = { prompt: async request => { modes.push(request.mode); return { accepted: true } } }
  await sendSessionMessage(controller, { session_id: 'target', message: 'A separate task', mode: 'queue' }, exec('1'))
  assert.deepEqual(modes, ['queue'])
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
  const expected = ['session_send_message', 'session_create', 'session_move', 'session_configure', 'session_list', 'session_wait']
  assert.deepEqual([...registered.keys()], expected)
  const moveTool = registered.get('session_move')
  const configureTool = registered.get('session_configure')
  const sendTool = registered.get('session_send_message')
  const createTool = registered.get('session_create')
  assert.deepEqual(Object.keys(sendTool.parameters).slice(0, 3), ['session_id', 'message', 'mode'])
  assert.equal(events.has('session/event'), true)
  create = false
  events.get('loader/volatile-update')()
  assert.equal(registered.has('session_create'), false)
  assert.equal(registered.has('session_move'), false)
  assert.equal(registered.has('session_configure'), false)
  await assert.rejects(configureTool.execute({}, exec('configure')), /disabled/)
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
