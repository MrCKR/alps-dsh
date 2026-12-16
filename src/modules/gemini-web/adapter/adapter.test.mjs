import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { encode, parseCalls, outputMode } from './protocol.ts'

const provider = 'gemini-web'
const model = 'account-test'
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const tools = [{ name: 'lookup', description: 'test', parameters: {
  type: 'object', required: ['key'], properties: { key: { type: 'integer', minimum: 1 } }, additionalProperties: false,
} }]
const meta = ['c_x', 'r_y', 'rc_z']
const fixture = () => ({ id: model, name: 'Test', identity: 'account', version: 1, profile: 'a', mode: 'stream', effort: 'low', tools: true, timeout: 30 })
const options = { provider, model, sessionId: 'session-1', messages: [user('hello')], tools }
const envelope = body => `DSH_TOOLS_V1\n${body}\nDSH_END`
const valid = 'id_1 lookup { "key": 2 }'

test('strict, bounded, all-or-nothing tool requests preserve argument bytes', () => {
  const calls = parseCalls(envelope(valid), tools, [])
  assert.equal(calls[0].arguments, '{ "key": 2 }')
  for (const bad of ['x other {}', 'x lookup {"key":"2"}', 'x lookup {"key":0}', 'x lookup {}',
    'x lookup {"key":1,"extra":true}', 'x lookup [{"key":1}]', 'x lookup {"key":2,"__proto__":{}}',
    'x lookup {"key":2} tail', 'x lookup {"key":', `${valid}\n${valid}`,
    Array.from({ length: 17 }, (_, i) => `t${i} lookup {"key":1}`).join('\n')]) {
    assert.throws(() => parseCalls(envelope(bad), tools, []), { code: 'MALFORMED_RESPONSE' })
  }
  assert.throws(() => parseCalls(envelope(valid), tools, [{ role: 'assistant', content: calls }]))
  assert.equal(outputMode('DSH_TOOLS_V1\r'), 'pending')
  assert.equal(outputMode('Example: ' + envelope(valid)), 'text')
})

test('only projected prefix matches can resume and changes force complete history', () => {
  const route = fixture()
  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }
  const cursor = encode(options, route, 'low').commit(meta, assistant.content)
  const next = { ...options, messages: [...options.messages, assistant, user('next')] }
  assert.deepEqual(encode(next, route, 'low', cursor).meta, meta)
  for (const change of [{ system: 'new' }, { tools: [] }, { messages: [user('edited'), assistant, user('next')] },
    { messages: [user('summary')] }, { messages: [user('hello'), assistant] },
    { messages: [...next.messages, { role: 'system', content: [] }] }]) {
    assert.equal(encode({ ...next, ...change }, route, 'low', cursor).meta, undefined)
  }
  for (const change of [{ profile: 'b' }, { id: 'new' }, { identity: 'new' }, { version: 2 }, { mode: 'chat' }, { mode: 'task' }]) {
    assert.equal(encode(next, { ...route, ...change }, 'low', cursor).meta, undefined)
  }
  assert.equal(encode(next, route, 'high', cursor).meta, undefined)
})

