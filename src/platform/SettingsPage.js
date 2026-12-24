import React from 'react'
import { isModuleEnabled, MODULES, SETTINGS_ENTRY, SETTINGS_SECTION, SETTINGS_NS } from '../shared/modules.js'
import { GeminiSettings } from '../modules/gemini-web/client/index.js'
import { DshMcpSettings } from '../modules/dsh-mcp/client/index.js'
import { WecomBotSettings } from '../modules/wecom-bot/client/index.js'
import { TvRemoteSettings } from '../modules/tv-remote/client/index.js'
import { setModuleEnabled } from './preferences.js'
import CSS from './settings.css'

const h = React.createElement

export function SettingsPage({ usePreferences, saveSwitch, t }) {
  const snapshot = usePreferences(value => value)
  const [busyKey, setBusyKey] = React.useState(null)
  const [noticeKey, setNoticeKey] = React.useState(null)
  const [error, setError] = React.useState('')
  const pending = React.useRef(false)
  const ready = snapshot.status === 'ready'

  const save = async (key, enabled) => {
    if (pending.current || !ready || !snapshot.writable) return
    pending.current = true
    setBusyKey(key)
    setNoticeKey(key)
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
    ...MODULES.flatMap(module => {
      const checked = isModuleEnabled(snapshot, module)
      const title = t(module.titleKey)
      const descriptionId = 'mydsh-description-' + module.id
      const row = h('div', { key: module.id, className: 'mydsh-module' },
        h('div', { className: 'mydsh-module-copy' },
          h('div', { className: 'mydsh-module-title' }, title),
          h('p', { id: descriptionId }, t(module.descriptionKey)),
          busyKey === module.configKey ? h('p', { role: 'status' }, t('settings.saving')) : null,
          error && noticeKey === module.configKey ? h('p', { className: 'mydsh-error', role: 'alert' }, error) : null),
        h('button', {
          type: 'button', role: 'switch', className: 'mydsh-switch',
          'aria-label': title, 'aria-describedby': descriptionId,
          'aria-checked': checked, 'aria-busy': busyKey === module.configKey,
          disabled: !ready || !snapshot.writable || busyKey !== null,
          onClick: () => save(module.configKey, !checked),
        }, h('span', { className: 'mydsh-switch-thumb' })),
      )
      if (module.id === 'geminiWeb' && checked) {
        return [row, h(GeminiSettings, { key: 'geminiWebSettings', t, disabled: !ready || !snapshot.writable || busyKey === module.configKey })]
      }
      if (module.id === 'dshMcp' && checked) {
        return [row, h(DshMcpSettings, { key: 'dshMcpSettings', t, disabled: !ready || !snapshot.writable || busyKey === module.configKey })]
      }
      if (module.id === 'wecomBot' && checked) {
        return [row, h(WecomBotSettings, { key: 'wecomBotSettings', t, disabled: !ready || !snapshot.writable || busyKey === module.configKey })]
      }
      if (module.id === 'tvRemote' && checked) {
        return [row, h(TvRemoteSettings, { key: 'tvRemoteSettings', t, disabled: !ready || !snapshot.writable || busyKey === module.configKey })]
      }
      return [row]
    }),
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
