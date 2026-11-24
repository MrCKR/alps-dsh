import { MODULES, SETTINGS_ENTRY, SETTINGS_NS } from '../shared/modules.js'
import { zh, en } from '../platform/locales.js'
import { registerSettings } from '../platform/SettingsPage.js'
import { createModuleManager } from '../platform/module-manager.js'
import * as rewind from '../modules/rewind/client.js'
import * as rightbarEdge from '../modules/rightbar-edge/client.js'
import * as godotWeb from '../modules/godot-web/index.js'
import * as inputHistory from '../modules/input-history/client.js'
import * as uiPrototype from '../modules/ui-prototype/client.js'
import * as projectPlugins from '../modules/project-plugins/client.js'

/** Platform code knows module identities, not their DOM or session state. */
export const inject = ['slots', 'locale', 'configForms']
export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, { zh, en }), 'my-dsh: dictionary')
  const form = ctx.configForms.get(SETTINGS_ENTRY)
  registerSettings(ctx, form)
  const implementations = { rewind, rightbarEdge, godotWeb, inputHistory, uiPrototype, projectPlugins }
  const runtime = createModuleManager(ctx, form, MODULES.filter(definition => definition.runtime === 'client' || definition.runtime === 'both').map(definition => ({
    ...definition,
    plugin: { name: 'my-dsh/' + definition.id, ...implementations[definition.id] },
  })))
  ctx.effect(() => () => runtime.dispose(), 'my-dsh: module manager')
}
