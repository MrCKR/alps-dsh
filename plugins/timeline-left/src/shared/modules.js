/** Stable public ids: changing them would move saved preferences. */
export const SETTINGS_ENTRY = 'timeline-left'
export const SETTINGS_SECTION = 'my-dsh'
export const SETTINGS_NS = 'myDsh'

/** Add a module here and its implementation to the client registry. */
export const MODULES = Object.freeze([
  Object.freeze({
    id: 'timeline',
    runtime: 'client',
    configKey: 'timelineEnabled',
    titleKey: 'module.timeline.title',
    descriptionKey: 'module.timeline.description',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'sessionMessages', runtime: 'host', configKey: 'sessionMessagesEnabled',
    titleKey: 'module.sessionMessages.title', descriptionKey: 'module.sessionMessages.description',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'rewind', runtime: 'both', configKey: 'rewindEnabled',
    titleKey: 'module.rewind.title', descriptionKey: 'module.rewind.description', defaultEnabled: true,
  }),
])

export function isModuleEnabled(snapshot, definition) {
  const value = snapshot?.value?.[definition.configKey]
  // Do not start a module until an accepted Host configuration is available.
  return typeof value === 'boolean' && value
}
