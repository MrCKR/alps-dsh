import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Alps from '../../../index.js'

const ctx = new Context()
try {
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await ctx.plugin({ name: 'fixture-projections', apply(scope) {
    scope.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined, dispose: () => {} }) })
  } })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeRegistry)
  const routes = new Map()
  await ctx.plugin({ name: 'collaboration-fixture', apply(scope) {
    scope.provide('profileContext', {})
    scope.provide('connection', { fetch: { register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } } })
    for (const key of ['sessionController', 'workspaceRegistry', 'permissionPresets', 'agents', 'agentPresets', 'llm']) {
      scope.provide(key, {})
    }
  } })
  const plugin = ctx.plugin(Alps, { rewindEnabled: false, projectPluginsEnabled: false })
  await plugin
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ctx.tools.getAll().map(tool => tool.name).sort(), ['session_archive', 'session_configure', 'session_create', 'session_list', 'session_move', 'session_send_message', 'session_unarchive', 'session_wait'])
  assert.ok(routes.has('/api/alps-dsh/session-tree'))
  await plugin.dispose()
  assert.equal(routes.size, 0)
  assert.equal(ctx.tools.getAll().length, 0)
} finally {
  await ctx.fiber.dispose()
}
