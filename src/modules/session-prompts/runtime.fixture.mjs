// Loaded only by runtime.test.mjs through the network-disabled Host loader.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as bundle from '../../../index.js'
import { route } from './contract.js'

const root = await mkdtemp(join(tmpdir(), 'alps-session-prompts-host-'))
const ctx = new Context()
const handlers = new Map()
const user = { id: 'test', header: { cwd: root }, surface: { nodes: [] } }
let projection, state
const post = async body => {
  const response = await handlers.get(route)(new Request('http://localhost' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: user.id, ...body }),
  }))
  const result = await response.json()
  assert.equal(response.status, 200, result.error)
  return result
}
try {
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await ctx.plugin({ name: 'session-prompts-fixture', apply(scope) {
    scope.provide('profileContext', { dir: root })
    scope.provide('connection', { fetch: { register({ path, fetch }) {
      handlers.set(path, fetch)
      return () => handlers.delete(path)
    } } })
    scope.provide('sessionController', { resolveAgent: async () => ({ agent: { session: user } }) })
    scope.provide('llm', {})
    scope.provide('sessionProjections', { async register(definition) {
      projection = definition
      state = definition.init()
      return { stateOf: () => state, dispose() {} }
    } })
  } })
  await ctx.plugin(SystemPrompt)
  const mounted = ctx.plugin(bundle, { rewindEnabled: false, gitSidebarEnabled: false, workRecoveryEnabled: false, projectPluginsEnabled: false })
  await mounted
  await new Promise(resolve => setImmediate(resolve))
  const initial = await post({ action: 'get' })
  assert.deepEqual(initial.rules, [])
  const data = await post({ action: 'saveRule', position: 'system', text: '{{literal}}', revision: initial.revision })
  const assemble = session => ctx.systemPrompt.assemble({ session })
  const admitted = (await assemble(user)).systemUpdates(false)
  assert.ok(admitted.some(x => x.message.content.some(part => part.text === '{{literal}}')))
  for (const update of admitted) state = projection.apply(state, { type: 'system/message', data: update })
  user.surface.nodes.push(0)
  assert.deepEqual((await assemble(user)).systemUpdates(false), [])
  const other = await assemble({ id: 'other' })
  assert.ok(!other.sections.some(x => x.text.includes('{{literal}}')))
  await post({ action: 'deleteRule', id: data.rules[0].id, revision: data.revision })
  assert.ok((await assemble(user)).systemUpdates(false).length)
  await mounted.dispose()
  assert.equal(handlers.has(route), false)
} finally {
  await ctx.fiber.dispose()
  assert.equal(dirname(root), tmpdir())
  await rm(root, { recursive: true, force: true })
}
