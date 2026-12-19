import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from './host.js'
import { openStore } from './store.js'
import { MAX_TEXT, matchPrefix, originalContent, route } from './contract.js'
import { registerInjection } from './injection.js'

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'alps-prompts-'))
  t.after(async () => {
    assert.equal(dirname(dir), tmpdir())
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

const signal = new AbortController().signal
const save = (store, sessionId, command) => store.write({
  sessionId, revision: store.snapshot(sessionId).revision, ...command,
}, signal)

test('favorites are global copies, edits and deletion remain session-local across restart', async t => {
  const dir = await temporary(t)
  const store = openStore(dir)
  const { favorites: [item] } = await save(store, 'A', { action: 'addFavorite', text: '  示例  ' })
  assert.equal(store.snapshot('B').favorites[0].text, '示例')
  const { rules: [rule] } = await save(store, 'B', { action: 'saveRule', position: 'system', text: item.text })
  assert.notEqual(rule.id, item.id)
  await save(store, 'B', { action: 'saveRule', id: rule.id, position: 'prefix', text: 'edited' })
  assert.equal(store.snapshot('A').favorites[0].text, '示例')
  await save(store, 'A', { action: 'deleteFavorite', id: item.id })
  await assert.rejects(save(store, 'A', { action: 'deleteRule', id: rule.id }), /not found/)
  const restored = openStore(dir)
  assert.deepEqual(restored.snapshot('A').rules, [])
  assert.deepEqual(restored.snapshot('B').favorites, [])
  assert.deepEqual(restored.rules('B'), [{ id: rule.id, position: 'prefix', text: 'edited', author: 'user', locked: true }])
  await save(restored, 'B', { action: 'deleteRule', id: rule.id })
  assert.deepEqual(openStore(dir).rules('B'), [])
})

test('stale, invalid and aborted writes cannot overwrite accepted data', async t => {
  const dir = await temporary(t)
  const store = openStore(dir)
  const cmd = { action: 'saveRule', position: 'system', text: 'first' }
  const one = save(store, 'A', cmd)
  const two = save(store, 'A', { ...cmd, text: 'second' })
  await one
  await assert.rejects(two, { status: 409 })
  for (const text of [null, ' ', 'x'.repeat(MAX_TEXT + 1), '\0']) await assert.rejects(save(store, 'A', { ...cmd, text }))
  await assert.rejects(store.write(cmd, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(openStore(dir).rules('A').map(x => x.text), ['first'])
  await writeFile(join(dir, 'alps-dsh', 'session-prompts.json'), '{"version":99}')
  assert.throws(() => openStore(dir), /format/)
})

function harness() {
  const events = new Map(), cleanups = []
  const ctx = {
    inject() {},
    on(name, handler) { events.set(name, handler); cleanups.push(() => events.delete(name)) },
    effect(setup) { cleanups.push(setup()) },
    systemPrompt: { section(value) { ctx.section = value; return () => { ctx.section = null } } },
    async dispose() { for (const cleanup of cleanups.reverse()) await cleanup() },
    events,
  }
  return ctx
}

test('queued sends retain their prefix, same-step tools, synthetic inputs and retries never duplicate it', async () => {
  const ctx = harness()
  const rules = [{ position: 'system', text: '{{literal}}' }, { position: 'prefix', text: 'original' }]
  registerInjection(ctx, { rules: id => id === 'a' ? rules : [] })
  const agent = { session: { id: 'a' } }
  const other = { session: { id: 'b' } }
  assert.equal(ctx.section.interpolate, false)
  assert.equal(ctx.section.text(agent), '{{literal}}')
  assert.equal(ctx.section.text(other), '')
  const msg = { id: 'q', role: 'user', source: { kind: 'user', rpcId: '1' }, content: [{ type: 'text', text: 'body' }, { type: 'image' }] }
  ctx.events.get('agent/inbox/inserted')({ agent, message: msg })
  rules[1].text = 'modified'
  const step = (agent, messages, decision = { kind: 'enter', startsRequestSeries: true, messages }) =>
    ctx.events.get('agent/pre-step')({ agent, messages }, async () => decision)
  const synthetic = ['runtime-context', 'schedule', 'goal', 'subagent'].map(kind => ({ ...msg, id: kind, source: { kind } }))
  const result = await step(agent, [msg, ...synthetic])
  assert.equal(result.startsRequestSeries, true)
  assert.deepEqual(result.messages.slice(1), synthetic)
  const sent = result.messages[0]
  assert.equal(sent.source.rpcId, '1')
  assert.equal(sent.id, msg.id)
  assert.deepEqual(originalContent(sent), msg.content)
  const text = sent.content[0].text + 'body'
  const match = matchPrefix(text, 0)
  assert.equal(match.data.text, 'original')
  assert.equal(text.slice(match.end), 'body')
  assert.equal(matchPrefix(text, 2), undefined)
  assert.deepEqual((await step(agent, [sent])).messages, [sent])
  assert.deepEqual((await step(agent, [])).messages, [])
  assert.deepEqual((await step(other, [msg])).messages, [msg])
  assert.deepEqual(await step(agent, [msg], { kind: 'reject' }), { kind: 'reject' })
  ctx.events.get('session/event')(agent.session, { type: 'user/message', data: sent })
  assert.match((await step(agent, [msg])).messages[0].content[0].text, /modified/)
  rules.length = 0
  assert.equal(ctx.section.text(agent), '')
  assert.deepEqual((await step(agent, [msg])).messages, [msg])
  await ctx.dispose()
  assert.equal(ctx.section, null)
  assert.equal(ctx.events.size, 0)
})

test('host route scopes requests, rejects cross-origin updates and shuts down without losing data', async t => {
  const dir = await temporary(t)
  const ctx = harness()
  let endpoint, resolutions = 0
  ctx.profileContext = { dir }
  ctx.connection = { fetch: { register(value) { endpoint = value; return () => { endpoint = null } } } }
  ctx.sessionController = { async resolveAgent(id) { resolutions++; return { agent: { session: { id } } } } }
  apply(ctx)
  assert.equal(endpoint.path, route)
  const send = (body, origin = 'http://localhost') => endpoint.fetch(new Request('http://localhost' + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'a', ...body }),
  }))
  const { revision } = await (await send({ action: 'get' })).json()
  const cmd = { revision, action: 'saveRule', position: 'system', text: 'A' }
  assert.equal((await send(cmd, 'https://example.org')).status, 403)
  assert.equal(resolutions, 0)
  assert.equal((await send(cmd)).status, 200)
  assert.equal((await send(cmd)).status, 409)
  assert.equal(ctx.section.text({ session: { id: 'a' } }), 'A')
  await ctx.dispose()
  assert.equal(endpoint, null)
  assert.equal(openStore(dir).rules('a')[0].text, 'A')
})
