import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Alps from '../../../index.js'

const [dir, stage] = process.argv.slice(2)
const ctx = new Context()
const calls = []
const routes = new Map()
const agent = {
  id: 'fixture', session: { header: { createdAt: 1, cwd: dir }, seq: 2 }, model: { current: () => ({ provider: 'fake', model: 'offline' }) },
  inbox: { nextTurn: [], nextStep: [] }, status: stage === 'prepare' ? 'running' : 'idle',
}
const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }, { type: 'user/message', seq: 1, data: {} }]
if (stage !== 'prepare') events.push({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'interrupted' } } })
const permission = 'read-only'
const services = {
  profileContext: { dir }, llm: {}, jobs: { list: () => [] }, sessions: { flush: async () => true },
  connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
  agents: { get: id => id === agent.id ? agent : undefined, list: () => [agent], turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: 0 }) },
  workspaceRegistry: { list: () => [{ id: 'work', sessionIds: ['fixture'] }], archivedSessionIds: [] },
  permissionPresets: { current: () => permission }, agentPresets: { presetForSession: () => 'standard' },
  sessionController: {
    state: async () => ({ pendingInput: [] }), resolveAgent: async () => ({ agent }),
    events: async () => ({ records: events.map(event => ({ event })) }),
    projections: async () => ({ kind: 'sequenced', asOfSeq: events.length - 1, values: { title: 'Offline test',
      permissions: { currentValue: permission }, inbox: { 'next-turn': [], 'next-step': [] } } }),
    prompt: async request => { calls.push(request); return { accepted: true } },
  },
}
async function request(body) {
  const path = '/api/alps-dsh/work-recovery'
  const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify(body),
  }))
  assert.equal(response.status, 200)
  return response.json()
}
try {
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await ctx.plugin({ name: 'fixture-projections', apply(scope) {
    scope.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined, dispose: () => {} }) })
  } })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeRegistry)
  await ctx.plugin({ name: 'offline-restart-fixture', apply(scope) {
    for (const [name, service] of Object.entries(services)) scope.provide(name, service)
  } })
  const owner = ctx.plugin(Alps, { rewindEnabled: false, projectPluginsEnabled: false })
  await owner
  await new Promise(resolve => setImmediate(resolve))
  let response = await request({ action: 'status' })
  if (stage === 'prepare') {
    assert.equal(response.phase, 'live')
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.equal(calls.length, 0)
  } else if (stage === 'recover') {
    const deadline = Date.now() + 4000
    while (response.phase === 'restoring' && Date.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve))
      response = await request({ action: 'status' })
    }
    assert.equal(response.phase, 'done')
    assert.equal(response.items[0].state, 'resumed', JSON.stringify(response.items))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionId, 'fixture')
  } else {
    assert.equal(response.phase, 'live')
    assert.equal(calls.length, 0)
  }
  await owner.dispose()
  assert.equal(routes.size, 0)
} finally { await ctx.fiber.dispose() }
