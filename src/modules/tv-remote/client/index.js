/** Client entry for tvRemote: SSE stream, composer bridge, HUD overlay, and Settings UI. */
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SETTINGS_NS } from '../../../shared/modules.js'
import { MANAGEMENT_ROUTE, DEFAULT_BINDINGS, cloneDefaultBindings, parseAiCorrectionRoute } from '../contract.js'
import { createRemoteActionController } from './actions.js'
import { nextVoicePreview } from './voice-preview.js'
import { RemoteCalloutDiagram } from './remote-diagram.js'
import HUD_CSS from './hud.css'
import SETTINGS_CSS from './settings.css'

export { zh, en } from './locales.js'
export const inject = ['slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace', 'sidebarRight', 'remote', 'uiSession']

const h = React.createElement

async function callManagement(body, signal) {
  const url = globalThis.document?.baseURI
    ? new URL(MANAGEMENT_ROUTE.slice(1), globalThis.document.baseURI)
    : MANAGEMENT_ROUTE.slice(1)
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}

function subscribeEvents(onMessage, signal) {
  let active = true
  let retryTimer = null
  let sinceSeq = -1

  function waitWithAbort(ms) {
    return new Promise(resolve => {
      const done = () => {
        signal.removeEventListener('abort', done)
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = null
        }
        resolve()
      }
      retryTimer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  async function loop() {
    while (active && !signal.aborted) {
      const startedAt = Date.now()
      try {
        const data = await callManagement({ action: 'poll', sinceSeq, waitMs: 12000 }, signal)
        if (!active || signal.aborted) return
        if (Number.isInteger(data?.seq)) sinceSeq = data.seq
        const events = Array.isArray(data?.events) ? data.events : []
        for (const ev of events) {
          try { onMessage(ev) } catch {}
        }
        if (events.length === 0 && Date.now() - startedAt < 200) {
          await waitWithAbort(100)
        }
      } catch {
        if (!active || signal.aborted) return
        await waitWithAbort(1200)
      }
    }
  }

  void loop()
  return () => {
    active = false
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }
}

function ComposerBridge({ sessionId, useInput, inputActions, useSessions, useWorkspaces, controller }) {
  const marker = useRef(null)
  const inputSnapshot = typeof useInput === 'function' ? useInput(s => s) : null
  const sessionsSnapshot = typeof useSessions === 'function' ? useSessions(s => s) : null
  const workspacesSnapshot = typeof useWorkspaces === 'function' ? useWorkspaces(s => s) : null
  // 0.3.0-rc.3 may mount several composer occurrences. Only the main one owns input.
  useLayoutEffect(() => {
    if (!marker.current?.closest('[data-conversation-variant="main"]')) return
    return () => controller.clearBridge(sessionId)
  }, [controller, sessionId])
  useLayoutEffect(() => {
    if (!marker.current?.closest('[data-conversation-variant="main"]')) return
    controller.setBridge({
      sessionId,
      inputSnapshot,
      inputActions,
      sessionsSnapshot,
      workspacesSnapshot,
    })
  }, [controller, sessionId, inputSnapshot, inputActions, sessionsSnapshot, workspacesSnapshot])
  return h('span', { hidden: true, ref: marker })
}

function findClipPorts(target) {
  if (!target || target.closest?.('[data-composer-seat]')) return []
  const ports = []
  let cur = target.parentElement
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.matches?.('[data-sidebar-list-area], [data-sidebar-scrollport], [data-question-scroll], [data-conversation-scroll]')) {
      ports.push(cur)
    } else if (cur.matches?.('[role="listbox"], [role="menu"], [role="dialog"], [data-composer-overlay]')) {
      const ov = window.getComputedStyle?.(cur)?.overflowY
      if (['auto', 'scroll', 'hidden', 'clip'].includes(ov)) ports.push(cur)
    }
    cur = cur.parentElement
  }
  return ports
}