const runtime = process.env.DSH_NODE_EXECUTABLE
if (process.argv[2] !== '--offline-host') {
  test('installed DSH Adapter and BlockAssembler integrate offline', { skip: !runtime || !process.env.DSH_INSTALL_DIR }, () => {
    const loader = new URL('../../../../test/host-runtime-loader.mjs', import.meta.url)
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    delete env.NODE_TEST_CONTEXT
    const proc = spawnSync(runtime, ['--import', loader.href, fileURLToPath(import.meta.url), '--offline-host'],
      { env, stdio: 'inherit', timeout: 20000, windowsHide: true })
    if (proc.error) throw proc.error
    assert.equal(proc.status, 0)
  })
} else {
  const { LlmAdapter, BlockAssembler, attributionHeaders, default: LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const { Context } = await import('@deepseek-ai/cordis')
  const { createAdapter, providerHeaders } = await import('./index.ts')
  const rig = (generate = async function* () { yield { delta: 'hi', meta } }) => {
    const route = fixture(), inputs = []
    const adapter = createAdapter({ routes: () => [route], generate(r, input) {
      inputs.push(input)
      return generate(input)
    } })
    return { adapter, route, inputs }
  }
  const run = async (a, params = {}) => {
    const assembler = new BlockAssembler()
    const chunks = await Array.fromAsync(a.stream({ ...options, ...params }))
    assert.equal(chunks.filter(c => c.type === 'finish').length, 1)
    assert.equal(chunks.at(-1).type, 'finish')
    for (const chunk of chunks) assembler.push(chunk)
    return { chunks, reason: assembler.finish, blocks: assembler.blocks(), message: () => assembler.message({ provider, model }) }
  }

  test('real runtime registers, prepares, resolves, streams and unregisters without provider I/O', async () => {
    const ctx = new Context()
    const { adapter, inputs, route } = rig()
    assert.ok(adapter instanceof LlmAdapter)
    assert.deepEqual(providerHeaders(), attributionHeaders())
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin({ name: 'gemini-test', inject: ['llm'], apply(scope) {
        scope.llm.registerAdapter([provider], adapter)
      } })
      assert.equal((await ctx.llm.listModels(provider))[0].id, model)
      const prepared = await ctx.llm.prepareCall({ provider, model })
      assert.equal(prepared.retryPolicy.maxRetries, 0)
      assert.equal(prepared.config.reasoningEffort, 'low')
      assert.deepEqual(prepared.inputModalities, ['text'])
      const { reason, blocks } = await run(prepared, prepared.config)
      assert.equal(reason.kind, 'stop')
      assert.deepEqual(blocks, [{ type: 'text', text: 'hi' }])
      assert.equal(inputs.length, 1)
      assert.deepEqual(inputs[0].headers, attributionHeaders())
      for (const mode of ['chat', 'task']) {
        route.mode = mode
        route.version++
        const web = await ctx.llm.prepareCall({ provider, model })
        assert.equal(web.config.reasoningEffort, undefined)
        assert.equal((await adapter.resolveModel(provider, model)).reasoning, undefined)
        assert.equal((await run(web, web.config)).reason.kind, 'stop')
        assert.ok(!Object.hasOwn(inputs.at(-1), 'effort'))
      }
    } finally { await ctx.fiber.dispose() }
  })

  test('route snapshots never dispatch stale or mismatched generations', async () => {
    const { adapter, inputs, route } = rig()
    const prepared = await adapter.prepareCall(provider, model)
    assert.deepEqual(prepared.model.reasoning.efforts.map(e => e.id), ['off', 'low', 'medium', 'high'])
    route.version++
    assert.equal((await run(prepared)).reason.kind, 'error')
    assert.equal((await run(adapter, { reasoningEffort: 'unknown' })).reason.kind, 'error')
    await assert.rejects(adapter.resolveModel(provider, 'absent'), { code: 'UNKNOWN_MODEL' })
    assert.equal(inputs.length, 0)
  })

  for (const mode of ['chat', 'task']) test(`${mode} replays all messages and tools without keeping or sending a cursor`, async () => {
    const { adapter, inputs, route } = rig(async function* () {
      yield { delta: inputs.length === 2 ? 'DSHCALLS [{"id":"id_1","name":"lookup","arguments":{"key":2}}] DSHEND' : 'ok', meta }
    })
    const system = 'Stay concise.'
    const first = await run(adapter, { system })
    const messages = [...options.messages, first.message(), user('next')]
    const stale = await adapter.prepareCall(provider, model)
    route.mode = mode
    assert.equal((await run(stale, { system, messages })).reason.failure.code, 'UNKNOWN_MODEL')
    const second = await run(adapter, { system, messages })
    assert.equal(second.reason.kind, 'tool-calls')
    messages.push(second.message(), { role: 'tool', toolCallId: 'id_1', content: [{ type: 'text', text: 'found' }] })
    assert.equal((await run(adapter, { system, messages })).reason.kind, 'stop')
    for (const input of inputs.slice(1)) {
      assert.ok(!Object.hasOwn(input, 'meta'))
      assert.ok(!Object.hasOwn(input, 'effort'))
      const json = JSON.parse(input.text.split('\n').at(-1))
      assert.equal(json.system, system)
      assert.deepEqual(json.tools, tools)
      assert.equal(json.messages[0].content[0].text, 'hello')
      assert.equal(json.messages[2].content[0].text, 'next')
    }
    assert.match(inputs[2].text, /found/)
    route.mode = 'stream'
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('continue'))
    await run(adapter, { system, messages })
    assert.equal(inputs[3].meta, undefined)
    assert.match(inputs[3].text, /hello/)
  })

  test('split control prefix, raw tool results, auxiliary requests, branches and account changes', async () => {
    const { adapter, inputs, route } = rig(async function* () {
      if (inputs.length === 1) {
        for (const delta of envelope(`${valid}\nid_2 lookup {"key":3}`)) yield { delta }
      } else yield { delta: 'ok' }
      yield { meta }
    })
    const first = await run(adapter)
    assert.equal(first.reason.kind, 'tool-calls')
    assert.equal(first.blocks[0].arguments, '{ "key": 2 }')
    assert.equal(first.blocks.length, 2)
    const messages = [...options.messages, first.message(), ...first.blocks.map(b => ({
      role: 'tool', toolCallId: b.id, content: [{ type: 'text', text: 'found' }],
    }))]
    await run(adapter, { messages, purpose: 'title' })
    await run(adapter, { messages, sessionId: 'fork' })
    await run(adapter, { messages })
    assert.equal(inputs[1].meta, undefined)
    assert.equal(inputs[2].meta, undefined)
    assert.deepEqual(inputs[3].meta, meta)
    assert.equal(JSON.parse(inputs[3].text).messages[1].toolCallId, 'id_2')
    assert.doesNotMatch(inputs[3].text, /hello/)
    route.identity = 'different'
    assert.equal((await run(adapter, { messages })).reason.failure.code, 'AUTH')
    assert.equal(inputs.length, 4)
  })

  test('tool examples, disabled tools, incomplete and invalid batches never execute', async () => {
    for (const text of ['Example ' + envelope(valid), '```\n' + envelope(valid) + '\n```', '{"name":"lookup"}']) {
      const { adapter } = rig(async function* () { yield { delta: text } })
      assert.deepEqual((await run(adapter)).blocks, [{ type: 'text', text }])
    }
    const { adapter, route, inputs } = rig(async function* () { yield { delta: envelope(valid + '\ninvalid unknown {}') } })
    assert.equal((await run(adapter)).chunks.length, 1)
    route.tools = false
    assert.equal((await run(adapter)).blocks[0].type, 'text')
    assert.doesNotMatch(inputs[1].text, /lookup/)
    const incomplete = rig(async function* () { yield { delta: 'DSH_TOOLS_V1\n' + valid } })
    assert.equal((await run(incomplete.adapter)).reason.failure.code, 'MALFORMED_RESPONSE')
  })

  test('terminal chunks release the session and cancellation cannot finish a tool call', async () => {
    const { adapter, inputs } = rig(async function* () { yield { delta: envelope(valid) } })
    const controller = new AbortController()
    const it = adapter.stream({ ...options, signal: controller.signal })
    assert.equal((await it.next()).value.blockType, 'tool-call')
    controller.abort()
    assert.equal((await it.next()).value.reason.kind, 'aborted')
    assert.ok(inputs[0].signal.aborted)
    const result = await run(adapter, { signal: AbortSignal.timeout(2000) })
    assert.equal(result.reason.kind, 'tool-calls')
    assert.equal(inputs.length, 2)
    await it.return()
  })

  test('abort wakes queued and pending calls, release handles early return and failures redact details', async () => {
    const { adapter, inputs } = rig(async function* () {
      yield { delta: 'a' }
      await new Promise(() => {})
    })
    const active = new AbortController(), queued = new AbortController()
    const stream = adapter.stream({ ...options, signal: active.signal })
    assert.equal((await stream.next()).value.type, 'block-start')
    assert.equal((await stream.next()).value.text, 'a')
    const pending = stream.next()
    const waiting = run(adapter, { signal: queued.signal })
    queued.abort()
    assert.equal((await waiting).reason.kind, 'aborted')
    assert.equal(inputs.length, 1)
    active.abort()
    assert.equal((await pending).value.type, 'block-end')
    assert.equal((await stream.next()).value.reason.kind, 'aborted')
    await stream.return()
    const next = adapter.stream(options)
    await next.next()
    await next.return()
    assert.ok(inputs[1].signal.aborted)
    for (const code of ['AUTH', 'STALE', 'RATE_LIMIT', 'TIMEOUT', 'PROTOCOL', 'OFFLINE', 'ABORTED']) {
      const failing = rig(async function* () { throw Object.assign(Error('private details'), { code }) })
      const { reason } = await run(failing.adapter)
      assert.equal(reason.kind, code === 'ABORTED' ? 'aborted' : 'error')
      assert.doesNotMatch(reason.failure.message, /private details/)
      assert.equal(failing.inputs.length, 1)
    }
  })
}
