// Explicit online acceptance only. Uses one test profile, synthetic messages,
// no user sessions, no tool execution, no installed profile changes.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire, registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const mode = process.argv[3] ?? 'stream'
assert.ok(['stream','task','chat'].includes(mode))

if (!process.versions.electron) {
  assert.equal(process.argv[2], '--online', 'Requires --online and sends synthetic messages to Google.')
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, [__filename, '--online', mode], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 500000,
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} else {
  assert.equal(process.argv[2], '--online')
  const anchor = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = anchor('@deepseek-ai/cordis')
  const Loader = anchor('@deepseek-ai/cordis-plugin-loader').default
  const { default: LlmRuntime, BlockAssembler } = anchor('@deepseek-ai/dsh-llm')
  let resolving = false
  registerHooks({ resolve(id, context, next) {
    if (resolving || !id.startsWith('@deepseek-ai/')) return next(id, context)
    resolving = true
    try { return { shortCircuit: true, url: pathToFileURL(anchor.resolve(id)).href } }
    finally { resolving = false }
  } })
  const Alps = require('../../../index.js')
  const ctx = new Context()
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'alps-gw-smoke-'))
  let endpoint
  async function api(input) {
    const origin = 'http://127.0.0.1:60000'
    const res = await endpoint.fetch(new Request(origin + endpoint.path, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(input),
    }))
    const data = await res.json()
    if (!res.ok || data.error) throw Error(data.error || String(res.status))
    return data
  }
  async function run() {
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(__filename).href })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin({ name: 'gemini-web-smoke', apply(scope) {
      scope.provide('profileContext', { dir: scratch })
      scope.provide('connection', { fetch: { register(route) {
        assert.equal(route.path, '/api/alps-dsh/gemini-web')
        endpoint = route
        return () => { endpoint = undefined }
      } } })
    } })
    await ctx.plugin(Alps, { rewindEnabled: false, projectPluginsEnabled: false, sessionMessagesEnabled: false,
      workRecoveryEnabled: false, geminiWebEnabled: true })
    await new Promise(resolve => setImmediate(resolve))
    const { profiles } = await api({ action: 'status' })
    assert.equal(profiles.length, 1, 'Select one connected test profile before running this test')
    const [profile] = profiles
    await api({ action: 'bind', profile, alias: 'Fixture' })
    await api({ action: 'update', profile, tools: true, mode, timeout: 175 })
    const provider = 'gemini-web'
    const models = await ctx.llm.listModels(provider)
    const wanted = { stream: '4 Hydrogen', task: '4 Neon · Spark', chat: '4 Neon · Web Chat' }[mode]
    const model = models.find(m => m.name.endsWith(wanted))?.id
    assert.ok(model, `${wanted} unavailable`)
    const tools = [{ name: 'lookup', description: 'Read a synthetic inventory record', parameters: {
      type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'], additionalProperties: false,
    } }]
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Use lookup once for SKU SKY-12. Wait for the tool result. Then answer only with the decimal quantity in stock.' }] }]
    const call = async () => {
      const prepared = await ctx.llm.prepareCall({ provider, model })
      const output = new BlockAssembler()
      for await (const chunk of prepared.stream({ ...prepared.config, messages, tools, sessionId: 'gemini-web-fixture' })) output.push(chunk)
      console.log('Finish', output.finish?.kind, output.finish?.failure?.code ?? '')
      return output
    }
    const first = await call()
    assert.equal(first.finish.kind, 'tool-calls')
    const [tool] = first.blocks()
    assert.equal(first.blocks().length, 1)
    assert.equal(tool.name, 'lookup')
    assert.deepEqual(JSON.parse(tool.arguments), { sku: 'SKY-12' })
    messages.push(first.message({ provider, model }), { role: 'tool', toolCallId: tool.id, content: [{ type: 'text', text: '{"quantity":73}' }] })
    const second = await call()
    assert.equal(second.finish.kind, 'stop')
    assert.equal(second.blocks()[0]?.text?.trim(), '73')
    console.log('Gemini Web tool request and result passed')
  }
  run().finally(async () => {
    await ctx.fiber.dispose()
    if (path.dirname(scratch) === os.tmpdir() && path.basename(scratch).startsWith('alps-gw-smoke-')) {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
