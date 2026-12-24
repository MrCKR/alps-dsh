import React from 'react'
import { DEFAULT_WS_URL, MANAGEMENT_ROUTE } from '../contract.js'
import CSS from './settings.css'

export { zh, en } from './locales.js'
export const inject = []

const h = React.createElement

async function callManagement(body) {
  const maxAttempts = body?.action === 'status' ? 4 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(MANAGEMENT_ROUTE.slice(1), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status === 404 && attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 250 * attempt))
      continue
    }
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
    return data
  }
  throw new Error('HTTP 404')
}

function statusBadgeInfo(connection, t) {
  const st = connection?.state || 'unconfigured'
  if (st === 'authenticated') return { cls: 'wbot-ok', label: t('wecomBot.statusAuthenticated') }
  if (st === 'connecting' || st === 'authenticating') return { cls: 'wbot-warn', label: t('wecomBot.statusConnecting') }
  if (st === 'reconnecting') return { cls: 'wbot-warn', label: t('wecomBot.statusReconnecting') }
  if (st === 'unconfigured') return { cls: '', label: t('wecomBot.statusUnconfigured') }
  if (st === 'kicked') return { cls: 'wbot-err', label: t('wecomBot.statusKicked') }
  if (st === 'auth_failed') return { cls: 'wbot-err', label: t('wecomBot.statusAuthFailed') }
  return { cls: st === 'error' ? 'wbot-err' : '', label: t('wecomBot.statusStopped') }
}

