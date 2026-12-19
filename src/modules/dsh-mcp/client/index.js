import React from 'react'
import { DEFAULT_INSTANCE_NAME, MANAGEMENT_ROUTE, TOOL_GROUPS } from '../contract.js'
import { SETTINGS_NS } from '../../../shared/modules.js'
import CSS from './settings.css'

export { zh, en } from './locales.js'
export const inject = ['slots', 'locale']

const h = React.createElement

async function callManagement(body) {
  const response = await fetch(MANAGEMENT_ROUTE.slice(1), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}

function copyText(text, onCopied) {
  if (!text) return
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(onCopied).catch(() => {})
  }
}

// Shared reactive cache of permanent MCP-marked sessions so conversation.composer
// immediately locks any MCP session without waiting for the Settings page to mount.
const registryListeners = new Set()
let registryState = {
  instanceName: DEFAULT_INSTANCE_NAME,
  activeSessionId: null,
  byId: new Map(),
  signature: '',
}

function applyRegistrySnapshot(data) {
  const sessions = data?.mcpSessions?.sessions ?? []
  const activeSessionId = data?.mcpSessions?.activeSessionId ?? null
  const instanceName = data?.settings?.instanceName ?? DEFAULT_INSTANCE_NAME
  const byId = new Map()
  for (const rec of sessions) {
    if (rec?.sessionId) byId.set(rec.sessionId, { ...rec, active: rec.sessionId === activeSessionId })
  }
  const signature = JSON.stringify([instanceName, activeSessionId, [...byId.keys()].sort()])
  if (signature === registryState.signature) return
  registryState = { instanceName, activeSessionId, byId, signature }
  for (const listener of registryListeners) listener(registryState)
}

async function refreshRegistry() {
  try {
    const data = await callManagement({ action: 'status' })
    applyRegistrySnapshot(data)
    return data
  } catch {
    return null
  }
}

function McpComposerLock({ matched, t }) {
  const [busy, setBusy] = React.useState(false)
  const release = async () => {
    setBusy(true)
    try {
      const data = await callManagement({ action: 'deactivate' })
      applyRegistrySnapshot(data)
    } finally {
      setBusy(false)
    }
  }
  const name = matched.instanceName || registryState.instanceName
  return h('div', { className: 'dmcp-lock-bar', role: 'status', 'aria-live': 'polite' },
    h('style', null, CSS),
    h('div', { className: 'dmcp-lock-copy' },
      h('div', { className: 'dmcp-lock-title' },
        h('span', { className: `dmcp-lock-dot${matched.active ? ' active' : ''}`, 'aria-hidden': 'true' }),
        h('span', null, t(matched.active ? 'dshMcp.lockActive' : 'dshMcp.lockReadOnly', { name })),
      ),
      matched.cwd && h('div', { className: 'dmcp-muted' }, `cwd: ${matched.cwd}`),
    ),
    matched.active && h('button', {
      type: 'button', className: 'dmcp-btn dmcp-danger', disabled: busy, onClick: release,
    }, t('dshMcp.deactivate')),
  )
}

export function apply(ctx) {
  if (!ctx?.slots?.inject || !ctx?.slots?.register) return
  ctx.effect(() => {
    let disposed = false
    let disposeSlot = null
    let disposeInject = null

    const registerLock = () => {
      disposeSlot?.()
      disposeSlot = null
      if (disposed) return
      const snapshot = registryState
      const select = owner => {
        const sid = owner?.sessionId
        if (!sid) return null
        const hit = snapshot.byId.get(sid)
        if (hit) return hit
        // Optimistic match on freshly created MCP sessions before the 5s sync arrives.
        const title = owner?.session?.title
        if (typeof title === 'string' && title.startsWith('[MCP · ')) {
          void refreshRegistry()
          return {
            sessionId: sid,
            cwd: owner?.session?.cwd || '',
            instanceName: snapshot.instanceName,
            active: sid === snapshot.activeSessionId,
          }
        }
        return null
      }
      disposeSlot = ctx.slots.register({
        name: 'conversation.composer',
        id: 'alps-dsh.dsh-mcp-lock',
        priority: 10,
        locale: SETTINGS_NS,
        select,
      }, McpComposerLock)
    }

    const onChange = () => registerLock()
    registryListeners.add(onChange)
    disposeInject = ctx.slots.inject('conversation.composer', () => {
      registerLock()
      return () => {
        disposeSlot?.()
        disposeSlot = null
      }
    })

    void refreshRegistry()
    const timer = setInterval(() => {
      if (!disposed) void refreshRegistry()
    }, 5000)

    return () => {
      disposed = true
      clearInterval(timer)
      registryListeners.delete(onChange)
      disposeSlot?.()
      disposeInject?.()
    }
  }, 'dsh-mcp: permanent read-only composer lock')
}