// Paint inside our overlay; do not decorate host nodes or steal keyboard focus.
function FocusMarker({ focus }) {
  const ref = useRef(null)
  const lastElRef = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    const target = focus.el
    const ports = findClipPorts(target)
    const lastPortTops = ports.map(p => Number(p.scrollTop) || 0)
    const moved = Boolean(lastElRef.current && lastElRef.current !== target)
    let glideUntil = moved ? ((globalThis.performance?.now?.() ?? Date.now()) + 95) : 0
    lastElRef.current = target
    let frame
    function paint(allowGlide = false) {
      frame = null
      if (!target.isConnected) { node.hidden = true; return }
      if (allowGlide) node.dataset.glide = '1'
      else delete node.dataset.glide
      const box = target.getBoundingClientRect()
      let clipTop = 0
      let clipBottom = window.innerHeight
      let clipLeft = 0
      let clipRight = window.innerWidth
      for (const port of ports) {
        const bounds = port.getBoundingClientRect()
        clipTop = Math.max(clipTop, bounds.top)
        clipBottom = Math.min(clipBottom, bounds.bottom)
        clipLeft = Math.max(clipLeft, bounds.left)
        clipRight = Math.min(clipRight, bounds.right)
      }
      const top = Math.max(clipTop, box.top - 2)
      const bottom = Math.min(clipBottom, box.bottom + 2)
      const left = Math.max(clipLeft, box.left - 3)
      const right = Math.min(clipRight, box.right + 3)
      const radius = window.getComputedStyle?.(target)?.borderRadius
      node.hidden = bottom <= top || right <= left || !box.width || !box.height
      Object.assign(node.style, {
        top: top + 'px',
        left: left + 'px',
        width: Math.max(0, right - left) + 'px',
        height: Math.max(0, bottom - top) + 'px',
        borderRadius: radius && radius !== '0px' ? radius : '8px',
      })
    }
    const update = () => {
      if (frame != null) return
      frame = requestAnimationFrame(() => {
        let portScrolled = false
        for (let i = 0; i < ports.length; i++) {
          const top = Number(ports[i].scrollTop) || 0
          if (Math.abs(top - lastPortTops[i]) > 0.5) {
            lastPortTops[i] = top
            portScrolled = true
          }
        }
        if (portScrolled) glideUntil = 0
        const now = globalThis.performance?.now?.() ?? Date.now()
        paint(!portScrolled && now < glideUntil)
      })
    }
    const observer = new ResizeObserver(update)
    observer.observe(target)
    for (const port of ports) observer.observe(port)
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    const settleTimer = setTimeout(update, 220)
    paint(moved)
    return () => {
      clearTimeout(settleTimer)
      observer.disconnect()
      if (frame != null) cancelAnimationFrame(frame)
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [focus])
  return h('div', { ref, 'aria-hidden': true, className: `tvr-focus ${focus.kind || 'action'}` })
}

function RemoteHud({ controller, t }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const items = snapshot.overlayMode === 'archive' ? controller.getOverlayItems() : []
  const voiceActive = snapshot.voice.state === 'recording' || snapshot.voice.state === 'finalizing'
  const voiceEl = voiceActive
    ? ((snapshot.requestActive && document.querySelector('[data-question-key] textarea'))
        || document.querySelector('[data-conversation-content][data-conversation-variant="main"] [data-composer-card]')
        || snapshot.focus?.el)
    : null
  const activeFocus = voiceActive && voiceEl
    ? { el: voiceEl, kind: snapshot.voice.state }
    : (snapshot.remoteActive && snapshot.focus?.el ? snapshot.focus : null)

  return h('div', { className: 'tvr-hud-layer' },
    h('style', null, HUD_CSS),
    activeFocus && h(FocusMarker, { focus: activeFocus }),
    snapshot.overlayMode === 'archive' && h('div', { className: 'tvr-overlay-backdrop' },
      h('div', { className: 'tvr-overlay-panel', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'tvr-overlay-header' },
          h('span', null, t('tvRemote.hud.archive', { title: snapshot.archiveTitle })),
          h('span', { className: 'tvr-overlay-meta' }, t('tvRemote.hud.closeHint')),
        ),
        h('div', { className: 'tvr-overlay-list' },
          items.map((item, idx) => h('button', {
            key: `${item.kind}:${item.id}`,
            type: 'button',
            className: `tvr-overlay-item${idx === snapshot.overlayIndex ? ' selected' : ''}`,
            ref: idx === snapshot.overlayIndex ? el => el?.scrollIntoView({ block: 'nearest' }) : undefined,
            onClick: () => controller.pickOverlay(idx),
          }, h('span', null, item.label))),
        ),
      ),
    ),
  )
}

function remoteError(t, error) {
  switch (error.message) {
    case 'Receiver busy': return t('tvRemote.physical.busy')
    case 'Remote no longer paired': return t('tvRemote.physical.missing')
    case 'Remote inventory unavailable': return t('tvRemote.physical.unavailable')
    case 'Receiver unavailable': return t('tvRemote.physical.failed')
    case 'Input repair unavailable': return t('tvRemote.setup.stale')
    case 'Button preview unavailable': return t('tvRemote.physical.elsewhere')
    default: return error.message
  }
}

