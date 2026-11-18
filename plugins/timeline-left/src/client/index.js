import { MODULES, SETTINGS_ENTRY, SETTINGS_NS } from '../shared/modules.js'
import { zh, en } from '../platform/locales.js'
import { registerSettings } from '../platform/SettingsPage.js'
import { createModuleManager } from '../platform/module-manager.js'
import * as timeline from '../modules/timeline/index.js'
import * as rewind from '../modules/rewind/client.js'

/** Platform code knows module identities, not their DOM or session state. */
export const inject = ['slots', 'locale', 'configForms']
export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, { zh, en }), 'my-dsh: dictionary')
  const form = ctx.configForms.get(SETTINGS_ENTRY)
  registerSettings(ctx, form)
  const implementations = { timeline, rewind }
  const runtime = createModuleManager(ctx, form, MODULES.filter(definition => definition.runtime === 'client' || definition.runtime === 'both').map(definition => ({
    ...definition,
    plugin: { name: 'my-dsh/' + definition.id, ...implementations[definition.id] },
  })))
  ctx.effect(() => () => runtime.dispose(), 'my-dsh: module manager')
}