export function DshMcpSettings({ t, disabled }) {
  const [state, setState] = React.useState(null)
  const [draft, setDraft] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [pairingCode, setPairingCode] = React.useState('')
  const [copiedKey, setCopiedKey] = React.useState('')
  const [toolFilter, setToolFilter] = React.useState('')

  const syncDraft = data => {
    setState(data)
    applyRegistrySnapshot(data)
    setDraft({
      instanceName: data.settings.instanceName || DEFAULT_INSTANCE_NAME,
      endpointPath: data.settings.endpointPath || '',
      customInstructions: data.settings.customInstructions || '',
      port: String(data.settings.port),
      publicUrl: data.settings.publicUrl,
      groups: { ...data.settings.groups },
      passthroughAllow: [...(data.settings.passthroughAllow || [])],
      tunnelEnabled: Boolean(data.settings.tunnelEnabled),
      tunnelName: data.settings.tunnelName || '',
      tunnelBin: data.settings.tunnelBin || 'cloudflared',
    })
  }

  const run = async (payload, { keepDraft = false, successNotice = '' } = {}) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const data = await callManagement(payload)
      if (data.pairingCode) setPairingCode(data.pairingCode)
      if (payload.action === 'revokeAll') setPairingCode('')
      applyRegistrySnapshot(data)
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

  const flashCopy = (key, text) => copyText(text, () => {
    setCopiedKey(key)
    setTimeout(() => setCopiedKey(cur => (cur === key ? '' : cur)), 1800)
  })

  if (!state || !draft) {
    return h('div', { className: 'dmcp-panel' },
      h('style', null, CSS),
      error
        ? h('div', { className: 'dmcp-error', role: 'alert' }, error)
        : h('div', { className: 'dmcp-muted' }, t('settings.loading')),
    )
  }

  const save = () => run({
    action: 'save',
    settings: {
      instanceName: draft.instanceName,
      endpointPath: draft.endpointPath,
      customInstructions: draft.customInstructions,
      port: Number(draft.port),
      publicUrl: draft.publicUrl,
      groups: draft.groups,
      passthroughAllow: draft.passthroughAllow,
      tunnelEnabled: draft.tunnelEnabled,
      tunnelName: draft.tunnelName,
      tunnelBin: draft.tunnelBin,
    },
  }, { successNotice: t('dshMcp.saved') })

  const toggleGroup = key => setDraft(prev => ({
    ...prev,
    groups: { ...prev.groups, [key]: !prev.groups[key] },
  }))

  const toggleNativeTool = name => setDraft(prev => {
    const has = prev.passthroughAllow.includes(name)
    return {
      ...prev,
      passthroughAllow: has
        ? prev.passthroughAllow.filter(n => n !== name)
        : [...prev.passthroughAllow, name],
    }
  })

  const filteredTools = (state.nativeTools || []).filter(tool => {
    const q = toolFilter.trim().toLowerCase()
    if (!q) return true
    return tool.name.toLowerCase().includes(q) || (tool.description || '').toLowerCase().includes(q)
  })

  const locked = Boolean(disabled || busy)
  const activeSession = state.mcpSessions?.activeSession
  const mcpSessionCount = state.mcpSessions?.sessions?.length ?? 0

  return h('div', { className: 'dmcp-panel' },
    h('style', null, CSS),
    h('div', { className: 'dmcp-row' },
      h('span', { className: `dmcp-badge ${state.running ? 'dmcp-ok' : 'dmcp-err'}` },
        state.running ? t('dshMcp.statusRunning') : t('dshMcp.statusStopped')),
      state.settings.tunnelEnabled && h('span', { className: 'dmcp-badge' },
        t('dshMcp.tunnelStatus', { status: state.tunnel?.status || 'stopped' })),
      h('button', {
        type: 'button', className: 'dmcp-btn', disabled: locked,
        onClick: () => run({ action: 'status' }, { keepDraft: true }),
      }, t('dshMcp.refresh')),
    ),
    (error || state.error || state.tunnel?.error) && h('div', { className: 'dmcp-error', role: 'alert' },
      error || state.error || state.tunnel?.error),
    notice && h('div', { className: 'dmcp-notice', role: 'status' }, notice),

    h('div', { className: 'dmcp-field' },
      t('dshMcp.mcpUrl'),
      state.mcpUrl
        ? h('div', { className: 'dmcp-codebox' },
          h('span', { className: 'dmcp-grow' }, state.mcpUrl),
          h('button', {
            type: 'button', className: 'dmcp-btn',
            onClick: () => flashCopy('mcpUrl', state.mcpUrl),
          }, copiedKey === 'mcpUrl' ? t('dshMcp.copied') : t('dshMcp.copy')),
        )
        : h('div', { className: 'dmcp-muted' }, t('dshMcp.endpointRequired')),
      state.localUrl && h('span', { className: 'dmcp-muted' }, `${t('dshMcp.localUrl')}: ${state.localUrl}`),
    ),

    h('div', { className: 'dmcp-section' },
      h('div', { className: 'dmcp-title' }, t('dshMcp.activeTitle')),
      activeSession
        ? h('div', { className: 'dmcp-row' },
          h('span', { className: 'dmcp-grow dmcp-notice' },
            t('dshMcp.activeNow', { title: activeSession.title || activeSession.sessionId, cwd: activeSession.cwd })),
          h('button', {
            type: 'button', className: 'dmcp-btn dmcp-danger', disabled: locked,
            onClick: () => run({ action: 'deactivate' }, { keepDraft: true }),
          }, t('dshMcp.deactivate')),
        )
        : h('div', { className: 'dmcp-muted' }, t('dshMcp.activeNone')),
      mcpSessionCount > 0 && h('div', { className: 'dmcp-muted' }, t('dshMcp.historyCount', { count: mcpSessionCount })),
    ),

    h('div', { className: 'dmcp-section' },
      h('div', { className: 'dmcp-title' }, t('dshMcp.identityTitle')),
      h('div', { className: 'dmcp-grid' },
        h('label', { className: 'dmcp-field' },
          t('dshMcp.instanceName'),
          h('input', {
            type: 'text', disabled: locked, maxLength: 64, placeholder: '公司电脑',
            value: draft.instanceName, onChange: e => setDraft(p => ({ ...p, instanceName: e.target.value })),
          }),
        ),
        h('label', { className: 'dmcp-field' },
          t('dshMcp.endpointPath'),
          h('input', {
            type: 'text', required: true, disabled: locked, maxLength: 96, placeholder: 'office',
            value: draft.endpointPath, onChange: e => setDraft(p => ({ ...p, endpointPath: e.target.value })),
          }),
        ),
      ),
      h('label', { className: 'dmcp-field' },
        t('dshMcp.customInstructions'),
        h('textarea', {
          disabled: locked, maxLength: 1000,
          placeholder: t('dshMcp.customInstructionsPlaceholder'),
          value: draft.customInstructions,
          onChange: e => setDraft(p => ({ ...p, customInstructions: e.target.value })),
        }),
      ),
    ),

    h('div', { className: 'dmcp-section' },
      h('div', { className: 'dmcp-title' }, t('dshMcp.authTitle')),
      h('div', { className: 'dmcp-muted' }, t('dshMcp.authMeta', {
        tokens: state.auth?.tokenCount ?? 0,
        clients: state.auth?.clientCount ?? 0,
      })),
      h('div', { className: 'dmcp-row' },
        h('button', {
          type: 'button', className: 'dmcp-btn dmcp-primary', disabled: locked,
          onClick: () => run({ action: 'pair' }, { keepDraft: true }),
        }, t('dshMcp.pairButton')),
        h('button', {
          type: 'button', className: 'dmcp-btn dmcp-danger', disabled: locked,
          onClick: () => run({ action: 'revokeAll' }, { keepDraft: true }),
        }, t('dshMcp.revokeButton')),
      ),
      pairingCode && h('div', { className: 'dmcp-codebox' },
        h('span', { className: 'dmcp-grow dmcp-pairing' }, pairingCode),
        h('button', {
          type: 'button', className: 'dmcp-btn',
          onClick: () => flashCopy('pair', pairingCode),
        }, copiedKey === 'pair' ? t('dshMcp.copied') : t('dshMcp.copy')),
      ),
      h('div', { className: 'dmcp-muted' }, t('dshMcp.pairingHint')),
    ),

    h('div', { className: 'dmcp-section' },
      h('div', { className: 'dmcp-title' }, t('dshMcp.connTitle')),
      h('div', { className: 'dmcp-grid' },
        h('label', { className: 'dmcp-field' },
          t('dshMcp.publicUrl'),
          h('input', {
            type: 'url', disabled: locked, placeholder: 'https://dsh-mcp.alpsckr.top',
            value: draft.publicUrl, onChange: e => setDraft(p => ({ ...p, publicUrl: e.target.value })),
          }),
        ),
        h('label', { className: 'dmcp-field' },
          t('dshMcp.port'),
          h('input', {
            type: 'number', min: 1024, max: 65535, disabled: locked,
            value: draft.port, onChange: e => setDraft(p => ({ ...p, port: e.target.value })),
          }),
        ),
      ),
      h('label', { className: 'dmcp-check' },
        h('input', {
          type: 'checkbox', disabled: locked, checked: draft.tunnelEnabled,
          onChange: e => setDraft(p => ({ ...p, tunnelEnabled: e.target.checked })),
        }),
        t('dshMcp.tunnelEnabled'),
      ),
      draft.tunnelEnabled && h('div', { className: 'dmcp-grid' },
        h('label', { className: 'dmcp-field' },
          t('dshMcp.tunnelName'),
          h('input', {
            type: 'text', disabled: locked, placeholder: 'dsh-mcp',
            value: draft.tunnelName, onChange: e => setDraft(p => ({ ...p, tunnelName: e.target.value })),
          }),
        ),
        h('label', { className: 'dmcp-field' },
          t('dshMcp.tunnelBin'),
          h('input', {
            type: 'text', disabled: locked, placeholder: 'cloudflared',
            value: draft.tunnelBin, onChange: e => setDraft(p => ({ ...p, tunnelBin: e.target.value })),
          }),
        ),
      ),
    ),

    h('div', { className: 'dmcp-section' },
      h('div', { className: 'dmcp-title' }, t('dshMcp.toolsTitle')),
      ...TOOL_GROUPS.map(group => h('label', { key: group, className: 'dmcp-check' },
        h('input', {
          type: 'checkbox', disabled: locked, checked: Boolean(draft.groups[group]),
          onChange: () => toggleGroup(group),
        }),
        t(`dshMcp.group.${group}`),
      )),

      h('details', null,
        h('summary', { className: 'dmcp-title', style: { cursor: 'pointer' } },
          t('dshMcp.passthroughTitle', {
            count: draft.passthroughAllow.length,
            total: (state.nativeTools || []).length,
          })),
        h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('input', {
            type: 'text', disabled: locked, placeholder: t('dshMcp.filterTools'),
            value: toolFilter, onChange: e => setToolFilter(e.target.value),
            style: { padding: '5px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)' },
          }),
          filteredTools.length === 0
            ? h('div', { className: 'dmcp-muted' }, t('dshMcp.noNativeTools'))
            : h('div', { className: 'dmcp-tool-list' },
              ...filteredTools.map(tool => h('label', { key: tool.name, className: 'dmcp-check' },
                h('input', {
                  type: 'checkbox', disabled: locked,
                  checked: draft.passthroughAllow.includes(tool.name),
                  onChange: () => toggleNativeTool(tool.name),
                }),
                h('span', null,
                  h('strong', null, tool.name),
                  tool.description ? ` — ${tool.description.slice(0, 120)}` : ''),
              )),
            ),
        ),
      ),
      h('div', { className: 'dmcp-row' },
        h('button', {
          type: 'button', className: 'dmcp-btn dmcp-primary', disabled: locked, onClick: save,
        }, busy ? t('dshMcp.saving') : t('dshMcp.save')),
      ),
    ),

    h('div', { className: 'dmcp-section' },
      h('details', null,
        h('summary', { className: 'dmcp-title', style: { cursor: 'pointer' } },
          t('dshMcp.auditTitle', { count: (state.audit || []).length })),
        h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
          (state.audit || []).length > 0 && h('div', { className: 'dmcp-row' },
            h('button', {
              type: 'button', className: 'dmcp-btn', disabled: locked,
              onClick: () => run({ action: 'clearAudit' }, { keepDraft: true }),
            }, t('dshMcp.clearAudit')),
          ),
          (state.audit || []).length === 0
            ? h('div', { className: 'dmcp-muted' }, t('dshMcp.noAudit'))
            : (state.audit || []).map(item => h('div', { key: item.id, className: 'dmcp-audit-item' },
              h('div', { className: 'dmcp-row' },
                h('strong', null, item.tool),
                h('span', { className: item.ok ? 'dmcp-notice' : 'dmcp-error', style: { padding: '0 6px' } },
                  item.ok ? 'OK' : 'ERR'),
                h('span', { className: 'dmcp-muted' }, `${item.durationMs}ms · ${new Date(item.at).toLocaleTimeString()}`),
              ),
              item.summary && h('div', { className: 'dmcp-muted' }, item.summary),
              item.error && h('div', { className: 'dmcp-muted' }, item.error),
            )),
        ),
      ),
    ),
  )
}