function RemoteDiagramModal({
  draft,
  status,
  preview,
  disabled,
  locked,
  connLabel,
  selected,
  dev,
  t,
  modalRef,
  onSaveBinding,
  onSetVoiceButton,
  onResetButton,
  onArmLearn,
  onResetAll,
  onClose,
}) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    const el = modalRef.current
    if (!el) return
    const previous = typeof document !== 'undefined' ? document.activeElement : null
    if (typeof el.showModal === 'function' && !el.open) {
      try { el.showModal() } catch { el.setAttribute?.('open', '') }
    }
    return () => {
      if (el.open && typeof el.close === 'function') {
        try { el.close() } catch {}
      }
      if (previous?.isConnected && typeof previous.focus === 'function') {
        try { previous.focus({ preventScroll: true }) } catch {}
      }
    }
  }, [modalRef])

  return h('dialog', {
    ref: modalRef,
    className: 'tvr-diagram-modal',
    'aria-label': t('tvRemote.topbar.diagramModalTitle'),
    onCancel: e => {
      e.preventDefault()
      if (modalRef.current?.querySelector?.('.tvr-popover')) return
      onCloseRef.current?.()
    },
    onMouseDown: e => {
      if (e.target !== e.currentTarget) return
      const r = e.currentTarget.getBoundingClientRect()
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
    },
  },
    h('div', { className: 'tvr-diagram-modal-surface' },
      h('div', { className: 'tvr-diagram-modal-head' },
        h('div', { className: 'tvr-diagram-modal-title-col' },
          h('div', { className: 'tvr-diagram-modal-title-wrap' },
            h('strong', { className: 'tvr-diagram-modal-title' }, t('tvRemote.topbar.diagramModalTitle')),
            selected && h('span', { className: `tvr-conn-pill${dev.connected ? ' ok' : ''}` },
              h('span', { className: 'tvr-status-dot' }),
              connLabel),
            selected && dev.connected && dev.battery != null && h('span', { className: 'tvr-badge' }, `${dev.battery}%`),
          ),
          h('span', { className: 'tvr-diagram-modal-hint' }, t('tvRemote.topbar.diagramModalHint')),
        ),
        h('div', { className: 'tvr-diagram-modal-actions' },
          h('button', {
            type: 'button',
            className: 'tvr-btn tvr-modal-reset-btn',
            disabled: locked,
            onClick: onResetAll,
          }, t('tvRemote.topbar.resetAll')),
          h('button', {
            type: 'button',
            className: 'tvr-popover-close',
            'aria-label': t('tvRemote.modal.cancel'),
            onClick: onClose,
          }, '×'),
        ),
      ),
      h('div', { className: 'tvr-diagram-modal-body' },
        h(RemoteCalloutDiagram, {
          draft,
          status,
          preview,
          disabled,
          t,
          onSaveBinding,
          onSetVoiceButton,
          onResetButton,
          onArmLearn,
        }),
      ),
    ),
  )
}

