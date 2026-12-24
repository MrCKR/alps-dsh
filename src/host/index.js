import z from '@deepseek-ai/schemastery'
import { MODULES, RETIRED_CONFIG_KEYS, SWITCHES } from '../shared/modules.js'
import { recoveryPlugin } from '../modules/work-recovery/host.js'
import { createRecoveryBridge } from '../modules/work-recovery/runtime.js'
import { registerSessionMessages } from '../modules/session-messages/host.js'
import * as sessionPrompts from '../modules/session-prompts/host.js'
import { createModuleManager } from '../platform/module-manager.js'
import * as rewind from '../modules/rewind/host.js'
import { mountGodotWeb } from '../modules/godot-web/web-host.js'
import * as uiPrototype from '../modules/ui-prototype/host.js'
import * as projectPlugins from '../modules/project-plugins/host.js'
import * as fileOpen from '../modules/file-open/host.js'
import * as gitSidebar from '../modules/git-sidebar/host.js'
import * as geminiWeb from '../modules/gemini-web/host.ts'
import * as dshMcp from '../modules/dsh-mcp/host.js'
import * as wecomBot from '../modules/wecom-bot/host.js'
import * as tvRemote from '../modules/tv-remote/host.js'

/** The same module catalogue drives Host validation and Client switch rows. */
export const Config = z.object({
  ...Object.fromEntries(SWITCHES.flatMap(module => {
    if (module.legacyConfigKey) {
      return [[module.configKey, z.boolean().volatile()], [module.legacyConfigKey, z.boolean().volatile()]]
    }
    return [[module.configKey, z.boolean().default(module.defaultEnabled).volatile()]]
  })),
  // Accept retired preferences so existing profiles and rollbacks keep their saved values.
  ...Object.fromEntries(RETIRED_CONFIG_KEYS.map(key => [key, z.boolean().volatile()])),
})

export function apply(ctx, config) {
  const webDirectory = new URL('./godot-web.local/', import.meta.url)
  const recovery = createRecoveryBridge()
  const implementations = { fileOpen, gitSidebar, geminiWeb, dshMcp, wecomBot, tvRemote, sessionPrompts, workRecovery: recoveryPlugin(recovery, config), rewind, uiPrototype, projectPlugins, godotWeb: { name: 'my-dsh/godot-web', inject: ['connection'], apply(scope) {
    scope.effect(() => mountGodotWeb(scope, webDirectory), 'godot-web: web export')
  } } }
  const definitions = MODULES.filter(module => Object.hasOwn(implementations, module.id))
  const configKeys = definitions.flatMap(({ configKey, legacyConfigKey }) => legacyConfigKey ? [configKey, legacyConfigKey] : [configKey])
  const preferences = {
    getSnapshot: () => ({ status: 'ready', value: Object.fromEntries(
      configKeys.map(key => [key, config[key]?.get()]),
    ) }),
    // This event is emitted to the owning fiber after volatile refs commit.
    subscribe: listener => ctx.on('loader/volatile-update', listener),
  }
  const runtime = createModuleManager(ctx, preferences, definitions.map(definition => ({
    ...definition, plugin: implementations[definition.id],
  })))
  ctx.effect(() => () => runtime.dispose(), 'my-dsh: Host module lifecycle')
  ctx.inject(['tools', 'sessionController', 'workspaceRegistry', 'permissionPresets', 'agents', 'agentPresets', 'llm'], scope =>
    registerSessionMessages(scope, () => config.sessionMessagesEnabled.get(), {
      recovery,
      subscribe: preferences.subscribe,
      canCreate: () => true,
      inherit: () => false,
      notify: () => true,
    }),
  )
  // The Host settings document owns persistence. Volatile fields update live
  // without restarting unrelated modules or rewriting profile files ourselves.
  ctx.inject(['settings'], scope => scope.effect(() =>
    scope.settings.configure({ auto: false }, ctx.fiber),
  ))
}
