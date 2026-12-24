/** Foreground-only arbitration between the main conversation, HUD, and native requests. */
import { PALETTE_ACTIONS } from '../contract.js'
import { createNavigation } from './navigation.js'
import { createGamepadNavigator } from './gamepad-nav.js'
import { createSessionNavigation } from './session-nav.js'
import { createRequestController } from './requests.js'
import { createVoiceController } from './voice.js'
export { joinDraft } from './voice.js'

export function fileUrlToResourceAddress(sessionId, href, sessionCwd) {
  if (!sessionId || typeof href !== 'string' || !/^file:\/\//i.test(href)) return null
  try {
    const url = new URL(href)
    if (url.host) return null
    let file = decodeURIComponent(url.pathname).replace(/\\/g, '/').replace(/^\/(?=[a-z]:\/)/i, '')
    if (!file || file.includes('\0') || file.split('/').includes('..')) return null
    const line = Number(/^#L(\d+)/i.exec(url.hash)?.[1])
    const params = line > 0 && Number.isSafeInteger(line) ? { line } : undefined
    if (sessionCwd?.trim()) {
      const prefix = sessionCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '') + '/'
      const insensitive = /^[a-z]:/i.test(prefix)
      if (!(insensitive ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix))) return null
      file = file.slice(prefix.length)
      if (!file) return null
    }
    const encoded = file.split('/').map(p => encodeURIComponent(p).replace(/%3A/gi, ':')).join('/')
    return { address: `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${encoded}`, params }
  } catch { return null }
}

const emptyVoice = () => ({ state: 'idle', text: '', level: 0, error: '' })
const terminalVoice = new Set(['final', 'error', 'cancelled', 'unprepared'])

