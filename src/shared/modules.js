/** Stable public ids: changing them would move saved preferences. */
export const SETTINGS_ENTRY = 'alps-dsh'
export const SETTINGS_SECTION = 'my-dsh'
export const SETTINGS_NS = 'myDsh'

/** Add a module here and its implementation to the client registry. */
export const MODULES = Object.freeze([
  Object.freeze({
    id: 'sessionMessages', runtime: 'both', configKey: 'sessionMessagesEnabled',
    titleKey: 'module.sessionMessages.title', descriptionKey: 'module.sessionMessages.description',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'workRecovery', runtime: 'both', configKey: 'workRecoveryEnabled', defaultEnabled: true,
    titleKey: 'module.workRecovery.title', descriptionKey: 'module.workRecovery.description',
  }),
  Object.freeze({
    id: 'rewind', runtime: 'both', configKey: 'rewindEnabled',
    titleKey: 'module.rewind.title', descriptionKey: 'module.rewind.description', defaultEnabled: true,
  }),
  Object.freeze({
    id: 'geminiWeb', runtime: 'both', configKey: 'geminiWebEnabled', defaultEnabled: false,
    titleKey: 'module.geminiWeb.title', descriptionKey: 'module.geminiWeb.description',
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
  Object.freeze({
    id: 'fileOpen', runtime: 'both', configKey: 'fileOpenEnabled', defaultEnabled: true,
    titleKey: 'module.fileOpen.title', descriptionKey: 'module.fileOpen.description',
  }),
  Object.freeze({
    id: 'gitSidebar', runtime: 'both', configKey: 'gitSidebarEnabled', defaultEnabled: true,
    titleKey: 'module.gitSidebar.title', descriptionKey: 'module.gitSidebar.description',
  }),
  Object.freeze({
    id: 'sessionPrompts', runtime: 'both', configKey: 'sessionPromptsEnabled', defaultEnabled: true,
    titleKey: 'module.sessionPrompts.title', descriptionKey: 'module.sessionPrompts.description',
  }),
  Object.freeze({
    id: 'dshMcp', runtime: 'both', configKey: 'dshMcpEnabled', defaultEnabled: false,
    titleKey: 'module.dshMcp.title', descriptionKey: 'module.dshMcp.description',
  }),
  Object.freeze({
    id: 'wecomBot', runtime: 'both', configKey: 'wecomBotEnabled', defaultEnabled: false,
    titleKey: 'module.wecomBot.title', descriptionKey: 'module.wecomBot.description',
  }),
  Object.freeze({
    id: 'tvRemote', runtime: 'both', configKey: 'tvRemoteEnabled', defaultEnabled: false,
    titleKey: 'module.tvRemote.title', descriptionKey: 'module.tvRemote.description',
  }),
])

/** Retired preference keys kept accepted in Host Config so existing profiles and rollbacks preserve saved values. */
export const RETIRED_CONFIG_KEYS = Object.freeze([
  'rightbarEdgeEnabled',
  'sessionCreateEnabled', 'sessionInheritPermission', 'sessionNotifyEnabled',
  'sessionTreeEnabled', 'sessionTreeExpandEnabled', 'sessionTreeCountEnabled', 'sessionTreeStatusEnabled',
  'workRecoveryAutoEnabled', 'workRecoveryCheckpointsEnabled', 'workRecoverySessionsEnabled',
  'workRecoveryChildrenEnabled', 'workRecoverySubagentsEnabled', 'workRecoveryLinksEnabled', 'workRecoveryFocusEnabled',
])

export const SWITCHES = MODULES

export function isModuleEnabled(snapshot, definition) {
  const value = snapshot?.value?.[definition.configKey]
  if (typeof value === 'boolean') return value
  // An explicitly saved new value takes priority over the previous setting.
  return !!definition.legacyConfigKey && snapshot?.value?.[definition.legacyConfigKey] === true
}
