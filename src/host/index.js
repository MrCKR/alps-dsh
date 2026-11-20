import z from '@deepseek-ai/schemastery'
import { MODULES } from '../shared/modules.js'
import { registerSessionMessages } from '../modules/session-messages/host.js'
import { createModuleManager } from '../platform/module-manager.js'
import * as rewind from '../modules/rewind/host.js'
import { mountGodotWeb } from '../modules/godot-web/web-host.js'

/** The same module catalogue drives Host validation and Client switch rows. */
export const Config = z.object(Object.fromEntries(MODULES.flatMap(module => {
  if (module.legacyConfigKey) {
    return [[module.configKey, z.boolean().volatile()], [module.legacyConfigKey, z.boolean().volatile()]]
  }
  return [[module.configKey, z.boolean().default(module.defaultEnabled).volatile()]]
})))

export function apply(ctx, config) {
  const definitions = MODULES.filter(module => module.id === 'rewind' || module.id === 'godotWeb')
  const webDirectory = new URL('./godot-web.local/', import.meta.url)
  const godotWeb = { name: 'my-dsh/godot-web', inject: ['connection'], apply(scope) {
    scope.effect(() => mountGodotWeb(scope, webDirectory), 'godot-web: web export')
  } }
  const configKeys = definitions.flatMap(({ configKey, legacyConfigKey }) => legacyConfigKey ? [configKey, legacyConfigKey] : [configKey])
  const preferences = {
    getSnapshot: () => ({ status: 'ready', value: Object.fromEntries(
      configKeys.map(key => [key, config[key]?.get()]),
    ) }),
    // This event is emitted to the owning fiber after volatile refs commit.
    subscribe: listener => ctx.on('loader/volatile-update', listener),
  }
  const runtime = createModuleManager(ctx, preferences, definitions.map(definition => ({
    ...definition, plugin: definition.id === 'rewind' ? rewind : godotWeb,
  })))
  ctx.effect(() => () => runtime.dispose(), 'my-dsh: Host module lifecycle')
  ctx.inject(['tools', 'sessionController'], scope =>
    registerSessionMessages(scope, () => config.sessionMessagesEnabled.get()),
  )
  // The Host settings document owns persistence. Volatile fields update live
  // without restarting unrelated modules or rewriting profile files ourselves.
  ctx.inject(['settings'], scope => scope.effect(() =>
    scope.settings.configure({ auto: false }, ctx.fiber),
  ))
}