export function TvRemoteSettings({ t, disabled }) {
  const [status, setStatus] = useState(null)
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [openaiDraft, setOpenaiDraft] = useState(null)
  const [aiOpenaiDraft, setAiOpenaiDraft] = useState(null)
  const [glossaryDraft, setGlossaryDraft] = useState(null)
  const [diagramOpen, setDiagramOpen] = useState(false)
  const settingsRoot = useRef(null)
  const diagramModalRef = useRef(null)
  const learning = useRef(null)

  const remoteId = status?.settings?.remoteId || ''

  useEffect(() => {
    setPreview(null)
  }, [remoteId])

  useEffect(() => {
    const abort = new AbortController()
    const clearPreview = () => setPreview(null)
    window.addEventListener('blur', clearPreview)
    document.addEventListener('visibilitychange', clearPreview)
    void callManagement({ action: 'status' }, abort.signal)
      .then(data => { if (!abort.signal.aborted) setStatus(prev => prev ?? data) })
      .catch(err => {
        if (!abort.signal.aborted) setError(err.message)
      })
    const offSse = subscribeEvents(msg => {
      if (msg.type === 'voice' || msg.action === 'voice.doubleTap' || msg.type === 'input-reset' || msg.type === 'device' || msg.reset) {
        const isShown = el => !!el && !el.closest('[hidden], [inert], [aria-hidden="true"]') && el.checkVisibility?.({ visibilityProperty: true }) !== false
        const visible = !document.hidden && document.hasFocus() &&
          (isShown(settingsRoot.current) || isShown(diagramModalRef.current))
        setPreview(prev => nextVoicePreview(prev, msg, visible))
      }
      if (msg.type === 'status-sync' && msg.status) setStatus(msg.status)
      else if (msg.type === 'input-reset' || (msg.type === 'voice' && ['recording', 'finalizing', 'cancelled', 'unprepared'].includes(msg.state))) {
        setStatus(prev => prev ? { ...prev, recording: msg.type === 'voice' && msg.state === 'recording' } : prev)
      } else if (msg.type === 'learned' && msg.status) {
        learning.current = null
        setStatus(msg.status)
      } else if (msg.type === 'remotes') {
        setStatus(prev => prev ? { ...prev, pairedRemotes: msg.pairedRemotes, pairingError: msg.pairingError } : prev)
      } else if (msg.type === 'button-pairs' && msg.pairStatus) {
        setStatus(prev => prev ? { ...prev, pairStatus: msg.pairStatus, testing: msg.testing } : prev)
      } else if (msg.type === 'device' && msg.device) {
        if (!msg.device.connected && learning.current) learning.current = null
        setStatus(prev => prev ? { ...prev, device: msg.device, learnButtonId: msg.device.connected ? prev.learnButtonId : null } : prev)
      } else if (msg.type === 'stt' && msg.stt) {
        setStatus(prev => prev ? { ...prev, stt: msg.stt } : prev)
      } else if (msg.type === 'raw-key' && msg.key) {
        setStatus(prev => prev ? { ...prev, lastRawKey: msg.key } : prev)
      } else if (msg.type === 'diag' && msg.diagCounters) {
        setStatus(prev => prev ? { ...prev, diagCounters: msg.diagCounters } : prev)
      }
    }, abort.signal)
    return () => {
      abort.abort()
      offSse()
      window.removeEventListener('blur', clearPreview)
      document.removeEventListener('visibilitychange', clearPreview)
      if (learning.current) void callManagement({ action: 'armLearn', buttonId: null }).catch(() => {})
    }
  }, [t])

  const callAction = async payload => {
    if (disabled || busy) return null
    setBusy(true)
    setError('')
    try {
      const next = await callManagement(payload)
      if (next?.settings) setStatus(next)
      return next
    } catch (err) {
      setError(remoteError(t, err))
      return null
    } finally {
      setBusy(false)
    }
  }

  const instantSave = async patch => {
    if (disabled) return
    setError('')
    setStatus(prev => prev ? {
      ...prev,
      settings: {
        ...prev.settings,
        ...patch,
        bindings: patch.bindings ? { ...prev.settings.bindings, ...patch.bindings } : prev.settings.bindings,
      },
    } : prev)
    try {
      const next = await callManagement({ action: 'saveSettings', settings: patch })
      if (next?.settings) setStatus(next)
    } catch (err) {
      setError(remoteError(t, err))
      try {
        const fresh = await callManagement({ action: 'status' })
        if (fresh?.settings) setStatus(fresh)
      } catch {}
    }
  }

  const handleSelectRemote = async (id, e) => {
    const trusted = Boolean(e?.nativeEvent?.isTrusted ?? e?.isTrusted)
    const next = await callAction({ action: 'selectRemote', id })
    if (!next || !id || !trusted) return
    const chosen = next.pairedRemotes?.find(r => r.id === id)
    if (chosen?.revision === '011B' && next.settings?.receiverCId !== id) {
      try {
        const updated = await callManagement({ action: 'setReceiverC', id, enabled: true })
        if (updated?.settings) setStatus(updated)
      } catch (err) {
        setError(remoteError(t, err))
      }
    }
  }

  const saveBindingField = (btnId, field, value) => {
    if (!status?.settings) return
    const cur = status.settings.bindings?.[btnId] || DEFAULT_BINDINGS[btnId]
    const nextBtn = { ...cur, [field]: value }
    if (nextBtn.long !== 'none' || nextBtn.double !== 'none') nextBtn.repeat = false
    void instantSave({ bindings: { ...status.settings.bindings, [btnId]: nextBtn } })
  }

  const setVoiceButton = btnId => {
    if (!status?.settings) return
    const prevVoice = status.settings.voiceButtonId
    const nextBindings = { ...status.settings.bindings }
    if (prevVoice && prevVoice !== 'none' && prevVoice !== btnId && nextBindings[prevVoice]) {
      nextBindings[prevVoice] = { ...nextBindings[prevVoice], mode: 'press', hold: 'none' }
    }
    if (nextBindings[btnId]) {
      nextBindings[btnId] = { ...nextBindings[btnId], mode: 'hold', hold: 'voice.ptt' }
    }
    void instantSave({ voiceButtonId: btnId, bindings: nextBindings })
  }

  const resetButton = btnId => {
    if (!status?.settings) return
    const curVoice = status.settings.voiceButtonId
    const nextBindings = { ...status.settings.bindings, [btnId]: { ...DEFAULT_BINDINGS[btnId] } }
    if (btnId === 'voice' && curVoice && curVoice !== 'voice') {
      if (nextBindings[curVoice]) {
        nextBindings[curVoice] = { ...nextBindings[curVoice], mode: 'press', hold: 'none' }
      }
      void instantSave({ voiceButtonId: 'voice', bindings: nextBindings })
      return
    }
    if (curVoice === btnId) return
    void instantSave({ bindings: nextBindings })
  }

  const resetAllBindings = () => {
    if (learning.current) armLearn(null)
    void callAction({ action: 'resetBindings' })
  }

  const armLearn = buttonId => {
    learning.current = buttonId
    setStatus(prev => prev ? { ...prev, learnButtonId: buttonId } : prev)
    void callManagement({ action: 'armLearn', buttonId, defer: false }).catch(err => {
      if (learning.current !== buttonId) return
      learning.current = null
      setStatus(prev => prev ? { ...prev, learnButtonId: null } : prev)
      setError(remoteError(t, err))
    })
  }

  if (!status?.settings) {
    return h('div', { className: 'tvr-settings' },
      h('style', null, SETTINGS_CSS),
      error ? h('div', { className: 'tvr-error-line', role: 'alert' }, error) : h('div', { className: 'tvr-muted' }, t('tvRemote.main.loading')),
    )
  }

  const settings = status.settings
  const dev = status.device || {}
  const ch = dev.channels || {}
  const stt = status.stt || {}
  const remotes = status.pairedRemotes || []
  const selected = remotes.find(remote => remote.id === remoteId)
  const useC = Boolean(selected && settings.receiverCId === selected.id)
  const locked = disabled || busy
  const isLocalStt = settings.sttMode === 'sensevoice-local' || settings.sttMode === 'sensevoice-fp32'
  const modelNeedsPrompt = isLocalStt && ['unprepared', 'downloading', 'preparing', 'failed'].includes(stt.phase)
  const modelText = stt.phase === 'downloading'
    ? t('tvRemote.model.downloading', { resource: stt.resource, percent: stt.percent || 0 })
    : stt.phase === 'failed'
      ? t('tvRemote.model.failed', { error: stt.error || '' })
      : stt.phase === 'preparing'
        ? t('tvRemote.model.preparing')
        : t(settings.sttMode === 'sensevoice-fp32' ? 'tvRemote.topbar.modelNeededFp32' : 'tvRemote.topbar.modelNeededInt8')

  const connLabel = dev.initializing
    ? t('tvRemote.topbar.connecting')
    : dev.connected
      ? t('tvRemote.status.connected')
      : t('tvRemote.topbar.sleeping')

  const currentOpenai = openaiDraft || {
    openaiAsrUrl: settings.openaiAsrUrl || '',
    openaiAsrModel: settings.openaiAsrModel || '',
    openaiAsrApiKey: settings.openaiAsrApiKey || '',
  }
  const commitOpenai = () => {
    if (!openaiDraft) return
    const patch = { ...openaiDraft }
    setOpenaiDraft(null)
    void instantSave(patch)
  }
  const currentAiOpenai = aiOpenaiDraft || {
    aiCorrectionUrl: settings.aiCorrectionUrl || '',
    aiCorrectionModel: settings.aiCorrectionModel || '',
    aiCorrectionApiKey: settings.aiCorrectionApiKey || '',
  }
  const commitAiOpenai = () => {
    if (!aiOpenaiDraft) return
    const patch = { ...aiOpenaiDraft }
    setAiOpenaiDraft(null)
    void instantSave(patch)
  }
  const llmCatalog = status.llmCatalog || { routes: [], autoRoute: null }
  const llmRoutes = Array.isArray(llmCatalog.routes) ? llmCatalog.routes : []
  const parsedRoute = parseAiCorrectionRoute(settings.aiCorrectionRoute)
  const llmGroups = []
  for (const r of llmRoutes) {
    let group = llmGroups.find(g => g.provider === r.provider)
    if (!group) {
      group = { provider: r.provider, label: r.providerLabel || r.provider, models: [] }
      llmGroups.push(group)
    }
    group.models.push(r)
  }
  const missingSelectedModel = parsedRoute.kind === 'dsh' && !llmRoutes.some(r => r.id === parsedRoute.id)
  const currentGlossary = glossaryDraft !== null ? glossaryDraft : (settings.customGlossary || '')
  const commitGlossary = () => {
    if (glossaryDraft === null) return
    const next = glossaryDraft.trim()
    setGlossaryDraft(null)
    if (next !== (settings.customGlossary || '')) void instantSave({ customGlossary: next })
  }

  return h('div', { className: 'tvr-settings', ref: settingsRoot },
    h('style', null, SETTINGS_CSS),

    h('div', { className: 'tvr-topbar' },
      h('div', { className: 'tvr-topbar-group' },
        h('select', {
          className: 'tvr-pill-select',
          value: remoteId,
          'aria-label': t('tvRemote.topbar.selectRemote'),
          disabled: locked || (!remoteId && !remotes.length),
          onChange: e => { void handleSelectRemote(e.target.value, e) },
        },
        h('option', { value: '' }, t(remoteId ? 'tvRemote.main.deselect' : 'tvRemote.main.placeholder')),
        remoteId && !selected && h('option', { value: remoteId, disabled: true }, t('tvRemote.main.missing')),
        remotes.map(remote => h('option', { key: remote.id, value: remote.id },
          `${remote.name} · ${remote.suffix}`))),
        selected && h('span', { className: `tvr-conn-pill${dev.connected ? ' ok' : ''}` },
          h('span', { className: 'tvr-status-dot' }),
          connLabel),
        selected && dev.connected && dev.battery != null && h('span', { className: 'tvr-badge' }, `${dev.battery}%`),
        h('button', {
          type: 'button',
          className: 'tvr-btn-mini',
          disabled: locked,
          onClick: () => { void callAction({ action: 'refreshRemotes' }) },
        }, t('tvRemote.main.refresh')),
        selected?.canEnable && h('button', {
          type: 'button',
          className: 'tvr-btn-mini primary',
          disabled: locked,
          onClick: e => {
            if (!e.isTrusted) return
            void callAction({ action: 'enableSelectedInput', id: selected.id })
          },
        }, t('tvRemote.topbar.enableKeys')),
        selected && !selected.canEnable && selected.revision === '011B' && !useC && h('button', {
          type: 'button',
          className: 'tvr-btn-mini primary',
          disabled: locked || dev.initializing || status.recording || Boolean(status.learnButtonId),
          onClick: e => {
            if (!e.isTrusted) return
            void callAction({ action: 'setReceiverC', id: selected.id, enabled: true })
          },
        }, t('tvRemote.topbar.enable402')),
      ),
      h('div', { className: 'tvr-topbar-group' },
        h('select', {
          className: 'tvr-pill-select',
          value: settings.sttMode,
          'aria-label': t('tvRemote.topbar.engine'),
          disabled,
          onChange: e => { void instantSave({ sttMode: e.target.value }) },
        },
        h('option', { value: 'deepseek-cloud' }, t('tvRemote.topbar.sttDeepseek')),
        h('option', { value: 'sensevoice-fp32' }, t('tvRemote.topbar.sttFp32')),
        h('option', { value: 'sensevoice-local' }, t('tvRemote.topbar.sttInt8')),
        h('option', { value: 'openai-http' }, t('tvRemote.topbar.sttOpenai'))),
        h('select', {
          className: 'tvr-pill-select',
          value: settings.language,
          'aria-label': t('tvRemote.topbar.lang'),
          disabled,
          onChange: e => { void instantSave({ language: e.target.value }) },
        },
        h('option', { value: 'auto' }, t('tvRemote.topbar.langAuto')),
        h('option', { value: 'zh' }, t('tvRemote.topbar.langZh')),
        h('option', { value: 'en' }, t('tvRemote.topbar.langEn'))),
        h('select', {
          className: 'tvr-pill-select',
          value: settings.micSource,
          'aria-label': t('tvRemote.topbar.mic'),
          disabled,
          onChange: e => { void instantSave({ micSource: e.target.value }) },
        },
        h('option', { value: 'auto' }, t('tvRemote.topbar.micAuto')),
        h('option', { value: 'remote-atvv' }, t('tvRemote.topbar.micRemote')),
        h('option', { value: 'system-mic' }, t('tvRemote.topbar.micSystem'))),
        h('button', {
          type: 'button',
          className: `tvr-btn-mini tvr-ai-toggle${settings.aiCorrection ? ' is-on' : ''}`,
          'aria-pressed': Boolean(settings.aiCorrection),
          title: t('tvRemote.topbar.aiCorrectionHint'),
          disabled,
          onClick: () => { void instantSave({ aiCorrection: !settings.aiCorrection }) },
        }, t('tvRemote.topbar.aiCorrection')),
        h('button', {
          type: 'button',
          className: 'tvr-btn primary tvr-open-diagram-btn',
          disabled,
          onClick: () => setDiagramOpen(true),
        }, t('tvRemote.topbar.openDiagram')),
      ),
    ),

    settings.aiCorrection && h('div', { className: 'tvr-ai-config-row' },
      h('div', { className: 'tvr-ai-model-group' },
        h('label', { className: 'tvr-glossary-label', htmlFor: 'tvr-ai-model-select' }, t('tvRemote.topbar.aiModelLabel')),
        h('select', {
          id: 'tvr-ai-model-select',
          className: 'tvr-pill-select tvr-ai-model-select',
          value: settings.aiCorrectionRoute || 'auto',
          disabled,
          onChange: e => { void instantSave({ aiCorrectionRoute: e.target.value }) },
        },
        h('option', { value: 'auto' },
          llmCatalog.autoRoute?.label
            ? t('tvRemote.topbar.aiModelAutoWith', { model: llmCatalog.autoRoute.label })
            : t('tvRemote.topbar.aiModelAuto')),
        missingSelectedModel && h('option', { value: parsedRoute.id },
          t('tvRemote.topbar.aiModelUnavailable', { model: `${parsedRoute.provider} / ${parsedRoute.model}` })),
        llmGroups.map(group => h('optgroup', { key: group.provider, label: group.label },
          group.models.map(r => h('option', { key: r.id, value: r.id },
            r.modelLabel === r.model ? r.model : `${r.modelLabel} (${r.model})`)))),
        h('option', { value: 'openai-chat' }, t('tvRemote.topbar.aiModelCustom'))),
        h('button', {
          type: 'button',
          className: 'tvr-btn-mini',
          title: t('tvRemote.topbar.refreshModels'),
          'aria-label': t('tvRemote.topbar.refreshModels'),
          disabled: locked,
          onClick: () => { void callAction({ action: 'refreshLlmModels' }) },
        }, '↻'),
      ),
      h('div', { className: 'tvr-glossary-row' },
        h('label', { className: 'tvr-glossary-label', htmlFor: 'tvr-glossary-input' }, t('tvRemote.topbar.glossaryLabel')),
        h('input', {
          id: 'tvr-glossary-input',
          type: 'text',
          className: 'tvr-glossary-input',
          placeholder: t('tvRemote.topbar.glossaryPlaceholder'),
          value: currentGlossary,
          maxLength: 600,
          disabled,
          onChange: e => setGlossaryDraft(e.target.value),
          onBlur: commitGlossary,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
      ),
    ),

    settings.aiCorrection && settings.aiCorrectionRoute === 'openai-chat' && h('div', { className: 'tvr-notice-strip' },
      h('div', { className: 'tvr-openai-row' },
        h('input', {
          type: 'text',
          'aria-label': t('tvRemote.topbar.aiOpenaiUrl'),
          placeholder: t('tvRemote.topbar.aiOpenaiUrl'),
          value: currentAiOpenai.aiCorrectionUrl,
          disabled,
          onChange: e => setAiOpenaiDraft({ ...currentAiOpenai, aiCorrectionUrl: e.target.value }),
          onBlur: commitAiOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
        h('input', {
          type: 'text',
          'aria-label': t('tvRemote.topbar.aiOpenaiModel'),
          placeholder: t('tvRemote.topbar.aiOpenaiModel'),
          value: currentAiOpenai.aiCorrectionModel,
          disabled,
          onChange: e => setAiOpenaiDraft({ ...currentAiOpenai, aiCorrectionModel: e.target.value }),
          onBlur: commitAiOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
        h('input', {
          type: 'password',
          'aria-label': t('tvRemote.voice.openaiKey'),
          placeholder: t('tvRemote.voice.openaiKey'),
          value: currentAiOpenai.aiCorrectionApiKey,
          disabled,
          onChange: e => setAiOpenaiDraft({ ...currentAiOpenai, aiCorrectionApiKey: e.target.value }),
          onBlur: commitAiOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
      ),
    ),

    settings.aiCorrection && settings.aiCorrectionRoute !== 'openai-chat' && llmRoutes.length === 0 && h('div', { className: 'tvr-notice-strip', role: 'status' },
      h('span', { className: 'tvr-muted' }, t('tvRemote.topbar.aiNeedModel'))),

    settings.sttMode === 'deepseek-cloud' && stt.deepseekAvailable === false && h('div', { className: 'tvr-notice-strip', role: 'status' },
      h('span', { className: 'tvr-muted' }, t('tvRemote.topbar.cloudNeedAuth'))),

    modelNeedsPrompt && h('div', { className: 'tvr-notice-strip', role: 'status' },
      h('span', { className: 'tvr-muted' }, modelText),
      stt.phase === 'downloading' || stt.phase === 'preparing'
        ? h('button', { type: 'button', className: 'tvr-btn-mini', disabled: locked, onClick: () => { void callAction({ action: 'cancelPrepare' }) } }, t('tvRemote.model.cancelBtn'))
        : h('button', { type: 'button', className: 'tvr-btn-mini primary', disabled: locked, onClick: () => { void callAction({ action: 'prepareModel' }) } }, t('tvRemote.topbar.downloadModel')),
    ),

    settings.sttMode === 'openai-http' && h('div', { className: 'tvr-notice-strip' },
      h('div', { className: 'tvr-openai-row' },
        h('input', {
          type: 'text',
          'aria-label': t('tvRemote.voice.openaiUrl'),
          placeholder: t('tvRemote.voice.openaiUrl'),
          value: currentOpenai.openaiAsrUrl,
          disabled,
          onChange: e => setOpenaiDraft({ ...currentOpenai, openaiAsrUrl: e.target.value }),
          onBlur: commitOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
        h('input', {
          type: 'text',
          'aria-label': t('tvRemote.voice.openaiModel'),
          placeholder: t('tvRemote.voice.openaiModel'),
          value: currentOpenai.openaiAsrModel,
          disabled,
          onChange: e => setOpenaiDraft({ ...currentOpenai, openaiAsrModel: e.target.value }),
          onBlur: commitOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
        h('input', {
          type: 'password',
          'aria-label': t('tvRemote.voice.openaiKey'),
          placeholder: t('tvRemote.voice.openaiKey'),
          value: currentOpenai.openaiAsrApiKey,
          disabled,
          onChange: e => setOpenaiDraft({ ...currentOpenai, openaiAsrApiKey: e.target.value }),
          onBlur: commitOpenai,
          onKeyDown: e => { if (e.key === 'Enter') { e.currentTarget.blur() } },
        }),
      ),
    ),

    error && h('div', { className: 'tvr-error-line', role: 'alert' }, error),

    diagramOpen && h(RemoteDiagramModal, {
      draft: settings,
      status,
      preview,
      disabled,
      locked,
      connLabel,
      selected,
      dev,
      t,
      modalRef: diagramModalRef,
      onSaveBinding: saveBindingField,
      onSetVoiceButton: setVoiceButton,
      onResetButton: resetButton,
      onArmLearn: armLearn,
      onResetAll: resetAllBindings,
      onClose: () => {
        if (learning.current) armLearn(null)
        setDiagramOpen(false)
      },
    }),

    h('div', { className: 'tvr-footer-bar' },
      h('details', { className: 'tvr-troubleshoot' },
        h('summary', null, t('tvRemote.topbar.troubleshoot')),
        h('div', { className: 'tvr-troubleshoot-body' },
          h('span', { className: `tvr-badge${ch.atvv ? ' ok' : ''}` }, 'ATVV'),
          h('span', { className: `tvr-badge${ch.hidCol02 ? ' ok' : ''}` }, 'HID'),
          selected?.revision === '011B' && h('span', { className: `tvr-badge${ch.remote402 ? ' ok' : ''}` }, `402 · ${dev.receiverC || 'off'}`),
          selected && h('button', {
            type: 'button',
            className: 'tvr-btn-mini',
            disabled: locked,
            onClick: () => { void callAction({ action: 'reconnect' }) },
          }, t('tvRemote.device.reconnect')),
          selected?.revision === '011B' && h('button', {
            type: 'button',
            className: 'tvr-btn-mini',
            disabled: locked || dev.initializing || status.recording || Boolean(status.learnButtonId),
            onClick: e => {
              if (!e.isTrusted) return
              void callAction({ action: 'setReceiverC', id: selected.id, enabled: !useC })
            },
          }, t(useC ? 'tvRemote.c.disable' : 'tvRemote.c.enable')),
          status.lastRawKey?.signature && h('span', { className: 'tvr-muted' }, `${status.lastRawKey.source} · ${status.lastRawKey.signature}`),
        ),
      ),
      h('button', {
        type: 'button',
        className: 'tvr-btn ghost',
        disabled: locked,
        onClick: resetAllBindings,
      }, t('tvRemote.topbar.resetAll')),
    ),
  )
}

export function apply(ctx) {
  const t = ctx.locale.bind(SETTINGS_NS)
  const controller = createRemoteActionController({ ctx, t })

  ctx.effect(() => {
    const abort = new AbortController()
    const offGuards = controller.installDomGuards()
    const offEvents = subscribeEvents(msg => controller.handleServerEvent(msg), abort.signal)
    return () => {
      abort.abort()
      offEvents()
      offGuards()
      controller.dispose()
    }
  }, 'tv-remote: events and DOM guards')

  // The dock is not rendered on a blank session in DSH 0.3.0-rc.3.
  for (const name of ['conversation.composer.dock', 'conversation.hero.options']) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({
      name, id: 'alps-dsh-tv-remote-bridge', inject: () => ({ controller }),
    }, ComposerBridge)), 'tv-remote: ' + name)
  }

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'alps-dsh-tv-remote-hud',
    order: 90,
    locale: SETTINGS_NS,
    inject: () => ({ controller, t }),
  }, RemoteHud)), 'tv-remote: HUD overlay')
}
