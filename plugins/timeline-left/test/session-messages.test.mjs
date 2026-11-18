import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { sendSessionMessage } from '../src/modules/session-messages/send-message.js'

const exec = callId => ({ agent: { id: 'source-session' }, callId, signal: new AbortController().signal })

test('sends exactly the supplied text plus sender identity, using the native queue', async () => {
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

test('an exact tool-call retry reuses the native request identity', async () => {
  const identities = []
  const controller = { prompt: async request => { identities.push(request.requestId); return { accepted: true } } }
  const args = { session_id: 'target', message: 'hello' }
  await sendSessionMessage(controller, args, exec('same-call'))
  await sendSessionMessage(controller, args, exec('same-call'))
  await sendSessionMessage(controller, args, exec('new-call'))
  assert.equal(identities[0], identities[1])
  assert.notEqual(identities[1], identities[2])
})

test('rejects disabled, blank, unattributed or cancelled calls before sending', async () => {
  let calls = 0
  const controller = { prompt: async () => { calls++; return { accepted: true } } }
  const args = { session_id: 'target', message: 'hello' }
  await assert.rejects(sendSessionMessage(controller, args, exec('1'), false), /disabled/)
  await assert.rejects(sendSessionMessage(controller, { ...args, session_id: ' ' }, exec('1')), /empty/)
  await assert.rejects(sendSessionMessage(controller, { ...args, message: '\n' }, exec('1')), /empty/)
  await assert.rejects(sendSessionMessage(controller, args, { ...exec('1'), agent: undefined }), /originating/)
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

test('registers exactly one tool with two parameters and a live module switch', async () => {
  const registered = []
  let enabled = true
  let sends = 0
  module.exports.registerSessionMessages({
    tools: { register: (definition, options) => { registered.push({ definition, options }); return () => {} } },
    sessionController: { prompt: async () => { sends++; return { accepted: true } } },
  }, () => enabled)
  assert.equal(registered.length, 1)
  const { definition, options } = registered[0]
  assert.equal(definition.name, 'session_send_message')
  assert.deepEqual(Object.keys(definition.parameters), ['session_id', 'message'])
  const signal = new AbortController().signal
  assert.equal(options.when({ signal }), true)
  enabled = false
  assert.equal(options.when({ signal }), false)
  await assert.rejects(definition.execute({ session_id: 'target', message: 'hi' }, exec('1')), /disabled/)
  assert.equal(sends, 0)
})
