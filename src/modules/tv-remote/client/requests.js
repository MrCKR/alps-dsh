// DSH 0.3.0-rc.3: ui-session owns election; ConversationContent renders the
// elected overlay AND the normal composer in the same seat. Never search the
// document for a button, take the last button, or use a translated substring.
function one(root, selector) {
  const nodes = root?.querySelectorAll?.(selector)
  return nodes?.length === 1 ? nodes[0] : null
}

function named(buttons, name, aria = false) {
  if (!name) return null
  const matches = buttons.filter(el => (aria ? el.getAttribute('aria-label') : el.textContent?.trim()) === name)
  return matches.length === 1 ? matches[0] : null
}

function available(el) {
  if (!el?.isConnected || el.disabled || el.readOnly || el.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [aria-busy="true"]')) return false
  if (el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return false
  const box = el.getBoundingClientRect()
  return box.width > 0 && box.height > 0
}

function exposed(doc, el) {
  if (!available(el)) return false
  const { left, top, width, height } = el.getBoundingClientRect()
  const hit = doc.elementFromPoint?.(left + width / 2, top + height / 2)
  return !!hit && (hit === el || el.contains(hit))
}

function readCard(ctx, root, request) {
  const content = root?.closest?.('[data-conversation-content]')
  if (content?.getAttribute('data-conversation-variant') !== 'main' ||
      content.getAttribute('data-conversation-session') !== request.sessionId) return null
  const seat = one(root, ':scope > [data-composer-seat]')
  const card = one(seat, '[data-approval-key], [data-question-key]')
  if (!available(card) || card.getAttribute(`data-${request.kind}-key`) !== request.key) return null
  const t = ctx.locale?.bind?.(request.kind)
  if (!t) return null

  if (request.kind === 'approval') {
    // ApprovalPanel.tsx: only a PendingApproval has this two-outcome
    // contract. ApplicationApproval.tsx uses a *question* with a session-
    // wide grant even when Remember is unchecked. Never treat it as once.
    if (request.answerable !== true || card.getAttribute('aria-busy') !== 'false') return null
    const detail = one(card, '[data-approval-scroll]')
    const actions = detail?.nextElementSibling
    if (!actions || actions.querySelector('input, [role="checkbox"]')) return null
    const buttons = [...actions.querySelectorAll('button')]
    const allow = named(buttons, t('allowOnce'))
    const reject = named(buttons, t('reject'))
    if (buttons.length !== 2 || !allow || !reject || allow === reject) return null
    return { card, detail, allow, reject }
  }

  // QuestionComposer.tsx: the pager changes the question without submitting;
  // the similarly named footer action can submit. Custom input is controlled.
  if (request.questions.some(q => q.intent?.kind === 'approval' || q.intent?.kind === 'plan-review')) return null
  const state = request.snapshot?.()
  if (state?.closed !== false || !['waterfall', 'rpc'].includes(state.channel)) return null
  if (state.autoReject?.remainingMs <= 0 || (state.countdown?.running && state.countdown.remainingMs <= 0)) return null
  const section = one(card, ':scope > section')
  const title = section?.getAttribute('aria-labelledby')
  const index = request.questions.findIndex((_, i) => title === `question-${request.key}-${i}`)
  const body = one(section, ':scope > [data-question-scroll]')
  const footer = one(section, ':scope > footer')
  if (index < 0 || !body || !footer) return null
  const question = request.questions[index]
  const group = one(body, question.multiSelect ? ':scope > [role="group"]' : ':scope > [role="radiogroup"]')
  const field = one(group, 'textarea')
  if (!available(field)) return null
  const role = question.multiSelect ? 'checkbox' : 'radio'
  const options = [...group.querySelectorAll(`:scope > [data-option-row] > button[role="${role}"]`)]
  if (options.length !== (question.options?.length ?? 0)) return null
  const buttons = [...footer.querySelectorAll('button')]
  return {
    card, body, field, index, options, t,
    prev: named(buttons, t('nav.prev'), true), next: named(buttons, t('nav.next'), true),
    skip: named(buttons, t('action.skip')), submit: named(buttons, t('submit')),
  }
}

function appendAnswer(win, field, text) {
  // React tracks the instance setter. Use the browser's value setter and
  // bubble input so DSH itself updates the draft, selection and wait state.
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')?.set
  if (!setter) return
  const base = field.value
  setter.call(field, base + (base && !/\s$/.test(base) ? ' ' : '') + text)
  field.dispatchEvent(new win.Event('input', { bubbles: true }))
}

function reveal(body, el) {
  const view = body.getBoundingClientRect()
  const box = el.getBoundingClientRect()
  if (box.top < view.top) body.scrollTop += box.top - view.top
  else if (box.bottom > view.bottom) body.scrollTop += box.bottom - view.bottom
}

export function createRequestController({ ctx, doc, win, getSessionId, getRoot, mark, clearMark, onTakeover, onRestore, onHint, showToast, t }) {
  const source = ctx?.uiSession?.pendingInteractions
  const voices = new Map()
  const presses = new Map()
  let current = null
  let paused = false
  let selected = 0
  let page = -1
  let marked = null
  let disposed = false
  let observing = null
  let unsubscribeCard
  let frame
  const observer = win?.MutationObserver ? new win.MutationObserver(refresh) : null
  const focused = () => doc?.hasFocus?.() === true && !doc.hidden
  const isActive = () => !!current && !paused && !disposed

  function elected() {
    const id = getSessionId()
    const req = id && source?.getSnapshot?.()?.get(id)
    if (!req || req.sessionId !== id || !req.key) return null
    if (req.kind === 'approval' && req.answerable === true) return req
    if (req.kind === 'question' && req.review === undefined && req.questions?.length && req.snapshot?.().closed === false) return req
    return null
  }

  function cancelRoute() {
    if (frame !== undefined) win.cancelAnimationFrame(frame)
    frame = undefined
  }

  function reset() {
    cancelRoute()
    presses.clear()
    // Retain only ownership of delayed events, never the old DOM/session.
    for (const id of voices.keys()) voices.set(id, null)
    if (marked) clearMark()
    marked = null
    page = -1
    selected = 0
    observing = null
    observer?.disconnect()
  }

  function suspend() {
    if (!isActive()) return
    paused = true
    reset()
    onRestore()
  }

  function highlight(view) {
    let target
    if (view?.allow) target = selected ? view.reject : view.allow
    else if (view) {
      if (page !== view.index) {
        page = view.index
        selected = Math.max(0, view.options.findIndex(el => el.getAttribute('aria-checked') === 'true'))
      }
      target = view.options[selected] ?? view.field
    }
    if (!available(target)) target = null
    onHint?.(!target ? 'unavailable' : view.allow ? (selected ? 'reject' : 'once') : 'question')
    if (target === marked) return
    if (marked) clearMark()
    marked = target
    if (target) {
      if (view.body) reveal(view.body, target)
      mark(target)
    }
  }

  function readCurrent() {
    if (disposed) return null
    const next = elected()
    if (current !== next) {
      const restore = isActive()
      unsubscribeCard?.()
      reset()
      current = next
      paused = false
      unsubscribeCard = current?.subscribe?.(refresh)
      if (restore) onRestore()
      if (current) onTakeover()
    }
    if (!isActive()) return null
    const root = getRoot()
    // The registry publishes before React mounts/replaces the card. Observe
    // just the composer seat, not token streaming in the conversation.
    const seat = one(root, ':scope > [data-composer-seat]') || root
    if (seat !== observing) {
      observer?.disconnect()
      observing = seat
      if (seat) observer?.observe(seat, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['aria-labelledby', 'aria-busy', 'disabled', 'data-approval-key', 'data-question-key'] })
    }
    const view = focused() ? readCard(ctx, root, current) : null
    for (const [id, target] of voices) {
      if (target && (target.field !== view?.field || target.index !== view.index)) voices.set(id, null)
    }
    highlight(view)
    return view
  }

  // The parent invalidates held keys across takeovers. Also bind each new
  // down to the actual rendered target: publication can precede React commit,
  // or React can reuse the same option element for a different question.
  function refresh(key) {
    const view = readCurrent()
    if (!current || disposed || key?.edge !== 'down' || !Number.isSafeInteger(key.pressId)) return view
    cancelRoute()
    if (key.buttonId && key.dshForeground !== false && focused()) {
      // Dictation may have revealed a custom answer below the options.
      if (key.buttonId === 'select' && view?.body && marked) reveal(view.body, marked)
      presses.set(key.pressId, { button: key.buttonId, card: view?.card, index: view?.index,
        target: marked, paused, visible: exposed(doc, marked) })
      if (presses.size > 32) presses.delete(presses.keys().next().value)
    }
    return view
  }

  function takePress(msg, view, needsTarget) {
    if (msg.physical !== true || msg.repeat) return false
    const ids = msg.phase === 'double' ? [msg.firstPressId, msg.pressId] : [msg.pressId]
    return ids.every(id => {
      const press = presses.get(id)
      presses.delete(id)
      return press && press.button === msg.buttonId && press.paused === paused &&
        press.card === view?.card && press.index === view?.index &&
        (!needsTarget || paused || (press.visible && press.target === marked))
    })
  }

  function click(el) {
    if (exposed(doc, el)) el.click()
  }

  function submit(view, request, destination) {
    // Native Enter on an option runs submitDrafts (including first-missing
    // validation), NOT choose(). A text-only page has no such shortcut.
    if (view.options.length) {
      if (exposed(doc, marked)) marked.dispatchEvent(new win.KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', bubbles: true, cancelable: true,
      }))
      return
    }
    // Walk the native pager to the nearest available batch validator. With
    // no option page at all, check text fields from the beginning in order.
    const firstOption = request.questions.findIndex(q => q.options?.length)
    const goal = destination ?? (firstOption < 0 ? 0 : firstOption)
    if (view.index === goal) {
      if (!view.field.value.trim()) { showToast?.(view.t('error.incomplete')); return }
      if (goal === request.questions.length - 1) { click(view.submit); return }
    }
    const step = view.index > goal ? -1 : 1
    const pager = step > 0 ? view.next : view.prev
    if (!exposed(doc, pager)) return
    pager.click()
    frame = win.requestAnimationFrame(() => {
      frame = undefined
      const next = refresh()
      if (current === request && next?.card === view.card && next.index === view.index + step) {
        submit(next, request, view.index === goal ? goal + 1 : goal)
      }
    })
  }

  function handle(action, msg = {}) {
    if (disposed) return false
    cancelRoute()
    const previous = current
    const view = refresh()
    if (!current) return !!previous && (action.startsWith('context.') || action.startsWith('question.'))
    if (action === 'input.submit' || action === 'voice.doubleTap' || action.startsWith('approval.') || action === 'question.submit') return true
    const confirm = action === 'context.confirm' && msg.buttonId === 'select' && msg.phase === 'short'
    const double = action === 'context.confirmDouble' && msg.buttonId === 'select' && msg.phase === 'double'
    if (paused && !confirm && !double) return action.startsWith('question.')
    if (!action.startsWith('context.') && !action.startsWith('question.')) {
      return !['session.prev', 'session.next', 'workspace.prev', 'workspace.next', 'app.summon'].includes(action)
    }
    if (!focused() || previous !== current) return true
    if (!view && !paused && (confirm || double)) showToast?.(t?.('tvRemote.hud.failed'))
    if (!takePress(msg, view, confirm || double || action === 'question.toggle')) return true
    if (paused) {
      paused = false
      onTakeover()
      refresh()
      return true
    }
    if (action === 'context.back') { suspend(); return true }
    if (!view || (!double && msg.phase !== 'short')) return true

    if (view.allow) {
      if (action === 'context.left' || action === 'context.right') {
        selected = action === 'context.left' ? 1 : 0
        highlight(view)
      } else if (action === 'context.up' || action === 'context.down') {
        view.detail.scrollTop += action === 'context.up' ? -180 : 180
      } else if (confirm) click(marked)
    } else if (action === 'context.up' || action === 'context.down') {
      const count = view.options.length
      if (count) selected = (selected + (action === 'context.up' ? -1 : 1) + count) % count
      highlight(view)
    } else if (action === 'context.left' || action === 'question.prev') click(view.prev)
    else if (action === 'context.right' || action === 'question.next') click(view.next)
    else if (confirm || action === 'question.toggle') click(view.options[selected])
    else if (double) submit(view, current)
    // Native Skip on the last page submits immediately. Never use it there.
    else if (action === 'question.skip' && view.index < current.questions.length - 1) click(view.skip)
    return true
  }

  function handleVoice(msg) {
    if (disposed) return false
    const id = msg.voiceId
    if (msg.action === 'voice.doubleTap') return !!current || voices.has(id)
    if (msg.state === 'recording') {
      cancelRoute()
      const view = refresh()
      if (!current) return false
      if (msg.physical === true && Number.isSafeInteger(id)) {
        if (view?.field) reveal(view.body, view.field)
        voices.set(id, exposed(doc, view?.field) ? { field: view.field, index: view.index } : null)
        if (voices.size > 32) voices.delete(voices.keys().next().value)
      }
      return true
    }
    if (!voices.has(id)) return !!current
    const target = voices.get(id)
    if (['cancelled', 'error', 'unprepared', 'final'].includes(msg.state)) voices.delete(id)
    // Partial hypotheses must not clear native single-select drafts. Commit
    // only final speech, and only into the very field where recording began.
    const text = msg.state === 'final' && typeof msg.text === 'string' && msg.text.trim()
    if (target && text && msg.physical === true) {
      const view = refresh()
      if (view?.field === target.field && view.index === target.index && exposed(doc, view.field)) appendAnswer(win, view.field, text)
    }
    return true
  }

  const unsubscribe = source?.subscribe?.(refresh)
  return {
    refresh, handle, handleVoice, isActive, suspend,
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe?.()
      unsubscribeCard?.()
      reset()
      current = null
      voices.clear()
    },
  }
}
