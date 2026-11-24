/** Stable public ids: changing them would move saved preferences. */
export const SETTINGS_ENTRY = 'alps-dsh'
export const SETTINGS_SECTION = 'my-dsh'
export const SETTINGS_NS = 'myDsh'

/** Add a module here and its implementation to the client registry. */
export const MODULES = Object.freeze([
  Object.freeze({
    id: 'sessionMessages', runtime: 'host', configKey: 'sessionMessagesEnabled',
    titleKey: 'module.sessionMessages.title', descriptionKey: 'module.sessionMessages.description',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'rewind', runtime: 'both', configKey: 'rewindEnabled',
    titleKey: 'module.rewind.title', descriptionKey: 'module.rewind.description', defaultEnabled: true,
  }),
  Object.freeze({
    id: 'rightbarEdge', runtime: 'client', configKey: 'rightbarEdgeEnabled',
    titleKey: 'module.rightbarEdge.title', descriptionKey: 'module.rightbarEdge.description', defaultEnabled: true,
  }),
  Object.freeze({
    id: 'godotWeb', runtime: 'both', configKey: 'godotWebEnabled', legacyConfigKey: 'aquariumEnabled',
    titleKey: 'module.godotWeb.title', descriptionKey: 'module.godotWeb.description', defaultEnabled: false,
  }),
  Object.freeze({
    id: 'inputHistory', runtime: 'client', configKey: 'inputHistoryEnabled',
    titleKey: 'module.inputHistory.title', descriptionKey: 'module.inputHistory.description', defaultEnabled: true,
  }),
  Object.freeze({
    id: 'uiPrototype', runtime: 'both', configKey: 'uiPrototypeEnabled',
    titleKey: 'module.uiPrototype.title', descriptionKey: 'module.uiPrototype.description', defaultEnabled: false,
  }),
  Object.freeze({
    id: 'projectPlugins', runtime: 'both', configKey: 'projectPluginsEnabled',
    titleKey: 'module.projectPlugins.title', descriptionKey: 'module.projectPlugins.description', defaultEnabled: true,
  }),
])

export function isModuleEnabled(snapshot, definition) {
  const value = snapshot?.value?.[definition.configKey]
  if (typeof value === 'boolean') return value
  // An explicitly saved new value takes priority over the previous setting.
  return !!definition.legacyConfigKey && snapshot?.value?.[definition.legacyConfigKey] === true
}
