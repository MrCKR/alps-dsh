const SEND_DELAY = 420
const idle = () => ({ state: 'idle', text: '', level: 0, error: '' })

export function joinDraft(baseDraft, speechText) {
  const base = String(baseDraft || '')
  const speech = String(speechText || '').trim()
  if (!speech) return base
  if (!base.trim()) return speech
  return base + (/\s$/.test(base) ? '' : ' ') + speech
}

// A batch owns just the suffix it dictated. Recognition can complete out of
// order; the most recent *release*, not the most recent result, owns sending.
export function createVoiceController({
  ctx, bridge, patch, getState, showToast, translate, doc, win,
  setTimer = setTimeout, clearTimer = clearTimeout,
  scheduleSubmit = fn => setTimer(fn, 0),
}) {
  let batch = null
  let disposed = false
  let releaseTimer = null
  let tapTimer = null
  let submitTimer = null
  let hudTimer = null

  function clearHudTimer() {
    if (hudTimer !== null) clearTimer(hudTimer)
    hudTimer = null
  }

  const preview = () => Boolean(doc?.querySelector?.('.tvr-settings') || doc?.querySelector?.('.tvr-diagram-modal'))
  const foreground = () => !doc?.hidden && doc?.hasFocus?.() !== false && !win?.closed
  const draft = () => String(bridge.inputSnapshot?.draft ?? '')
  const hasDraftAttachments = () => Array.isArray(bridge.inputSnapshot?.attachmentIds) && bridge.inputSnapshot.attachmentIds.length > 0
  const revision = () => bridge.inputActions?.captureInsertion?.()?.draftRev ?? bridge.inputSnapshot?.draftRev
  const attachments = () => JSON.stringify(bridge.inputSnapshot?.attachmentIds ?? [])

  function resolveSubmitModeForSession(sessionId, gesture = 'enter') {
    const snap = sessionId ? ctx?.sessions?.binding?.(sessionId)?.session?.getSnapshot?.() : null
    const running = Boolean(snap?.running)
    const steeringAvailable = !snap?.subagent || snap.subagent?.address?.mode === 'continuable'
    if (!running || !steeringAvailable) return 'queue'
    const rawPref = ctx?.get?.('configForms')?.get?.('ui-conversation')?.getSnapshot?.()?.value?.busyEnter
    const preferred = rawPref === 'steer' ? 'steer' : 'queue'
    return gesture === 'accelerated' ? (preferred === 'queue' ? 'steer' : 'queue') : preferred
  }

  function resolveInputShell(sessionId) {
    if (!sessionId) return null
    const actx = ctx?.sessions?.scope?.(sessionId)
    if (!actx) return null
    const conv = actx.get?.('conversation') ?? ctx?.get?.('conversation')
    return conv?.input?.for?.(actx) ?? null
  }

  function canPerformSubmit(actions, sessionId) {
    return typeof resolveInputShell(sessionId)?.submit === 'function' || typeof actions?.submit === 'function'
  }

  function performSubmit(actions, sessionId, gesture = 'enter') {
    const mode = resolveSubmitModeForSession(sessionId, gesture)
    const shell = resolveInputShell(sessionId)
    if (typeof shell?.submit === 'function') {
      shell.submit(mode, 'enter')
      return true
    }
    if (typeof actions?.submit === 'function') {
      actions.submit(mode)
      return true
    }
    return false
  }

  function begin() {
    const { sessionId, inputActions: actions, inputSnapshot: input } = bridge
    const base = draft()
    batch = {
      sessionId, actions, base, expected: base, rev: input?.draftRev ?? revision(), attachments: attachments(),
      preview: preview() || !sessionId || !actions || !input || !foreground(),
      // Detect coordinates count each reference as one character, whereas the
      // draft contains the expanded clipboard text. Never flatten reference chips.
      offset: (input?.occurrences ?? []).reduce((n, ref) => n + ref.length - 1, 0),
      parts: [], tap: null, send: null, queued: false,
    }
  }

  function current(b) {
    if (b !== batch || disposed || b.preview || preview() || !foreground()) return false
    const input = bridge.inputSnapshot
    if (!input || (input.phase && input.phase !== 'plain') || b.sessionId !== bridge.sessionId ||
        b.actions !== bridge.inputActions || b.attachments !== attachments()) return false
    // captureInsertion reads the editor synchronously, ahead of React's next
    // useInput snapshot. A newer revision invalidates even an edit + undo.
    if (b.rev !== revision()) return false
    if (input.draftRev != null && input.draftRev < b.rev) return true
    return draft() === b.expected || (input === b.staleInput && draft() === b.staleDraft)
  }

  function cancelSend() {
    if (!disposed && getState().pendingSend) patch({ pendingSend: false })
    if (releaseTimer !== null) clearTimer(releaseTimer)
    if (submitTimer !== null) clearTimer(submitTimer)
    releaseTimer = submitTimer = null
    batch.send = null
    batch.queued = false
  }

  function clearTap() {
    if (tapTimer !== null) clearTimer(tapTimer)
    tapTimer = null
    batch.tap = null
  }

  function drop() {
    clearHudTimer()
    if (!batch) return
    clearTap()
    cancelSend()
    batch = null
  }

  function reset() {
    drop()
    if (!disposed && getState().voice.state !== 'idle') patch({ voice: idle() })
  }

  function renderDraft(b) {
    if (b.preview) return true
    if (!current(b)) return false
    const next = b.parts.reduce((text, part) => joinDraft(text, part.text), b.base)
    if (next === b.expected) return true
    const { actions, expected } = b
    if (b.rev != null && typeof actions.insertText === 'function') {
      const prefix = b.base.trim() ? b.base.length : 0
      const span = { start: prefix - b.offset, end: expected.length - b.offset, draftRev: b.rev }
      if (!actions.insertText(next.slice(prefix), span)) return false
    } else {
      if (b.offset || typeof actions.setDraft !== 'function') return false
      // Older bridges expose only setDraft. Accept a still-unpublished snapshot
      // for another write, never as proof that a delayed send is safe.
      b.staleInput = bridge.inputSnapshot
      b.staleDraft = draft()
      actions.setDraft(next)
      if (draft() === next) b.staleInput = null
    }
    b.expected = next
    b.rev = revision()
    return true
  }

  function settle(b) {
    if (b !== batch || b.tap || b.queued || b.parts.some(part => !part.done)) return
    const send = b.send
    if (!current(b)) return drop()
    if (!send) {
      // The next press may arrive in the same SSE burst, before useInput has
      // published this write. Carry the known suffix until React catches up.
      if (bridge.inputSnapshot.draftRev < b.rev) {
        b.base = b.expected
        b.parts = []
      } else drop()
      return
    }
    if (releaseTimer !== null) return
    if (!b.expected.trim()) {
      drop()
      showToast(translate('tvRemote.hud.emptyDraft', '输入框为空'))
      return
    }
    b.queued = true
    const timer = scheduleSubmit(() => {
      if (b !== batch || b.send !== send) return
      submitTimer = null
      b.queued = false
      if (b.tap || b.parts.some(part => !part.done)) return
      const safe = current(b) && (draft() === b.expected || (send.legacy && b.rev == null))
      drop()
      if (safe) performSubmit(b.actions, b.sessionId, send.gesture || 'enter')
    })
    if (b === batch && b.queued) submitTimer = timer ?? null
  }

  function release(b, part, msg) {
    cancelSend()
    part.released = true
    part.mode = msg.voiceMode ?? part.mode
    if (b.preview) return
    if (msg.releaseAction === 'send' && msg.voiceId == null && !part.mode) {
      b.send = { legacy: true }
    } else if (part.mode === 'mode2' || (!part.mode && (msg.state === 'finalizing' || msg.releaseAction === 'mode2-delay'))) {
      // Older hosts only announce the mode on final. Start the same clock,
      // but don't authorize a send until that final confirms mode 2.
      b.send = { part, provisional: !part.mode && msg.state === 'finalizing' }
      releaseTimer = setTimer(() => {
        if (b !== batch || b.send?.part !== part) return
        releaseTimer = null
        settle(b)
      }, Number(msg.sendDelayMs) || SEND_DELAY)
    }
  }

  function doubleTap(msg) {
    // A tagged second press must belong to this composer's first press. In
    // particular, switching away and back must not turn it into a fresh send.
    if (msg.voiceId != null && msg.voiceId !== batch?.tap?.id) return
    if (!batch) begin() // legacy untagged double-tap on an existing draft
    const b = batch
    const keep = msg.voiceMode === 'mode2' || b.tap?.mode === 'mode2' || (b.send?.part && !b.send.provisional)
    clearTap()
    cancelSend()
    if (b.preview || preview()) {
      showToast(translate('tvRemote.hud.doubleTapSendPreview', '仅预览，未发送'))
    } else if (keep) {
      showToast(translate('tvRemote.hud.mode2Kept', '已保留在输入框，继续长按可接着输入'))
    } else {
      b.send = { explicit: true }
    }
    settle(b)
  }

  function handle(msg) {
    if (disposed) return
    if (msg.type === 'action' && msg.action === 'voice.doubleTap') return doubleTap(msg)
    if (msg.type !== 'voice') return
    const { state, voiceId: id } = msg
    if (state === 'recording') {
      if (batch && !current(batch)) reset()
      if (!batch) begin()
      if (batch.parts.some(part => !part.released || (id != null && id === part.id))) return
      clearTap()
      const b = batch
      b.parts.push({ id, mode: msg.voiceMode, text: '', released: false, done: false })
      if (getState().voice.state !== 'recording') {
        clearHudTimer()
        hudTimer = setTimer(() => {
          hudTimer = null
          if (!disposed && b === batch && b.parts.some(p => !p.released && !p.done)) {
            patch({ voice: { ...idle(), state: 'recording', autoSend: !b.preview && msg.voiceMode === 'mode2' } })
          }
        }, 180)
      }
      return
    }
    const b = batch
    const part = b?.parts.find(p => p.id === id && ((state === 'cancelled' && id != null) ||
      (!p.done && (!p.released || state === 'polishing' || state === 'final' || state === 'error' || state === 'unprepared'))))
    if (!part) {
      if (!b && id == null && (state === 'error' || state === 'unprepared')) {
        patch({ voice: { ...idle(), state, error: String(msg.error || '') } })
      }
      return
    }
    if (!b.preview && !current(b)) return reset()
    if (state === 'level') {
      if (getState().voice.state === 'recording') {
        patch({ voice: { ...getState().voice, level: Number(msg.level) || 0 } })
      }
      return
    }
    if (state === 'partial') {
      part.text = String(msg.text || '').trim()
      if (!renderDraft(b)) return reset()
      if (part.text) {
        clearHudTimer()
        patch({ voice: { ...getState().voice, state: 'recording', autoSend: !b.preview && part.mode === 'mode2', text: part.text } })
      } else if (getState().voice.state === 'recording') {
        patch({ voice: { ...getState().voice, text: '' } })
      }
      return
    }
    if (state === 'finalizing') {
      clearHudTimer()
      release(b, part, msg)
      patch({ voice: { ...getState().voice, state } })
      return
    }
    if (state === 'polishing') {
      part.text = String(msg.text || '').trim()
      if (!renderDraft(b)) return reset()
      patch({ voice: { ...getState().voice, state: 'finalizing', text: part.text } })
      return
    }
    if (state === 'cancelled') {
      clearHudTimer()
      if (b.send?.part === part) cancelSend()
      b.parts.splice(b.parts.indexOf(part), 1)
      b.tap = part
      // A first tap started within the release window suspends submission
      // until its own double-click window closes, even if ASR finishes now.
      tapTimer = setTimer(() => {
        if (b !== batch || b.tap !== part) return
        tapTimer = null
        b.tap = null
        settle(b)
      }, (Number(msg.doubleClickMs) || 320) + 50)
    } else if (state === 'final' || state === 'error' || state === 'unprepared') {
      clearHudTimer()
      if (!part.released) release(b, part, msg)
      else if (b.send?.part === part && b.send.provisional) {
        if (msg.voiceMode === 'mode2' || msg.releaseAction === 'mode2-delay') b.send.provisional = false
        else release(b, part, msg)
      }
      part.done = true
      part.text = state === 'final' ? String(msg.text || '').trim() : ''
      if (!part.text) cancelSend()
      if (state === 'final' && (!part.text || b.preview)) {
        showToast(part.text || (Number(msg.audioPackets) === 0
          ? translate('tvRemote.hud.noAudio', '未收到遥控器麦克风音频包')
          : translate('tvRemote.hud.noSpeech', '未识别到有效语音')))
      }
    } else return
    if (!renderDraft(b)) return reset()
    const active = b.parts.findLast(p => !p.done)
    const voice = idle()
    if (active) {
      voice.state = active.released ? 'finalizing' : 'recording'
      voice.text = active.text
    } else if (state === 'error' || state === 'unprepared') {
      voice.state = state
      voice.error = String(msg.error || '')
    }
    patch({ voice, pendingSend: Boolean(b.send?.part && !b.send.provisional) })
    settle(b)
  }

  function hasPendingParts() {
    return Boolean(batch && current(batch) && batch.parts.some(p => !p.done))
  }

  function submitWhenReady(gesture = 'enter') {
    if (disposed || preview() || !foreground()) return false
    if (batch && current(batch) && (batch.tap || batch.parts.some(p => !p.done))) {
      clearTap()
      cancelSend()
      batch.send = { explicit: true, gesture }
      patch({ pendingSend: true })
      settle(batch)
      return true
    }
    const hasContent = Boolean(draft().trim()) || hasDraftAttachments()
    if (!hasContent || !canPerformSubmit(bridge.inputActions, bridge.sessionId)) return false
    const actions = bridge.inputActions
    const sid = bridge.sessionId
    drop()
    return performSubmit(actions, sid, gesture)
  }

  return { handle, reset, hasPendingParts, submitWhenReady, dispose() { disposed = true; drop() } }
}
