import z from '@deepseek-ai/schemastery'
import { MODULES } from '../shared/modules.js'
import { registerSessionMessages } from '../modules/session-messages/host.js'
import { createModuleManager } from '../platform/module-manager.js'
import * as rewind from '../modules/rewind/host.js'

/** The same module catalogue drives Host validation and Client switch rows. */
export const Config = z.object(Object.fromEntries(MODULES.map(module => [
  module.configKey, z.boolean().default(module.defaultEnabled).volatile(),
])))

export function apply(ctx, config) {
  const definition = MODULES.find(module => module.id === 'rewind')
  const preferences = {
    getSnapshot: () => ({ status: 'ready', value: { rewindEnabled: config.rewindEnabled.get() } }),
    // This event is emitted to the owning fiber after volatile refs commit.
    subscribe: listener => ctx.on('loader/volatile-update', listener),
  }
  const runtime = createModuleManager(ctx, preferences, [{ ...definition, plugin: rewind }])
  ctx.effect(() => () => runtime.dispose(), 'my-dsh: rewind Host lifecycle')
  ctx.inject(['tools', 'sessionController'], scope =>
    registerSessionMessages(scope, () => config.sessionMessagesEnabled.get()),
  )
  // The Host settings document owns persistence. Volatile fields update live
  // without restarting unrelated modules or rewriting profile files ourselves.
  ctx.inject(['settings'], scope => scope.effect(() =>
    scope.settings.configure({ auto: false }, ctx.fiber),
  ))
}
