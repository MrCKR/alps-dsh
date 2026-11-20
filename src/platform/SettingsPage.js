import React from 'react'
import { isModuleEnabled, MODULES, SETTINGS_ENTRY, SETTINGS_SECTION, SETTINGS_NS } from '../shared/modules.js'
import { setModuleEnabled } from './preferences.js'
import CSS from './settings.css'

const h = React.createElement

export function SettingsPage({ usePreferences, saveSwitch, t }) {
  const snapshot = usePreferences(value => value)
  const [busyKey, setBusyKey] = React.useState(null)
  const [error, setError] = React.useState('')
  const pending = React.useRef(false)
  const ready = snapshot.status === 'ready'

  const save = async (key, enabled) => {
    if (pending.current || !ready || !snapshot.writable) return
    pending.current = true
    setBusyKey(key)
    setError('')
    try {
      const accepted = await saveSwitch(key, enabled)
      if (!accepted) setError(t('settings.rejected'))
    } catch (failure) {
      setError(t('settings.failed', { message: failure instanceof Error ? failure.message : String(failure) }))
    } finally {
      pending.current = false
      setBusyKey(null)
    }
  }

  return h('section', { className: 'mydsh-settings' },
    h('style', null, CSS),
    h('h1', null, t('settings.title')),
    h('p', { className: 'mydsh-description' }, t('settings.description')),
    !ready ? h('p', { role: 'status', className: 'mydsh-notice' },
      t(snapshot.status === 'loading' ? 'settings.loading' : 'settings.unavailable')) : null,
    ready && !snapshot.writable ? h('p', { className: 'mydsh-notice' }, t('settings.readOnly')) : null,
    h('h2', null, t('settings.modules')),
    ...MODULES.map(module => {
      const checked = isModuleEnabled(snapshot, module)
      const title = t(module.titleKey)
      const descriptionId = 'mydsh-description-' + module.id
      return h('div', { key: module.id, className: 'mydsh-module' },
        h('div', { className: 'mydsh-module-copy' },
          h('div', { className: 'mydsh-module-title' }, title),
          h('p', { id: descriptionId }, t(module.descriptionKey))),
        h('button', {
          type: 'button', role: 'switch', className: 'mydsh-switch',
          'aria-label': title, 'aria-describedby': descriptionId,
          'aria-checked': checked, 'aria-busy': busyKey === module.configKey,
          disabled: !ready || !snapshot.writable || busyKey !== null,
          onClick: () => save(module.configKey, !checked),
        }, h('span', { className: 'mydsh-switch-thumb' })),
      )
    }),
    busyKey ? h('p', { className: 'mydsh-notice', role: 'status' }, t('settings.saving')) : null,
    error ? h('p', { className: 'mydsh-error', role: 'alert' }, error) : null,
  )
}

export function registerSettings(ctx, form) {
  const t = ctx.locale.bind(SETTINGS_NS)
  ctx.effect(() => ctx.configForms.whileServed([SETTINGS_ENTRY], () =>
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: SETTINGS_SECTION, order: 80,
      label: () => t('settings.title'), locale: SETTINGS_NS,
      inject: () => ({
        hooks: { preferences: form },
        saveSwitch: (key, enabled) => setModuleEnabled(form, key, enabled),
      }),
    }, SettingsPage)),
  ), 'my-dsh: settings section')
}