export function createRemoteActionController({
  ctx, t, doc = globalThis.document, win = globalThis.window,
  scheduleSubmit, setTimer = setTimeout, clearTimer = clearTimeout, onToast,
} = {}) {
  const listeners = new Set()
  const bridge = {}
  let state = {
    remoteActive: false, focusZone: 'center', focus: null, sessionNav: null,
    overlayMode: null, overlayIndex: 0, requestActive: false, voice: emptyVoice(),
    device: { connected: false, battery: null, channels: {} }, stt: { phase: 'unknown' }, toast: '',
  }
  let disposed = false
  let toastTimer = null
  let archiveTarget = null
  let restoring = true
  const down = new Set()
  const presses = new Map()
  let barrier = 0
  let barrierAt = 0
  let highest = 0
  let blockedUntilRelease = false
  let cyclingPress = null
  let backRepeat = null
  let remoteNavigating = false
  let remoteNavFocusRow = false
  let remoteNavVolumeFollow = false
  let remoteNavTimer = null
  const foreground = () => !doc?.hidden && doc?.hasFocus?.() !== false
  const inSettings = () => Boolean(doc?.querySelector?.('.tvr-settings') || doc?.querySelector?.('.tvr-diagram-modal'))
  const getSessions = () => bridge.sessionsSnapshot ?? ctx?.sessions?.list?.getSnapshot?.()
  const getWorkspaces = () => bridge.workspacesSnapshot ?? ctx?.workspaces?.list?.getSnapshot?.()
  const getSessionId = () => bridge.sessionId ?? Object.values(getSessions()?.byId ?? {}).find(s => s?.retainedBy?.mainView > 0)?.id
  const getWorkspaceId = id => {
    const ws = getWorkspaces()?.items?.find(w => w.sessionIds?.includes(id))
    return ws?.workspaceId ?? ws?.id ?? getSessions()?.byId?.[id]?.workspaceId
  }
  const getCwd = () => getSessions()?.byId?.[getSessionId()]?.cwd
  const translate = (key, fallback) => {
    const label = t?.(key) ?? ctx?.locale?.t?.(key)
    return label && label !== key ? label : fallback
  }
  function patch(next) {
    if (disposed) return
    state = { ...state, ...next }
    for (const fn of listeners) fn(state)
  }
  function showToast(text) {
    if (disposed || !text) return
    if (toastTimer !== null) clearTimer(toastTimer)
    patch({ toast: text })
    onToast?.(text)
    toastTimer = setTimer(() => { toastTimer = null; patch({ toast: '' }) }, 2200)
  }
  function mark(el, kind = 'action') {
    if (el && state.focus?.el !== el) patch({ focus: { el, kind } })
  }
  function clearMark() { if (state.focus) patch({ focus: null }) }
  function stopBackRepeat(pressId) {
    if (!backRepeat) return false
    if (pressId != null && backRepeat.pressId !== pressId) return false
    if (backRepeat.timer !== null) clearTimer(backRepeat.timer)
    backRepeat = null
    return true
  }
  function canEditComposer() {
    const input = bridge.inputSnapshot
    const actions = bridge.inputActions
    if (!bridge.sessionId || !input || !actions) return false
    if (input.phase && input.phase !== 'plain' && input.phase !== 'claimed') return false
    if (String(input.draft ?? '').length > 0) return true
    if (typeof actions.insertText === 'function' && typeof actions.captureInsertion === 'function') {
      const captured = actions.captureInsertion()
      return Boolean(captured && Number.isInteger(captured.end) && captured.end > 0)
    }
    return false
  }
  function deleteComposerBackward(msg) {
    if (msg?.sampled || msg?.physical === false) return false
    const input = bridge.inputSnapshot
    const actions = bridge.inputActions
    if (!bridge.sessionId || !input || !actions) return false
    if (input.phase && input.phase !== 'plain' && input.phase !== 'claimed') return false
    const draftText = String(input.draft ?? '')
    const occs = Array.isArray(input.occurrences) ? input.occurrences : []
    const isSurrogatePair = (text, pos) => {
      if (pos < 2 || pos > text.length) return false
      const hi = text.charCodeAt(pos - 2)
      const lo = text.charCodeAt(pos - 1)
      return hi >= 0xD800 && hi <= 0xDBFF && lo >= 0xDC00 && lo <= 0xDFFF
    }
    if (typeof actions.insertText === 'function' && typeof actions.captureInsertion === 'function') {
      const captured = actions.captureInsertion()
      if (!captured) return false
      const revMatches = input.draftRev == null || input.draftRev === captured.draftRev
      const chipOffset = occs.reduce((n, ref) => n + Math.max(0, (ref?.length ?? 1) - 1), 0)
      let end
      if (Number.isInteger(captured.start) && Number.isInteger(captured.end)) {
        if (captured.start < captured.end) {
          return Boolean(actions.insertText('', { start: captured.start, end: captured.end, draftRev: captured.draftRev }))
        }
        end = captured.end
        if (end <= 0) {
          if (revMatches && draftText.length - chipOffset > 0) end = draftText.length - chipOffset
          else return false
        }
      } else {
        end = draftText.length - chipOffset
        if (end <= 0) return false
      }
      let step = 1
      if (end >= 2 && revMatches) {
        let detectPos = 0
        let clipPos = 0
        let mapped = false
        let afterChip = false
        for (const ref of occs) {
          const refStart = Number.isInteger(ref?.offset) ? ref.offset : null
          const refLen = Number.isInteger(ref?.length) && ref.length > 0 ? ref.length : 1
          if (refStart === null || refStart < clipPos) { mapped = false; break }
          const gap = refStart - clipPos
          if (end <= detectPos + gap) {
            clipPos += end - detectPos
            mapped = true
            break
          }
          detectPos += gap
          clipPos = refStart
          if (end === detectPos + 1) {
            afterChip = true
            mapped = true
            break
          }
          detectPos += 1
          clipPos += refLen
        }
        if (!mapped && !afterChip && occs.every(ref => Number.isInteger(ref?.offset))) {
          clipPos += end - detectPos
          mapped = true
        }
        if (mapped && !afterChip && isSurrogatePair(draftText, clipPos)) step = 2
      }
      const applied = Boolean(actions.insertText('', { start: end - step, end, draftRev: captured.draftRev }))
      if (!applied && step === 2) {
        return Boolean(actions.insertText('', { start: end - 1, end, draftRev: captured.draftRev }))
      }
      return applied
    }
    if (occs.length === 0 && typeof actions.setDraft === 'function' && draftText.length > 0) {
      const step = isSurrogatePair(draftText, draftText.length) ? 2 : 1
      actions.setDraft(draftText.slice(0, -step))
      return true
    }
    return false
  }
  function clearComposerDraft(msg) {
    if (msg?.sampled || msg?.physical === false) return false
    let cleared = false
    if (state.voice.state !== 'idle' || Boolean(state.pendingSend) || voice.hasPendingParts?.()) {
      voice.reset()
      cleared = true
    }
    const input = bridge.inputSnapshot
    const actions = bridge.inputActions
    if (bridge.sessionId && input && actions && (!input.phase || input.phase === 'plain' || input.phase === 'claimed')) {
      const draftText = String(input.draft ?? '')
      const occs = Array.isArray(input.occurrences) ? input.occurrences : []
      const hasDraft = draftText.length > 0 || occs.length > 0 ||
        (Array.isArray(input.quotes) && input.quotes.length > 0) || canEditComposer()
      if (hasDraft) {
        if (typeof actions.setDraft === 'function') {
          actions.setDraft('')
          actions.persistDraft?.()
          return true
        }
        if (typeof actions.insertText === 'function' && typeof actions.captureInsertion === 'function') {
          const cap = actions.captureInsertion()
          const chipOffset = occs.reduce((n, ref) => n + Math.max(0, (ref?.length ?? 1) - 1), 0)
          const end = Math.max(cap?.end ?? 0, draftText.length - chipOffset)
          if (cap && end > 0 && actions.insertText('', { start: 0, end, draftRev: cap.draftRev })) return true
        }
      }
    }
    return cleared
  }
  function triggerSlashCommand(commandName) {
    const sid = getSessionId()
    if (!sid) return false
    const actx = ctx?.sessions?.scope?.(sid)
    if (commandName === 'rewind' && actx) {
      let popup = null
      try { popup = ctx?.get?.('commandUi')?.popupFor?.(actx) ?? null } catch {}
      const snap = popup?.state?.getSnapshot?.()
      if (snap?.open && snap.command === 'my-dsh-rewind-picker') {
        popup.dismiss?.({ focusComposer: true })
        gamepadNav.enterCenter?.()
        return true
      }
    }
    const triggers = actx ? ctx?.get?.('inputTriggers')?.sessionOf?.(actx) : null
    if (typeof triggers?.adjudicate !== 'function') return false
    const ac = new AbortController()
    void Promise.resolve(triggers.adjudicate(`/${commandName}`, ac.signal, { attachments: 0 }))
      .then(out => {
        if (out !== undefined) gamepadNav.schedulePopupSync?.()
        else failed()
      })
      .catch(failed)
    return true
  }
  function blockPrevious() {
    stopBackRepeat()
    barrier = highest
    barrierAt = Date.now()
    blockedUntilRelease = down.size > 0
    presses.clear()
  }
  function closeMenu() {
    if (!state.overlayMode) return
    archiveTarget = null
    patch({ overlayMode: null, overlayIndex: 0 })
    if (restoring) nav.resume()
  }
  function openMenu(mode = 'context') {
    voice.reset()
    if (state.overlayMode) closeMenu()
    nav.suspend()
    patch({ overlayMode: mode, overlayIndex: 0 })
  }
  function openList(mode) {
    voice.reset()
    nav.suspend()
    if (!sessions.open(mode)) { nav.resume(); return false }
    patch({ focusZone: 'left' })
    return true
  }
  const voice = createVoiceController({ ctx, bridge, getState: () => state, patch, showToast, translate,
    doc, win, setTimer, clearTimer, scheduleSubmit })
  const sessions = createSessionNavigation({ ctx, getSessionId, getSessions, getWorkspaces, patch, showToast, t,
    setTimer, clearTimer, onClose(committed) {
      patch({ focusZone: 'center' })
      if (!restoring) return
      if (committed) nav.reset()
      else nav.resume()
    } })
  const nav = createNavigation({ ctx, doc, win, getSessionId, getCwd, fileUrlToResourceAddress,
    onLeft: () => openList('sessions'), onZone: focusZone => patch({ focusZone }),
    mark, clearMark, openMenu: () => openMenu('context'), setTimer, clearTimer, showToast, t })
  function clearRemoteNav() {
    if (remoteNavTimer !== null) clearTimer(remoteNavTimer)
    remoteNavTimer = null
    remoteNavigating = false
    remoteNavFocusRow = false
    remoteNavVolumeFollow = false
  }
  function armRemoteNav({ focusRow = false, volumeFollow = false } = {}) {
    clearRemoteNav()
    remoteNavigating = true
    remoteNavFocusRow = Boolean(focusRow)
    remoteNavVolumeFollow = Boolean(volumeFollow)
    remoteNavTimer = setTimer(() => {
      remoteNavTimer = null
      remoteNavigating = false
      remoteNavFocusRow = false
      remoteNavVolumeFollow = false
    }, 600)
  }
  const gamepadNav = createGamepadNavigator({
    ctx, doc, win, getSessionId, getWorkspaceId,
    onZone: focusZone => patch({ focusZone }),
    mark, clearMark,
    canSubmitComposer: () => voice.hasPendingParts?.() || Boolean(bridge.inputSnapshot?.draft?.trim()) ||
      (Array.isArray(bridge.inputSnapshot?.attachmentIds) && bridge.inputSnapshot.attachmentIds.length > 0),
    onSubmitComposer: (gesture = 'enter') => voice.submitWhenReady(gesture),
    onOpenSession: () => armRemoteNav(),
    setTimer, clearTimer,
  })
  const requests = createRequestController({ ctx, doc, win, getSessionId: () => bridge.sessionId,
    getRoot: () => nav.getRoot(), mark, clearMark, showToast, t,
    onHint(requestHint) { if (state.requestHint !== requestHint) patch({ requestHint }) },
    onTakeover() {
      cyclingPress = null
      blockPrevious()
      voice.reset()
      sessions.close()
      closeMenu()
      nav.suspend()
      patch({ requestActive: true, remoteActive: foreground() && !inSettings() })
    },
    onRestore() {
      blockPrevious()
      patch({ requestActive: false, requestHint: null, voice: emptyVoice() })
      if (restoring) nav.resume()
    },
  })

  function deactivateRemote() {
    restoring = false
    clearRemoteNav()
    try {
      blockPrevious()
      requests.suspend()
      voice.reset()
      sessions.close()
      closeMenu()
      gamepadNav.reset()
      nav.reset()
      if (toastTimer !== null) clearTimer(toastTimer)
      toastTimer = null
      patch({ remoteActive: false, focusZone: 'center', focus: null, toast: '', requestActive: false })
    } finally { restoring = true }
  }
  function clearBridge(sessionId) {
    if (sessionId && sessionId !== bridge.sessionId) return
    if (remoteNavigating) {
      stopBackRepeat()
      if (!cyclingPress) blockPrevious()
      requests.suspend()
      voice.reset()
      sessions.close()
      closeMenu()
      for (const key of Object.keys(bridge)) delete bridge[key]
      requests.refresh()
      return
    }
    // A volume hold may bridge a navigation that it initiated. No other
    // gesture, including a queued OK, survives a composer change.
    deactivateRemote()
    for (const key of Object.keys(bridge)) delete bridge[key]
    requests.refresh()
  }
  function setBridge(next) {
    if (disposed) return
    const prevSid = bridge.sessionId
    const wasRemoteNav = remoteNavigating
    const wasFocusRow = remoteNavFocusRow
    const wasVolumeFollow = remoteNavVolumeFollow
    if (prevSid && prevSid !== next.sessionId) clearBridge(prevSid)
    Object.assign(bridge, next)
    if (cyclingPress && cyclingPress.to !== next.sessionId && cyclingPress.from !== next.sessionId) cyclingPress = null
    if (wasRemoteNav && next.sessionId && next.sessionId !== prevSid) {
      clearRemoteNav()
      gamepadNav.syncActiveSession?.(next.sessionId, getWorkspaceId(next.sessionId), { focusRow: wasFocusRow, volumeFollow: wasVolumeFollow })
      if (!wasFocusRow && state.remoteActive && gamepadNav.hasDom() && state.focusZone === 'center') gamepadNav.enterCenter(false)
    } else if (next.sessionId && next.sessionId !== prevSid) {
      gamepadNav.rememberActiveSession?.(next.sessionId)
    }
    requests.refresh()
  }

  function getOverlayItems() {
    if (state.overlayMode === 'archive') return [
      { kind: 'choice', id: 'cancel', label: translate('tvRemote.modal.cancel', '取消') },
      { kind: 'choice', id: 'confirm', label: translate('tvRemote.hud.confirmArchive', '确认归档') },
    ]
    const ids = state.overlayMode === 'context'
      ? ['chat.linkOpen', 'chat.scrollTop', 'chat.scrollBottom', 'rightbar.toggle', 'session.picker']
      : PALETTE_ACTIONS
    return ids.map(id => ({ kind: 'action', id }))
  }
  const failed = () => showToast(translate('tvRemote.hud.failed', '操作未完成'))
  function pickOverlay(index) {
    if (!state.overlayMode || disposed) return false
    const item = getOverlayItems()[index]
    const target = archiveTarget
    closeMenu()
    if (!item) return false
    if (item.kind === 'action') return runAction(item.id)
    if (item.id === 'confirm' && target && getSessionId() === target && !inSettings() && foreground() && !requests.isActive()) {
      // Never stop a running turn as a side effect of archiving.
      void Promise.resolve(ctx.uiWorkspace.archiveSession(target)).catch(failed)
    }
    return true
  }
  function menuAction(action) {
    const count = getOverlayItems().length
    if (['context.back', 'hud.palette'].includes(action)) closeMenu()
    else if (action === 'context.confirm') return pickOverlay(state.overlayIndex)
    else if (['context.up', 'context.down', 'context.left', 'context.right'].includes(action)) {
      const delta = ['context.up', 'context.left'].includes(action) ? -1 : 1
      patch({ overlayIndex: (state.overlayIndex + delta + count) % count })
    }
    return true
  }
  function cycle(delta, acrossWorkspaces, msg) {
    const snapshot = getSessions()
    const ws = getWorkspaces()
    const byId = snapshot?.byId ?? {}
    let current = getSessionId()
    const seenLineage = new Set()
    while (current && byId[current] && ['subagent', 'side'].includes(byId[current].origin) && !seenLineage.has(current)) {
      seenLineage.add(current)
      current = byId[current].parentId || current
    }
    const archived = new Set(ws?.archivedSessionIds)
    const pinned = new Set(ws?.pinnedSessionIds)
    const wsItems = ws?.items ?? []
    const ownerOf = id => getWorkspaceId(id) ?? ''
    const allIds = snapshot?.ids ?? Object.keys(byId)
    const isValidSession = id => {
      const s = byId[id]
      return Boolean(s?.id && !archived.has(s.id) && !s.archived && !['subagent', 'side'].includes(s.origin))
    }
    const storeMembersOf = wsKey => {
      const wsObj = wsKey ? wsItems.find(w => (w.workspaceId ?? w.id) === wsKey) : null
      const seenIds = new Set()
      const raw = []
      const pushId = id => {
        if (!id || seenIds.has(id) || !isValidSession(id)) return
        seenIds.add(id)
        raw.push(byId[id])
      }
      if (wsObj?.sessionIds) for (const id of wsObj.sessionIds) pushId(id)
      for (const id of allIds) {
        if (ownerOf(id) === wsKey) pushId(id)
      }
      const nonBlank = raw.filter(s => !s.blank || s.id === current)
      const chosen = nonBlank.length ? nonBlank : raw
      return [...chosen].sort((a, b) =>
        Number(Boolean(b.blank && b.id === current)) - Number(Boolean(a.blank && a.id === current))
        || Number(pinned.has(b.id)) - Number(pinned.has(a.id))
        || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    }
    const normPath = p => {
      const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
      return /^[a-z]:/i.test(s) ? s.toLowerCase() : s
    }
    const pathByWs = new Map(wsItems.map(w => [w.workspaceId ?? w.id, normPath(w.path)]))
    const storeWsKeys = wsItems.map(w => w.workspaceId ?? w.id).filter(Boolean)
    if (storeMembersOf('').length > 0) storeWsKeys.push('')

    const domRows = gamepadNav.collectLeftDomRows?.() ?? []
    const domSessions = domRows.filter(r => r.kind === 'session').map(r => r.id).filter(isValidSession)
    const domWorkspaces = domRows.filter(r => r.kind === 'workspace')

    let orderedSessions = []
    let orderedWorkspaces = []
    let firstSessionOf = k => storeMembersOf(k)[0]?.id

    if (domSessions.length > 0 && domWorkspaces.length === 0) {
      const seen = new Set(domSessions)
      orderedSessions = [
        ...domSessions,
        ...storeWsKeys.flatMap(k => storeMembersOf(k).map(s => s.id)).filter(id => !seen.has(id)),
      ]
      orderedWorkspaces = storeWsKeys.filter(k => storeMembersOf(k).length > 0)
    } else if (domWorkspaces.length > 0) {
      const wsSeq = domWorkspaces.map(r => r.id)
      const childMap = new Map()
      for (const k of storeWsKeys) {
        if (wsSeq.includes(k)) continue
        const p = pathByWs.get(k) || ''
        let bestAnc = null
        let bestLen = -1
        if (p) {
          for (const candidate of wsSeq) {
            const cp = pathByWs.get(candidate) || ''
            if (cp && p.startsWith(cp + '/') && cp.length > bestLen) {
              bestAnc = candidate
              bestLen = cp.length
            }
          }
        }
        if (bestAnc) {
          const idx = wsSeq.indexOf(bestAnc)
          wsSeq.splice(idx + 1, 0, k)
          const list = childMap.get(bestAnc) ?? []
          list.push(k)
          childMap.set(bestAnc, list)
        } else {
          wsSeq.push(k)
        }
      }
      const renderedSessions = new Set(domSessions)
      const emittedSessions = new Set()
      const firstSessionByWs = new Map()
      const emit = (id, explicitWsKey) => {
        if (!id || emittedSessions.has(id) || !isValidSession(id)) return
        emittedSessions.add(id)
        orderedSessions.push(id)
        const key = explicitWsKey !== undefined ? explicitWsKey : ownerOf(id)
        if (!firstSessionByWs.has(key)) firstSessionByWs.set(key, id)
      }
      const emitSubtree = (wsKey, onlyUnrendered) => {
        for (const s of storeMembersOf(wsKey)) {
          if (!onlyUnrendered || !renderedSessions.has(s.id)) emit(s.id, wsKey)
        }
        for (const childKey of childMap.get(wsKey) ?? []) emitSubtree(childKey, false)
      }
      for (const row of domRows) {
        if (row.kind === 'session') emit(row.id)
        else if (row.kind === 'overflow') emitSubtree(row.id, true)
        else if (row.kind === 'workspace' && !row.expanded) emitSubtree(row.id, false)
      }
      for (const wsKey of wsSeq) {
        for (const s of storeMembersOf(wsKey)) emit(s.id, wsKey)
      }
      orderedWorkspaces = wsSeq.filter(k => firstSessionByWs.has(k) || storeMembersOf(k).length > 0)
      firstSessionOf = k => firstSessionByWs.get(k) ?? storeMembersOf(k)[0]?.id
    } else {
      orderedWorkspaces = storeWsKeys.filter(k => storeMembersOf(k).length > 0)
      orderedSessions = storeWsKeys.flatMap(k => storeMembersOf(k).map(s => s.id))
    }

    const ownerKey = ownerOf(current)
    const items = acrossWorkspaces ? orderedWorkspaces : orderedSessions
    if (!items.length) return false
    const from = items.indexOf(acrossWorkspaces ? ownerKey : current)
    const nextIdx = from < 0
      ? (delta < 0 ? items.length - 1 : 0)
      : Math.max(0, Math.min(items.length - 1, from + delta))
    const nextItem = items[nextIdx]
    const id = acrossWorkspaces ? firstSessionOf(nextItem) : nextItem
    if (!id) return false
    const targetWs = acrossWorkspaces ? (nextItem || null) : (getWorkspaceId(id) ?? null)
    if (id !== current) {
      voice.reset()
      armRemoteNav({ focusRow: true, volumeFollow: true })
      if (msg?.physical && down.has(msg.pressId)) cyclingPress = { from: current, to: id, id: msg.pressId, action: msg.action }
      ctx.uiWorkspace.openSession(id)
    }
    gamepadNav.syncActiveSession?.(id, targetWs, { focusRow: true, volumeFollow: true })
    return true
  }

  function runAction(action, msg = {}) {
    if (disposed || !action || action === 'none' || inSettings() || !foreground()) return false
    if (!state.remoteActive) patch({ remoteActive: true })
    if (requests.handle(action, msg)) return true
    if (state.overlayMode === 'archive') return menuAction(action)
    const atComposerOrUnfocused = () => !gamepadNav.hasPopup() && !ctx?.sidebarRight?.isFullscreen?.() &&
      (!state.focus || gamepadNav.isComposerCard(state.focus.el))
    if (action === 'context.read') {
      stopBackRepeat()
      if (msg.phase === 'longEnd') return true
      const inCenterPlain = !gamepadNav.hasPopup() && !ctx?.sidebarRight?.isFullscreen?.() && state.focusZone === 'center'
      if (inCenterPlain && (state.voice.state !== 'idle' || Boolean(state.pendingSend) || canEditComposer())) {
        if (clearComposerDraft(msg)) return true
      }
      sessions.close()
      closeMenu()
      if (gamepadNav.hasPopup() || ctx?.sidebarRight?.isFullscreen?.()) gamepadNav.dismissLayer()
      return gamepadNav.hasDom() ? gamepadNav.enterCenter(true) : nav.handle(action, msg)
    }
    if (state.overlayMode) return menuAction(action)
    if (state.sessionNav) return sessions.handle(action, msg)
    if (action === 'context.back') {
      stopBackRepeat()
      if (state.voice.state !== 'idle' || Boolean(state.pendingSend)) {
        voice.reset()
        return true
      }
      if (gamepadNav.hasDom()) {
        if (gamepadNav.dismissLayer()) return true
        if (deleteComposerBackward(msg)) return true
        deactivateRemote()
        return true
      }
      if (atComposerOrUnfocused()) {
        if (deleteComposerBackward(msg)) return true
        if (!ctx?.sidebarRight?.isExpanded?.()) {
          deactivateRemote()
          return true
        }
      }
    }
    switch (action) {
      case 'context.confirm':
        return gamepadNav.hasDom() ? gamepadNav.activate() : voice.submitWhenReady('enter')
      case 'context.confirmDouble':
        if (!gamepadNav.hasPopup() && voice.submitWhenReady('accelerated')) return true
        return gamepadNav.hasDom() ? gamepadNav.toggleLatestReplyOrBottom() : nav.handle(action, msg)
      case 'context.menu':
        return gamepadNav.openContextMenu()
      case 'hud.palette': {
        const hadOverlay = gamepadNav.hasPopup() || Boolean(ctx?.sidebarRight?.isFullscreen?.())
        if (gamepadNav.hasPopup()) gamepadNav.dismissLayer()
        if (ctx?.sidebarRight?.isFullscreen?.()) ctx.sidebarRight.exitFullscreen?.()
        if (gamepadNav.hasDom()) return hadOverlay ? gamepadNav.enterCenter(false) : gamepadNav.toggleLatestReplyOrBottom()
        openMenu('palette')
        return true
      }
      case 'session.picker':
      case 'workspace.picker':
      case 'session.newInWorkspace':
        return gamepadNav.hasDom()
          ? gamepadNav.enterLeft()
          : openList(action === 'workspace.picker' ? 'workspaces' : action === 'session.newInWorkspace' ? 'newWorkspace' : 'sessions')
      case 'session.prev': case 'session.repeatPrev': return cycle(-1, false, msg)
      case 'session.next': case 'session.repeatNext': return cycle(1, false, msg)
      case 'workspace.prev': return cycle(-1, true)
      case 'workspace.next': return cycle(1, true)
      case 'session.new': {
        const targetWs = getWorkspaceId(getSessionId())
        voice.reset()
        armRemoteNav()
        ctx.uiWorkspace.startSession(targetWs)
        gamepadNav.syncActiveSession?.(null, targetWs)
        return true
      }
      case 'session.archive': {
        const id = bridge.sessionId
        if (!id || !ctx?.uiWorkspace?.archiveSession) return false
        openMenu('archive')
        archiveTarget = id
        patch({ archiveTitle: getSessions()?.byId?.[id]?.title || id })
        return true
      }
      case 'agent.cancel': {
        const session = bridge.sessionId && ctx?.sessions?.binding?.(bridge.sessionId)?.session
        if (session?.getSnapshot?.()?.running) {
          if (requests.isActive()) return false
          void session.cancel().then(r => { if (!r?.ok) failed() }).catch(failed)
          return true
        }
        return clearComposerDraft(msg)
      }
      case 'input.clear':
        return clearComposerDraft(msg)
      case 'session.rewind':
        voice.reset()
        return triggerSlashCommand('rewind')
      case 'session.undo':
        voice.reset()
        return triggerSlashCommand('undo')
      case 'input.submit':
        return voice.submitWhenReady('enter')
      case 'rightbar.toggle': {
        const bar = ctx?.sidebarRight
        if (!bar?.toggleExpanded) return false
        bar.toggleExpanded()
        if (bar.isExpanded?.()) gamepadNav.enterRightbar()
        else gamepadNav.enterCenter()
        return true
      }
      case 'rightbar.open': {
        const bar = ctx?.sidebarRight
        if (!bar?.toggleExpanded) return false
        if (!bar.isExpanded?.()) bar.toggleExpanded()
        return gamepadNav.enterRightbar()
      }
      case 'rightbar.close': {
        const bar = ctx?.sidebarRight
        if (!bar?.toggleExpanded) return false
        if (bar.isFullscreen?.()) bar.exitFullscreen?.()
        if (bar.isExpanded?.()) bar.toggleExpanded()
        return gamepadNav.enterCenter()
      }
      case 'rightbar.fullscreen': {
        const bar = ctx?.sidebarRight
        if (!bar?.isFullscreen) return false
        if (bar.isFullscreen()) bar.exitFullscreen?.()
        else bar.enterFullscreen?.()
        if (bar.isExpanded?.()) gamepadNav.enterRightbar()
        else gamepadNav.enterCenter()
        return true
      }
      case 'rightbar.tabPrev':
      case 'rightbar.tabNext':
        if (gamepadNav.hasDom()) {
          return gamepadNav.cycleRightbarTab(action === 'rightbar.tabPrev' ? -1 : 1, false)
        }
        return nav.handle(action, msg)
      case 'app.summon': return true
      default:
        return gamepadNav.hasDom() ? gamepadNav.handle(action, msg) : nav.handle(action, msg)
    }
  }

  // Track ownership at physical key-down, not when the delayed click arrives.
  // A new request, lost focus, missing event range or a changed Session invalidates it.
  function remember(key) {
    const id = key?.pressId
    if (!Number.isSafeInteger(id)) return
    if (key.edge === 'up') {
      down.delete(id)
      stopBackRepeat(id)
      if (id === cyclingPress?.id) cyclingPress = null
      if (!down.size) blockedUntilRelease = false
      return
    }
    if (key.edge !== 'down' || id <= highest) return
    highest = id
    if (key.buttonId) down.add(id)
    requests.refresh(key)
    if (blockedUntilRelease || id <= barrier || !foreground() || inSettings()) return
    presses.set(id, { session: getSessionId(), foreground: key.dshForeground === true, ts: key.ts,
      button: key.buttonId, sampled: key.source === 'hid-poll' })
    if (presses.size > 64) presses.delete(presses.keys().next().value)
  }
  function validPress(msg) {
    const id = msg.pressId
    if (cyclingPress && msg.physical && msg.phase === 'repeat' && cyclingPress.id === id &&
        cyclingPress.action === msg.action && down.has(id) && cyclingPress.to === bridge.sessionId && !requests.isActive()) return true
    const press = presses.get(id)
    if (!press || id <= barrier || press.button !== msg.buttonId || blockedUntilRelease) return false
    if (press.sampled) {
      if (!msg.sampled || msg.physical || requests.isActive() || state.overlayMode === 'archive') return false
    } else if (!msg.physical) return false
    if (msg.firstPressId != null && presses.get(msg.firstPressId)?.button !== press.button) return false
    if (requests.isActive() && (!press.foreground || !Number.isFinite(press.ts) || press.ts <= barrierAt || Date.now() - press.ts > 2000)) return false
    return press.session === getSessionId()
  }
  function handleServerEvent(msg) {
    if (disposed || !msg) return
    if (msg.type === 'input-reset' || msg.reset || (msg.type === 'device' && !msg.device?.connected)) {
      cyclingPress = null
      down.clear()
      if (msg.reset) highest = 0
      if (msg.reset && requests.isActive()) blockPrevious()
      else if (state.remoteActive || state.sessionNav || state.voice.state !== 'idle' || presses.size) deactivateRemote()
      else blockPrevious()
    }
    if (msg.type === 'raw-key') return remember(msg.key)
    if (msg.type === 'snapshot-cancel' || msg.type === 'remote-402-cancel' || msg.type === 'direct-input-cancel') {
      down.delete(msg.pressId)
      stopBackRepeat(msg.pressId)
      if (cyclingPress?.id === msg.pressId) cyclingPress = null
      presses.delete(msg.pressId)
      if (!down.size) blockedUntilRelease = false
      return
    }
    if (msg.type === 'voice' || msg.action === 'voice.doubleTap') {
      // Settings has its own foreground preview. It must never produce a chat
      // HUD, a hidden draft edit, a question answer, or a delayed send.
      if (inSettings()) { voice.reset(); return }
      if (state.overlayMode === 'archive') return
      if (msg.state === 'recording' || msg.action === 'voice.doubleTap') {
        if (!foreground()) return
        if (msg.pressId != null && !validPress(msg)) return
        patch({ remoteActive: true })
        if (msg.state === 'recording' && !requests.isActive()) gamepadNav.focusComposer()
      }
      if (requests.handleVoice(msg)) {
        if (msg.state === 'recording') patch({ voice: { ...emptyVoice(), state: 'recording' } })
        if (msg.state === 'level') patch({ voice: { ...state.voice, level: msg.level } })
        if (msg.state === 'partial') patch({ voice: { ...state.voice, text: msg.text } })
        if (terminalVoice.has(msg.state)) patch({ voice: emptyVoice() })
        return
      }
      return voice.handle(msg)
    }
    if (msg.type === 'action') {
      requests.refresh()
      if (!validPress(msg)) return
      // Repeated events are only meaningful for continuous navigation, never
      // for destructive actions or native decisions, even with custom bindings.
      if (msg.phase === 'repeat' && !/^(?:session\.(?:repeatPrev|repeatNext|prev|next)|context\.(?:up|down|left|right)|chat\.(?:scrollUp|scrollDown|linkNext|linkPrev)|rightbar\.tab(?:Prev|Next))$/.test(msg.action)) return
      runAction(msg.action, msg)
    } else if (msg.type === 'device' && msg.device) patch({ device: msg.device })
    else if (msg.type === 'stt' && msg.stt) patch({ stt: msg.stt })
    else if (msg.type === 'status-sync' && msg.status) {
      patch({ device: msg.status.device || state.device, stt: msg.status.stt || state.stt })
    }
  }

  function installDomGuards() {
    if (!win?.addEventListener) return () => {}
    function leave(event) {
      if (event.isTrusted === false || (event.type !== 'keydown' && event.target?.closest?.('.tvr-overlay-panel'))) return
      if (event.type === 'pointermove' && !event.movementX && !event.movementY) return
      cyclingPress = null
      if (state.remoteActive || presses.size || down.size || requests.isActive()) deactivateRemote()
    }
    const events = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'blur']
    for (const event of events) win.addEventListener(event, leave, { capture: event !== 'blur', passive: true })
    return () => { for (const event of events) win.removeEventListener(event, leave, event !== 'blur') }
  }
  return {
    getState: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    setBridge, clearBridge, getOverlayItems, pickOverlay, runAction, handleServerEvent, installDomGuards,
    dispose() {
      if (disposed) return
      disposed = true
      stopBackRepeat()
      clearRemoteNav()
      requests.dispose()
      voice.dispose()
      sessions.dispose()
      gamepadNav.dispose()
      nav.dispose()
      if (toastTimer !== null) clearTimer(toastTimer)
      presses.clear()
      down.clear()
      listeners.clear()
    },
  }
}