function formatTime(ts) {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

export function apply() {
  // Settings UI is mounted inline inside SettingsPage when wecomBotEnabled is true.
}

export function WecomBotSettings({ t, disabled }) {
  const [state, setState] = React.useState(null)
  const [draft, setDraft] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const syncDraft = data => {
    setState(data)
    const s = data.settings || {}
    setDraft({
      botId: s.botId || '',
      secret: '',
      clearSecret: false,
      wsUrl: s.wsUrl || DEFAULT_WS_URL,
      defaultCwd: s.defaultCwd || '',
      permission: s.permission || 'default',
      guestPermission: s.guestPermission || 'read-only',
      deliveryMode: s.deliveryMode || 'steer',
      accessMode: s.accessMode || 'owner',
      ownerUserId: s.ownerUserId || '',
      allowedUsersText: Array.isArray(s.allowedUsers) ? s.allowedUsers.join(', ') : '',
      welcomeText: s.welcomeText ?? '',
      showToolProgress: s.showToolProgress !== false,
    })
  }

  const run = async (payload, { keepDraft = false, successNotice = '' } = {}) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const data = await callManagement(payload)
      if (keepDraft) setState(data)
      else syncDraft(data)
      if (successNotice) setNotice(successNotice)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  React.useEffect(() => {
    void run({ action: 'status' })
  }, [])

  const isTransient = Boolean(
    state?.connection && ['connecting', 'authenticating', 'reconnecting'].includes(state.connection.state)
      || (state?.activeTurns ?? 0) > 0,
  )

  React.useEffect(() => {
    if (!isTransient) return undefined
    const timer = setInterval(() => {
      void callManagement({ action: 'status' }).then(data => {
        setState(data)
        setDraft(prev => (prev && !prev.ownerUserId && data.settings?.ownerUserId
          ? { ...prev, ownerUserId: data.settings.ownerUserId }
          : prev))
      }).catch(() => {})
    }, 2000)
    return () => clearInterval(timer)
  }, [isTransient])

  if (!state || !draft) {
    return h('div', { className: 'wbot-panel' },
      h('style', null, CSS),
      error
        ? h('div', { className: 'wbot-row' },
          h('div', { className: 'wbot-error wbot-grow', role: 'alert' }, error),
          h('button', {
            type: 'button', className: 'wbot-btn', disabled: Boolean(disabled || busy),
            onClick: () => run({ action: 'status' }),
          }, t('wecomBot.refresh')),
        )
        : h('div', { className: 'wbot-muted' }, t('settings.loading')),
    )
  }

  const locked = Boolean(disabled || busy)
  const badge = statusBadgeInfo(state.connection, t)
  const savedSettings = state.settings || {}
  const bindings = state.bindings || []
  const activity = state.activity || []
  const workspaces = state.workspaces || []
  const fallbackCwd = state.fallbackCwd || ''
  const hostOutdated = !state.fallbackCwd || !('guestPermission' in savedSettings)
  const cwdOptions = [...new Set([fallbackCwd, ...workspaces].filter(Boolean))]

  const save = () => run({
    action: 'save',
    secret: draft.secret,
    clearSecret: draft.clearSecret,
    settings: {
      botId: draft.botId,
      wsUrl: draft.wsUrl,
      defaultCwd: draft.defaultCwd,
      permission: draft.permission,
      guestPermission: draft.guestPermission,
      deliveryMode: draft.deliveryMode,
      accessMode: draft.accessMode,
      ownerUserId: draft.ownerUserId,
      allowedUsers: draft.allowedUsersText,
      welcomeText: draft.welcomeText,
      showToolProgress: draft.showToolProgress,
    },
  }, { successNotice: t('wecomBot.saved') })

  return h('div', { className: 'wbot-panel' },
    h('style', null, CSS),

    h('div', { className: 'wbot-row' },
      h('span', { className: `wbot-badge ${badge.cls}` },
        h('span', { className: 'wbot-dot', 'aria-hidden': 'true' }),
        badge.label,
      ),
      state.activeTurns > 0 && h('span', { className: 'wbot-muted' },
        t('wecomBot.activeTurns', { count: state.activeTurns })),
      h('span', { className: 'wbot-grow' }),
      h('button', {
        type: 'button', className: 'wbot-btn', disabled: locked,
        onClick: () => run({ action: 'status' }, { keepDraft: true }),
      }, t('wecomBot.refresh')),
      savedSettings.botId && savedSettings.hasSecret && h('button', {
        type: 'button', className: 'wbot-btn', disabled: locked,
        onClick: () => run({ action: 'reconnect' }, { keepDraft: true }),
      }, t('wecomBot.reconnect')),
      state.connection?.connected && h('button', {
        type: 'button', className: 'wbot-btn wbot-danger', disabled: locked,
        onClick: () => run({ action: 'disconnect' }, { keepDraft: true }),
      }, t('wecomBot.disconnect')),
    ),

    hostOutdated && h('div', { className: 'wbot-error', role: 'alert' }, t('wecomBot.hostOutdated')),
    (error || state.connection?.lastError) && h('div', { className: 'wbot-error', role: 'alert' },
      error || state.connection.lastError),
    notice && h('div', { className: 'wbot-notice', role: 'status' }, notice),

    h('div', { className: 'wbot-guide' },
      h('strong', null, t('wecomBot.guideTitle')),
      '：',
      t('wecomBot.guideBody'),
    ),

    h('div', { className: 'wbot-section' },
      h('div', { className: 'wbot-title' }, t('wecomBot.credentialsTitle')),
      h('div', { className: 'wbot-grid' },
        h('label', { className: 'wbot-field' },
          t('wecomBot.botId'),
          h('input', {
            type: 'text', disabled: locked, autoComplete: 'off',
            placeholder: t('wecomBot.botIdPlaceholder'),
            value: draft.botId,
            onChange: e => setDraft(prev => ({ ...prev, botId: e.target.value })),
          }),
        ),
        h('label', { className: 'wbot-field' },
          t('wecomBot.secret'),
          h('input', {
            type: 'password', disabled: locked, autoComplete: 'new-password',
            placeholder: savedSettings.hasSecret && !draft.clearSecret
              ? t('wecomBot.secretSavedPlaceholder', { hint: savedSettings.secretHint || '••••••' })
              : t('wecomBot.secretPlaceholder'),
            value: draft.secret,
            onChange: e => setDraft(prev => ({ ...prev, secret: e.target.value, clearSecret: false })),
          }),
        ),
      ),
      savedSettings.hasSecret && h('label', { className: 'wbot-check' },
        h('input', {
          type: 'checkbox', disabled: locked,
          checked: Boolean(draft.clearSecret),
          onChange: e => setDraft(prev => ({ ...prev, clearSecret: e.target.checked, secret: '' })),
        }),
        t('wecomBot.clearSecret'),
      ),
      h('label', { className: 'wbot-field' },
        t('wecomBot.wsUrl'),
        h('input', {
          type: 'text', disabled: locked,
          placeholder: DEFAULT_WS_URL,
          value: draft.wsUrl,
          onChange: e => setDraft(prev => ({ ...prev, wsUrl: e.target.value })),
        }),
      ),
    ),

    h('div', { className: 'wbot-section' },
      h('div', { className: 'wbot-title' }, t('wecomBot.behaviorTitle')),
      h('div', { className: 'wbot-grid' },
        h('label', { className: 'wbot-field' },
          t('wecomBot.defaultCwd'),
          h('input', {
            type: 'text', disabled: locked, list: 'wbot-workspaces-list',
            placeholder: fallbackCwd || t('wecomBot.defaultCwdPlaceholder'),
            value: draft.defaultCwd,
            onChange: e => setDraft(prev => ({ ...prev, defaultCwd: e.target.value })),
          }),
          cwdOptions.length > 0 && h('datalist', { id: 'wbot-workspaces-list' },
            ...cwdOptions.map(ws => h('option', { key: ws, value: ws })),
          ),
        ),
        h('label', { className: 'wbot-field' },
          t('wecomBot.permission'),
          h('select', {
            disabled: locked, value: draft.permission,
            onChange: e => setDraft(prev => ({ ...prev, permission: e.target.value })),
          },
            h('option', { value: 'default' }, t('wecomBot.permDefault')),
            h('option', { value: 'read-only' }, t('wecomBot.permReadOnly')),
            h('option', { value: 'workspace-write' }, t('wecomBot.permWorkspaceWrite')),
            h('option', { value: 'danger-full-access' }, t('wecomBot.permFullAccess')),
          ),
        ),
        h('label', { className: 'wbot-field' },
          t('wecomBot.guestPermission'),
          h('select', {
            disabled: locked, value: draft.guestPermission,
            onChange: e => setDraft(prev => ({ ...prev, guestPermission: e.target.value })),
          },
            h('option', { value: 'read-only' }, t('wecomBot.permReadOnly')),
            h('option', { value: 'workspace-write' }, t('wecomBot.permWorkspaceWrite')),
            h('option', { value: 'default' }, t('wecomBot.permDefault')),
            h('option', { value: 'danger-full-access' }, t('wecomBot.permFullAccess')),
          ),
        ),
        h('label', { className: 'wbot-field' },
          t('wecomBot.deliveryMode'),
          h('select', {
            disabled: locked, value: draft.deliveryMode,
            onChange: e => setDraft(prev => ({ ...prev, deliveryMode: e.target.value })),
          },
            h('option', { value: 'steer' }, t('wecomBot.deliverySteer')),
            h('option', { value: 'queue' }, t('wecomBot.deliveryQueue')),
          ),
        ),
        h('label', { className: 'wbot-field' },
          t('wecomBot.accessMode'),
          h('select', {
            disabled: locked, value: draft.accessMode,
            onChange: e => setDraft(prev => ({ ...prev, accessMode: e.target.value })),
          },
            h('option', { value: 'owner' }, t('wecomBot.accessOwner')),
            h('option', { value: 'allowlist' }, t('wecomBot.accessAllowlist')),
            h('option', { value: 'all' }, t('wecomBot.accessAll')),
          ),
        ),
      ),

      h('div', { className: 'wbot-grid' },
        h('div', { className: 'wbot-field' },
          h('div', { className: 'wbot-row' },
            h('span', { className: 'wbot-grow' }, t('wecomBot.ownerUserId')),
            savedSettings.ownerUserId && h('button', {
              type: 'button', className: 'wbot-btn', disabled: locked,
              onClick: () => run({ action: 'resetOwner' }),
            }, t('wecomBot.resetOwner')),
          ),
          h('input', {
            type: 'text', disabled: locked,
            value: draft.ownerUserId,
            onChange: e => setDraft(prev => ({ ...prev, ownerUserId: e.target.value })),
          }),
        ),
        draft.accessMode !== 'all' && h('label', { className: 'wbot-field' },
          t('wecomBot.allowedUsers'),
          h('input', {
            type: 'text', disabled: locked,
            value: draft.allowedUsersText,
            onChange: e => setDraft(prev => ({ ...prev, allowedUsersText: e.target.value })),
          }),
        ),
      ),

      h('label', { className: 'wbot-field' },
        t('wecomBot.welcomeText'),
        h('input', {
          type: 'text', disabled: locked,
          value: draft.welcomeText,
          onChange: e => setDraft(prev => ({ ...prev, welcomeText: e.target.value })),
        }),
      ),

      h('label', { className: 'wbot-check' },
        h('input', {
          type: 'checkbox', disabled: locked,
          checked: Boolean(draft.showToolProgress),
          onChange: e => setDraft(prev => ({ ...prev, showToolProgress: e.target.checked })),
        }),
        t('wecomBot.showToolProgress'),
      ),

      h('div', { className: 'wbot-row' },
        h('button', {
          type: 'button', className: 'wbot-btn wbot-primary', disabled: locked,
          onClick: save,
        }, t('wecomBot.saveBtn')),
      ),
    ),

    h('div', { className: 'wbot-section' },
      h('div', { className: 'wbot-row' },
        h('span', { className: 'wbot-title wbot-grow' }, t('wecomBot.bindingsTitle', { count: bindings.length })),
        bindings.length > 0 && h('button', {
          type: 'button', className: 'wbot-btn wbot-danger', disabled: locked,
          onClick: () => run({ action: 'clearBindings' }, { keepDraft: true }),
        }, t('wecomBot.clearBindings')),
      ),
      bindings.length === 0
        ? h('div', { className: 'wbot-muted' }, t('wecomBot.bindingsEmpty'))
        : h('div', { className: 'wbot-list' },
          ...bindings.map(b => h('div', { key: b.chatKey, className: 'wbot-item' },
            h('div', { className: 'wbot-item-main' },
              h('div', { className: 'wbot-item-title' },
                `[${b.chatType === 'group' ? t('wecomBot.chatGroup') : t('wecomBot.chatSingle')}] ${b.title || b.sessionId.slice(0, 8)}`),
              h('div', { className: 'wbot-muted' },
                `${b.cwd || '-'} · ${t('wecomBot.msgCount', { count: b.messageCount || 0 })}`),
            ),
            h('button', {
              type: 'button', className: 'wbot-btn', disabled: locked,
              onClick: () => run({ action: 'unbindChat', chatKey: b.chatKey }, { keepDraft: true }),
            }, t('wecomBot.unbind')),
          )),
        ),
    ),

    h('div', { className: 'wbot-section' },
      h('div', { className: 'wbot-row' },
        h('span', { className: 'wbot-title wbot-grow' }, t('wecomBot.activityTitle')),
        activity.length > 0 && h('button', {
          type: 'button', className: 'wbot-btn', disabled: locked,
          onClick: () => run({ action: 'clearActivity' }, { keepDraft: true }),
        }, t('wecomBot.clearActivity')),
      ),
      activity.length === 0
        ? h('div', { className: 'wbot-muted' }, t('wecomBot.activityEmpty'))
        : h('div', { className: 'wbot-list' },
          ...activity.slice(0, 12).map((item, idx) => h('div', { key: `${item.time}-${idx}`, className: 'wbot-muted' },
            `[${formatTime(item.time)}] ${item.summary}`)),
        ),
    ),
  )
}
