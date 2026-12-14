import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Tools from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Alps from '../../../index.js'

const ctx = new Context()
try {
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin({ name: 'collaboration-fixture', apply(scope) {
    for (const key of ['sessionController', 'workspaceRegistry', 'permissionPresets', 'agents', 'agentPresets', 'llm']) {
      scope.provide(key, {})
    }
  } })
  const plugin = ctx.plugin(Alps, { rewindEnabled: false, projectPluginsEnabled: false })
  await plugin
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ctx.tools.definitions().map(tool => tool.name).sort(), ['session_create', 'session_list', 'session_send_message', 'session_wait'])
  await plugin.dispose()
  assert.equal(ctx.tools.definitions().length, 0)
} finally {
  await ctx.fiber.dispose()
}
