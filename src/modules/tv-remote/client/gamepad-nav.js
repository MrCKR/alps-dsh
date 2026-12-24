// 3-zone macro focus navigation ('center', 'left', 'rightbar') + priority native popup/modal trap
// for DSH 0.3.0-rc.3. Keeps focus steady on the composer in 'center' so D-pad ↑/↓ pages chat cleanly,
// ← enters the native workspace/session tree, → enters the right sidebar, and open native popups
// (commandUi pickers such as /rewind, menus, listboxes, modal dialogs) capture D-pad and OK.

const MODAL_SELECTOR = '[role="dialog"], [aria-modal="true"]'
const MENU_SELECTOR = '[role="menu"], [role="listbox"]'
const POPUP_INTERACTIVE_SELECTOR = [
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  'button',
  '[role="button"]',
  'a[href]',
  'summary',
  'input:not([type="hidden"])',
  'select',
  'textarea',
].join(', ')
const HIDDEN_ANCESTOR = [
  '[hidden]',
  '[inert]',
  '[aria-hidden="true"]',
  '[aria-disabled="true"]',
  '[data-unavailable]',
  '[data-turn-process-hidden]',
  '[data-approval-key]',
  '[data-question-key]',
  '.tvr-hud-layer',
  '.tvr-settings',
  '.tvr-diagram-modal',
].join(', ')

const attr = (el, key) => el?.getAttribute?.(key) ?? null
const all = (root, selector) => Array.from(root?.querySelectorAll?.(selector) ?? [])
const rectOf = el => el?.getBoundingClientRect?.() ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
const isComposerCard = el => Boolean(el?.hasAttribute?.('data-composer-card'))
const hasChildren = (parent, child) => Boolean(parent && child && parent !== child && parent.contains?.(child))

function rectMetrics(box) {
  const width = Number(box?.width) || 0
  const height = Number(box?.height) || 0
  const left = Number(box?.left) || 0
  const top = Number(box?.top) || 0
  const right = Number.isFinite(box?.right) ? box.right : left + width
  const bottom = Number.isFinite(box?.bottom) ? box.bottom : top + height
  return { left, top, right, bottom, width, height, cx: (left + right) / 2, cy: (top + bottom) / 2 }
}

function isNativeElement(el, win) {
  return Boolean(
    (typeof Element !== 'undefined' && el instanceof Element) ||
    (win?.Element && el instanceof win.Element),
  )
}

function scrollElementBy(el, delta, win) {
  if (!el || !Number.isFinite(delta) || delta === 0) return 0
  const before = Number(el.scrollTop) || 0
  if (isNativeElement(el, win)) {
    el.scrollTop = before + delta
  } else {
    const max = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))
    el.scrollTop = Math.max(0, Math.min(max, before + delta))
  }
  return (Number(el.scrollTop) || 0) - before
}

export function createGamepadNavigator({
  ctx, doc, win, getSessionId, getWorkspaceId,
  onZone, mark, clearMark, canSubmitComposer, onSubmitComposer, onOpenSession,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  let focused = null
  let focusedKind = 'composer'
  let zone = 'center'
  let leftEntryMode = 'explicit'
  let lastLeftRowKey = null
  let disposed = false
  let holdTimer = null
  let holdRafId = null
  let holdOwner = null
  const scrollAnims = new Map()
  let syncTimer = null
  let retryTimer = null
  let revealTimer = null
  let activePopupEl = null
  let popupUserMoved = false
  let observer = null
  let observedPopup = null
  let attachedPopup = null
  let unsubPopup = null
  const openerStack = []

  const hasDom = () => Boolean(doc?.querySelectorAll)

  function prefersReducedMotion() {
    try {
      return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
    } catch {
      return false
    }
  }

  function canAnimateScroll(el) {
    return !disposed && isNativeElement(el, win) &&
      typeof win?.requestAnimationFrame === 'function' &&
      typeof win?.cancelAnimationFrame === 'function' &&
      !prefersReducedMotion()
  }

  function notifyReaderIntent(el) {
    if (!el || !isNativeElement(el, win)) return
    const Evt = win?.Event ?? globalThis.Event
    if (typeof Evt !== 'function') return
    try { el.dispatchEvent?.(new Evt('beforematch')) } catch {}
  }

  function stopScrollAnim(el) {
    const anim = scrollAnims.get(el)
    if (!anim) return
    if (anim.rafId != null) {
      try { win?.cancelAnimationFrame?.(anim.rafId) } catch {}
    }
    scrollAnims.delete(el)
  }

  function stopAllScrollAnims() {
    for (const el of [...scrollAnims.keys()]) stopScrollAnim(el)
  }

  function currentTargetTop(el) {
    const anim = scrollAnims.get(el)
    return anim ? anim.targetTop : (Number(el?.scrollTop) || 0)
  }

  function nowMs() {
    return win?.performance?.now?.() ?? globalThis.performance?.now?.() ?? Date.now()
  }

  function scrollByDelta(el, delta) {
    if (!el) return false
    scrollElementBy(el, delta, win)
    return true
  }

  function scrollToEdge(el, edge) {
    if (!el) return false
    const max = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))
    if (edge === 'top') el.scrollTop = 0
    else el.scrollTop = isNativeElement(el, win) ? Math.max(Number(el.scrollHeight) || 0, max + 2) : max
    return true
  }

  function smoothScrollTo(el, targetTop, { tauMs = 42, edge = null } = {}) {
    if (!el) return false
    notifyReaderIntent(el)
    const max = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))
    const clamped = edge === 'top' ? 0 : edge === 'bottom' ? max : Math.max(0, Math.min(max, targetTop))
    if (!canAnimateScroll(el)) {
      stopScrollAnim(el)
      if (edge === 'top' || edge === 'bottom') return scrollToEdge(el, edge)
      el.scrollTop = clamped
      return true
    }
    const cur = Number(el.scrollTop) || 0
    const diff = clamped - cur
    if (Math.abs(diff) <= 1 && edge !== 'bottom') {
      stopScrollAnim(el)
      el.scrollTop = clamped
      return true
    }
    const kick = Math.sign(diff) * Math.max(1, Math.min(Math.abs(diff), Math.abs(diff) * 0.18))
    el.scrollTop = cur + kick
    const existing = scrollAnims.get(el)
    if (existing) {
      existing.targetTop = clamped
      existing.tauMs = tauMs
      existing.edge = edge
      existing.lastTs = nowMs()
      return true
    }
    const anim = { targetTop: clamped, tauMs, edge, lastTs: nowMs(), rafId: null }
    scrollAnims.set(el, anim)
    const step = ts => {
      if (disposed || scrollAnims.get(el) !== anim) return
      anim.rafId = null
      const frameTs = Number.isFinite(ts) ? ts : nowMs()
      const dt = Math.max(4, Math.min(48, frameTs - anim.lastTs))
      anim.lastTs = frameTs
      const liveMax = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))
      const goal = anim.edge === 'bottom' ? liveMax : Math.max(0, Math.min(liveMax, anim.targetTop))
      const nowTop = Number(el.scrollTop) || 0
      const rem = goal - nowTop
      if (Math.abs(rem) <= 1) {
        if (anim.edge === 'top' || anim.edge === 'bottom') scrollToEdge(el, anim.edge)
        else el.scrollTop = goal
        scrollAnims.delete(el)
        return
      }
      const alpha = 1 - Math.exp(-dt / anim.tauMs)
      const next = nowTop + rem * alpha
      el.scrollTop = Math.abs(goal - next) <= 0.8 ? goal : next
      const actual = Number(el.scrollTop) || 0
      if (Math.abs(actual - nowTop) < 0.25 && Math.abs(goal - nowTop) > 1) {
        scrollAnims.delete(el)
        return
      }
      if (Math.abs(goal - actual) <= 1) {
        if (anim.edge === 'top' || anim.edge === 'bottom') scrollToEdge(el, anim.edge)
        else el.scrollTop = goal
        scrollAnims.delete(el)
        return
      }
      anim.rafId = win.requestAnimationFrame(step)
    }
    anim.rafId = win.requestAnimationFrame(step)
    return true
  }

  function smoothScrollBy(el, delta, { tauMs = 42 } = {}) {
    if (!el || !Number.isFinite(delta) || delta === 0) return false
    if (!canAnimateScroll(el)) {
      notifyReaderIntent(el)
      return scrollByDelta(el, delta)
    }
    const cur = Number(el.scrollTop) || 0
    const existing = scrollAnims.get(el)
    const base = existing && Math.sign(existing.targetTop - cur) === Math.sign(delta) ? existing.targetTop : cur
    return smoothScrollTo(el, base + delta, { tauMs })
  }

  function clearSyncTimer() {
    if (syncTimer !== null) clearTimer(syncTimer)
    syncTimer = null
  }

  function clearRetryTimer() {
    if (retryTimer !== null) clearTimer(retryTimer)
    retryTimer = null
  }

  function clearRevealTimer() {
    if (revealTimer !== null) clearTimer(revealTimer)
    revealTimer = null
  }

  function stopHold(pressId) {
    if (!holdOwner) return false
    if (pressId != null && holdOwner.pressId !== pressId) return false
    if (holdTimer !== null) clearTimer(holdTimer)
    holdTimer = null
    if (holdRafId !== null) {
      try { win?.cancelAnimationFrame?.(holdRafId) } catch {}
      holdRafId = null
    }
    holdOwner = null
    return true
  }

  function disconnectObserver() {
    if (observer) {
      try { observer.disconnect() } catch {}
      observer = null
      observedPopup = null
    }
  }

  function detachCommandPopup() {
    if (unsubPopup) {
      try { unsubPopup() } catch {}
      unsubPopup = null
    }
    attachedPopup = null
  }

  function setZone(next) {
    if (next && next !== zone) {
      zone = next
      onZone?.(next)
    }
  }

  function setFocus(el, kind = 'action') {
    focused = el ?? null
    focusedKind = kind
    if (focused) {
      if (zone === 'left') {
        const key = attr(focused, 'data-row-key')
        if (key) lastLeftRowKey = key
      }
      mark?.(focused, kind)
    } else {
      clearMark?.()
    }
  }

  function pushOpener(el) {
    if (!el || openerStack.at(-1) === el) return
    openerStack.push(el)
    if (openerStack.length > 8) openerStack.shift()
  }

  function findScrollport(el) {
    if (!el || el.closest?.('[data-composer-seat]')) return null
    let p = el.parentElement
    while (p && p !== doc?.body && p !== doc?.documentElement) {
      if (p.matches?.('[data-sidebar-list-area], [data-conversation-scroll], [data-sidebar-scrollport], [data-question-scroll]')) return p
      if ((p.scrollHeight ?? 0) > (p.clientHeight ?? 0) + 4) {
        const overflow = win?.getComputedStyle?.(p)?.overflowY
        if (['auto', 'scroll', 'overlay'].includes(overflow)) return p
      }
      p = p.parentElement
    }
    return null
  }

  function revealElement(el) {
    if (!el) return
    const listArea = el.closest?.('[data-sidebar-list-area]') ?? null
    const sidebarViewport = el.closest?.('[data-sidebar-scrollport]') ?? null
    if (listArea && sidebarViewport && listArea !== sidebarViewport) {
      const vBox = rectMetrics(rectOf(sidebarViewport))
      const lBox = rectMetrics(rectOf(listArea))
      const eBox = rectMetrics(rectOf(el))
      const visTop = Math.max(vBox.top, lBox.top)
      const visBottom = Math.min(vBox.bottom, lBox.bottom)
      if (eBox.bottom > visBottom - 10) {
        const needed = eBox.bottom - visBottom + 16
        const moved1 = scrollElementBy(sidebarViewport, needed, win)
        if (((Number(sidebarViewport.scrollHeight) || 0) - (Number(sidebarViewport.clientHeight) || 0) - (Number(sidebarViewport.scrollTop) || 0)) < 2) {
          scrollToEdge(sidebarViewport, 'bottom')
        }
        const vBox2 = rectMetrics(rectOf(sidebarViewport))
        const lBox2 = rectMetrics(rectOf(listArea))
        const eBox2 = rectMetrics(rectOf(el))
        const shifted = Math.abs(eBox2.top - eBox.top) > 0.5 || Math.abs(lBox2.top - lBox.top) > 0.5
        const rest = shifted ? (eBox2.bottom - Math.min(vBox2.bottom, lBox2.bottom) + 16) : (needed - moved1)
        if (rest > 0) scrollElementBy(listArea, rest, win)
      } else if (eBox.top < visTop + 10) {
        const needed = eBox.top - visTop - 16
        const moved1 = scrollElementBy(listArea, needed, win)
        const vBox2 = rectMetrics(rectOf(sidebarViewport))
        const lBox2 = rectMetrics(rectOf(listArea))
        const eBox2 = rectMetrics(rectOf(el))
        const shifted = Math.abs(eBox2.top - eBox.top) > 0.5
        const rest = shifted ? (eBox2.top - Math.max(vBox2.top, lBox2.top) - 16) : (needed - moved1)
        if (rest < 0) scrollElementBy(sidebarViewport, rest, win)
      }
      return
    }
    const port = findScrollport(el)
    if (!port) return
    const pBox = rectMetrics(rectOf(port))
    const eBox = rectMetrics(rectOf(el))
    if (eBox.top < pBox.top + 10) {
      const delta = eBox.top - pBox.top - 16
      if (canAnimateScroll(port)) smoothScrollBy(port, delta, { tauMs: 30 })
      else scrollElementBy(port, delta, win)
    } else if (eBox.bottom > pBox.bottom - 10) {
      const delta = eBox.bottom - pBox.bottom + 16
      if (canAnimateScroll(port)) smoothScrollBy(port, delta, { tauMs: 30 })
      else scrollElementBy(port, delta, win)
    }
  }

  function isVisible(el, { ignoreScrollClip = false } = {}) {
    if (!el || !el.isConnected || el.disabled) return false
    if (el.closest?.(HIDDEN_ANCESTOR)) return false
    if (el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false
    if (win?.getComputedStyle) {
      const style = win.getComputedStyle(el)
      if (style?.display === 'none' || style?.visibility === 'hidden') return false
      if (style?.opacity !== undefined && style.opacity !== '' && Number.parseFloat(style.opacity) <= 0.05) return false
    }
    const box = rectMetrics(rectOf(el))
    if (box.width < 6 || box.height < 6) return false
    if (!ignoreScrollClip && win?.innerHeight > 0 && win?.innerWidth > 0) {
      if (box.bottom <= 2 || box.top >= win.innerHeight - 2 || box.right <= 2 || box.left >= win.innerWidth - 2) return false
    }
    if (!ignoreScrollClip) {
      const scroller = findScrollport(el)
      if (scroller) {
        const sBox = rectMetrics(rectOf(scroller))
        if (Math.min(box.bottom, sBox.bottom) - Math.max(box.top, sBox.top) < 6) return false
      }
    }
    return true
  }

  function ensureObserver() {
    if (observer || !hasDom()) return
    const Observer = win?.MutationObserver ?? globalThis.MutationObserver
    if (typeof Observer !== 'function' || !doc.body) return
    try {
      observer = new Observer(() => {
        if (!disposed) schedulePopupSync()
      })
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'aria-selected', 'hidden', 'open'],
      })
      observedPopup = doc.body
    } catch {
      observer = null
      observedPopup = null
    }
  }

  function findMainConversation() {
    if (!hasDom()) return null
    const sid = getSessionId?.()
    const list = all(doc, '[data-conversation-content]').filter(el => attr(el, 'data-conversation-variant') === 'main' && el.isConnected)
    if (sid) {
      const matched = list.find(el => attr(el, 'data-conversation-session') === sid)
      if (matched) return matched
    }
    return list.length === 1 ? list[0] : (list[0] ?? null)
  }

  function findMainConversationScroller() {
    if (!hasDom()) return null
    const mainConv = findMainConversation()
    const scroller = mainConv?.querySelector?.('[data-conversation-scroll]') ?? doc.querySelector?.('[data-conversation-scroll]') ?? null
    return scroller ?? mainConv ?? null
  }

  function resolveColumns() {
    if (!hasDom()) return {}
    const rightbarRoot = doc.querySelector?.('[data-rightbar-col]') ?? doc.querySelector?.('[data-sidebar-right-session][data-sidebar-right-open]') ?? null
    const mainConv = findMainConversation()
    const centerRoot = doc.querySelector?.('[data-global-panel]')?.parentElement ?? mainConv?.parentElement ?? mainConv ?? null
    const frame = doc.querySelector?.('[data-rightbar-col]')?.parentElement ?? null
    const sidebarRoot = (frame
      ? Array.from(frame.children ?? []).find(ch =>
          ch !== rightbarRoot && !ch.contains?.(centerRoot) &&
          !ch.hasAttribute?.('data-sidebar-mask') && !ch.hasAttribute?.('data-shell-bottom') &&
          !ch.hasAttribute?.('data-shell-overlay') && !ch.hasAttribute?.('data-side'))
      : null) ?? doc.querySelector?.('[data-sidebar-col]') ?? doc.querySelector?.('[data-sidebar-scrollport]')?.parentElement ?? null
    return { sidebarRoot, mainConv, centerRoot, rightbarRoot }
  }

  function getComposerCard() {
    if (!hasDom()) return null
    const mainConv = findMainConversation()
    const card = mainConv?.querySelector?.('[data-composer-card]') ?? doc.querySelector?.('[data-composer-card]') ?? null
    return card && isVisible(card) ? card : null
  }

  function getCommandPopup() {
    const sid = getSessionId?.()
    if (!sid) {
      detachCommandPopup()
      return null
    }
    const actx = ctx?.sessions?.scope?.(sid)
    if (!actx) {
      detachCommandPopup()
      return null
    }
    let popup = null
    try {
      popup = ctx?.get?.('commandUi')?.popupFor?.(actx) ?? null
    } catch {
      popup = null
    }
    if (popup !== attachedPopup) {
      detachCommandPopup()
      attachedPopup = popup
      if (typeof popup?.state?.subscribe === 'function') {
        try {
          unsubPopup = popup.state.subscribe(() => {
            if (!disposed) schedulePopupSync()
          })
        } catch {
          unsubPopup = null
        }
      }
    }
    return popup
  }

  function isCommandPopupOpen(popup = getCommandPopup()) {
    return Boolean(popup?.state?.getSnapshot?.()?.open)
  }

  function activeModalDialog() {
    if (!hasDom()) return null
    const layers = all(doc, MODAL_SELECTOR).filter(el => !el.closest?.('.tvr-hud-layer') && !el.closest?.('.tvr-settings') && !el.closest?.('.tvr-diagram-modal') && isVisible(el, { ignoreScrollClip: true }))
    return layers.length ? layers[layers.length - 1] : null
  }

  function activeMenuLayer() {
    if (!hasDom()) return null
    const layers = all(doc, MENU_SELECTOR).filter(el => !el.closest?.('.tvr-hud-layer') && !el.closest?.('.tvr-settings') && !el.closest?.('.tvr-diagram-modal') && isVisible(el, { ignoreScrollClip: true }))
    return layers.length ? layers[layers.length - 1] : null
  }

  function activePopupLayer() {
    return activeModalDialog() ?? (isCommandPopupOpen() ? null : activeMenuLayer())
  }

  function hasPopup() {
    return Boolean(activeModalDialog() || isCommandPopupOpen() || activeMenuLayer())
  }

  function collectPopupItems(popup) {
    if (!popup) return []
    const raw = all(popup, POPUP_INTERACTIVE_SELECTOR).filter(el => isVisible(el, { ignoreScrollClip: true }))
    return raw.filter((el, i) => !raw.some((other, j) => i !== j && hasChildren(el, other)))
      .map(el => ({ el, box: rectMetrics(rectOf(el)), kind: attr(el, 'role')?.startsWith('option') ? 'option' : 'action' }))
  }

  function isPrimaryPopupItem(el) {
    return /primary/i.test(String(el?.className || ''))
  }

  function isSelectedPopupItem(el) {
    return attr(el, 'aria-selected') === 'true' || attr(el, 'aria-checked') === 'true' || el?.hasAttribute?.('data-highlighted')
  }

  function pickPreferredPopupItem(items) {
    if (!items.length) return null
    return items.find(i => isSelectedPopupItem(i.el)) ??
      items.find(i => isPrimaryPopupItem(i.el)) ??
      items[0]
  }

  function syncCommandPopupFocus() {
    if (!hasDom()) return false
    const overlay = doc.querySelector?.('[data-composer-overlay]') ?? null
    const selected = all(overlay ?? doc, '[role="option"][aria-selected="true"]').find(el => isVisible(el, { ignoreScrollClip: true }))
    const fallback = selected ??
      all(overlay ?? doc, '[role="option"]').find(el => isVisible(el, { ignoreScrollClip: true })) ??
      (overlay ? all(overlay, '[role="listbox"]').find(el => isVisible(el, { ignoreScrollClip: true })) : null) ??
      (overlay && isVisible(overlay, { ignoreScrollClip: true }) ? overlay : null)
    if (fallback) {
      revealElement(fallback)
      setFocus(fallback, 'option')
      return true
    }
    return false
  }

  function syncPopupFocus() {
    syncTimer = null
    if (disposed || !hasDom()) return
    const modal = activeModalDialog()
    if (modal) {
      if (activePopupEl !== modal) {
        activePopupEl = modal
        popupUserMoved = false
      }
      const items = collectPopupItems(modal)
      const preferred = pickPreferredPopupItem(items)
      const curInside = focused && modal.contains?.(focused) && isVisible(focused, { ignoreScrollClip: true })
      const shouldPromotePrimary = !popupUserMoved && preferred && preferred.el !== focused &&
        (isPrimaryPopupItem(preferred.el) || isSelectedPopupItem(preferred.el))
      if (!curInside || shouldPromotePrimary) {
        if (preferred) setFocus(preferred.el, preferred.kind)
        else setFocus(modal, 'action')
      }
      return
    }
    const cmdPopup = getCommandPopup()
    if (isCommandPopupOpen(cmdPopup)) {
      if (activePopupEl !== 'command-popup') {
        activePopupEl = 'command-popup'
        popupUserMoved = false
      }
      syncCommandPopupFocus()
      return
    }
    const menu = activeMenuLayer()
    if (menu) {
      if (activePopupEl !== menu) {
        activePopupEl = menu
        popupUserMoved = false
      }
      const items = collectPopupItems(menu)
      const preferred = pickPreferredPopupItem(items)
      const curInside = focused && menu.contains?.(focused) && isVisible(focused, { ignoreScrollClip: true })
      if (!curInside && preferred) setFocus(preferred.el, preferred.kind)
      return
    }
    if (activePopupEl !== null) {
      activePopupEl = null
      popupUserMoved = false
      while (openerStack.length) {
        const prev = openerStack.pop()
        if (prev && isVisible(prev)) {
          setFocus(prev, isComposerCard(prev) ? 'composer' : (zone === 'left' ? 'list' : (zone === 'rightbar' ? 'tab' : 'action')))
          return
        }
      }
      if (zone === 'center') enterCenter()
      else if (zone === 'left') enterLeft()
      else if (zone === 'rightbar') enterRightbar()
    }
  }

  function schedulePopupSync() {
    ensureObserver()
    clearSyncTimer()
    syncTimer = setTimer(syncPopupFocus, 32)
  }

  function moveInPopup(popup, dir) {
    const items = collectPopupItems(popup)
    if (!items.length) return true
    popupUserMoved = true
    const idx = items.findIndex(i => i.el === focused)
    if (idx < 0) {
      const target = pickPreferredPopupItem(items) ?? items[0]
      revealElement(target.el)
      setFocus(target.el, target.kind)
      return true
    }
    if (dir === 'up' || dir === 'left') {
      const next = items[(idx - 1 + items.length) % items.length]
      revealElement(next.el)
      setFocus(next.el, next.kind)
    } else {
      const next = items[(idx + 1) % items.length]
      revealElement(next.el)
      setFocus(next.el, next.kind)
    }
    return true
  }

  function collectLeftRows(sidebarRoot) {
    const root = sidebarRoot ?? doc.querySelector?.('[data-sidebar-scrollport]') ?? null
    if (!root) return []
    const treeitems = all(root, '[role="treeitem"], button[data-row-key^="overflow:"]')
      .filter(el => isVisible(el, { ignoreScrollClip: true }))
      .sort((a, b) => rectMetrics(rectOf(a)).top - rectMetrics(rectOf(b)).top)
    if (treeitems.length) return treeitems
    return all(root, 'button, [role="button"], a[href]')
      .filter(el => isVisible(el, { ignoreScrollClip: true }))
      .sort((a, b) => rectMetrics(rectOf(a)).top - rectMetrics(rectOf(b)).top)
  }

  function isSidebarCollapsed() {
    return Boolean(doc?.querySelector?.('[data-sidebar-collapsed]'))
  }

  function expandSidebar() {
    const layout = typeof ctx?.get === 'function' ? ctx.get('layout') : ctx?.layout
    layout?.toggleSidebar?.()
  }

  function findRightbarTabs(rightbarRoot) {
    if (!rightbarRoot) return []
    const dockTabs = all(rightbarRoot, '[data-dockkit-tab]').filter(el => el.closest?.('[data-dockkit-pane]') && isVisible(el, { ignoreScrollClip: true }))
    if (dockTabs.length) return dockTabs
    return all(rightbarRoot, '[role="tab"]').filter(el => isVisible(el, { ignoreScrollClip: true }))
  }

  function findRightbarScroller() {
    const { rightbarRoot } = resolveColumns()
    if (!rightbarRoot) return null
    const activeId = ctx?.sidebarRight?.active?.()?.id
    const bodies = all(rightbarRoot, 'div[data-sidebar-right-tab]').filter(el => isVisible(el, { ignoreScrollClip: true }))
    const activeBody = (activeId ? bodies.find(el => attr(el, 'data-sidebar-right-tab') === activeId) : null) ?? bodies[0] ?? rightbarRoot
    const content = activeBody?.querySelector?.('[data-textpreview-body]') ?? activeBody
    let best = null
    let area = 0
    for (const el of [content, ...all(content, '*')]) {
      if (!el || (Number(el.scrollHeight) || 0) <= (Number(el.clientHeight) || 0) + 4) continue
      const a = (Number(el.clientWidth) || 1) * (Number(el.clientHeight) || 1)
      if (a <= area || !isVisible(el, { ignoreScrollClip: true })) continue
      const ov = win?.getComputedStyle?.(el)?.overflowY
      if (ov && !['auto', 'scroll', 'overlay'].includes(ov)) continue
      area = a
      best = el
    }
    if (best) return best
    if ((Number(rightbarRoot.scrollHeight) || 0) > (Number(rightbarRoot.clientHeight) || 0) + 4) return rightbarRoot
    return null
  }

  function startHold(action, msg, tickFn) {
    const pressId = msg?.pressId
    if (!Number.isSafeInteger(pressId)) {
      tickFn()
      return true
    }
    stopHold()
    const owner = { pressId, action }
    holdOwner = owner
    tickFn()
    const interval = action.startsWith('context.scroll') && zone === 'left' ? 115 : 60
    const step = () => {
      if (disposed || holdOwner !== owner) return
      holdTimer = null
      if (!tickFn()) {
        stopHold(pressId)
        return
      }
      holdTimer = setTimer(step, interval)
    }
    holdTimer = setTimer(step, interval)
    return true
  }

  function startLeftHold(action, msg, delta) {
    const pressId = msg?.pressId
    if (!Number.isSafeInteger(pressId)) return stepLeft(delta) || true
    stopHold()
    const owner = { pressId, action }
    holdOwner = owner
    stepLeft(delta)
    let ticks = 0
    const step = () => {
      if (disposed || holdOwner !== owner) return
      holdTimer = null
      if (!stepLeft(delta)) {
        stopHold(pressId)
        return
      }
      ticks += 1
      holdTimer = setTimer(step, Math.max(64, 92 - ticks * 5))
    }
    holdTimer = setTimer(step, 92)
    return true
  }

  function visibleReadingHeight(el) {
    const rawH = Number(el?.clientHeight) || 480
    if (!el) return rawH
    const sBox = rectMetrics(rectOf(el))
    if (sBox.height <= 0) return rawH
    const mainConv = findMainConversation()
    const seat = mainConv?.querySelector?.('[data-composer-seat]') ?? doc?.querySelector?.('[data-composer-seat]') ?? null
    if (seat && isVisible(seat, { ignoreScrollClip: true })) {
      const seatBox = rectMetrics(rectOf(seat))
      if (seatBox.top > sBox.top + 80 && seatBox.top < sBox.bottom) {
        return Math.max(160, seatBox.top - sBox.top)
      }
    }
    return rawH
  }

  function startContinuousScroll(getScroller, dir, action, msg) {
    const el = getScroller()
    if (!el) return false
    stopScrollAnim(el)
    notifyReaderIntent(el)
    const pressId = msg?.pressId
    if (!Number.isSafeInteger(pressId)) {
      return smoothScrollBy(el, dir * 120)
    }
    if (!canAnimateScroll(el)) {
      let speed = 1
      return startHold(action, msg, () => {
        const scroller = getScroller()
        if (!scroller) return false
        const prev = Number(scroller.scrollTop) || 0
        scrollByDelta(scroller, dir * Math.round(90 * speed))
        speed = Math.min(2.8, speed + 0.14)
        return scroller.scrollTop !== prev
      })
    }
    stopHold()
    const owner = { pressId, action }
    holdOwner = owner
    scrollElementBy(el, dir * 14, win)
    const startTs = nowMs()
    let lastTs = startTs
    let carry = 0
    const frame = ts => {
      if (disposed || holdOwner !== owner) return
      holdRafId = null
      const scroller = getScroller()
      if (!scroller) {
        stopHold(pressId)
        return
      }
      const frameTs = Number.isFinite(ts) ? ts : nowMs()
      const dt = Math.max(4, Math.min(48, frameTs - lastTs))
      lastTs = frameTs
      const heldMs = Math.max(0, frameTs - startTs)
      const ramp = Math.min(1, heldMs / 1350)
      const speed = 560 + (1850 - 560) * ramp * ramp
      const want = dir * speed * (dt / 1000) + carry
      const stepPx = Math.abs(want) >= 1 ? Math.trunc(want) : 0
      if (stepPx !== 0) {
        const moved = scrollElementBy(scroller, stepPx, win)
        carry = want - stepPx
        if (moved === 0) {
          stopHold(pressId)
          return
        }
      } else {
        carry = want
      }
      holdRafId = win.requestAnimationFrame(frame)
    }
    holdRafId = win.requestAnimationFrame(frame)
    return true
  }

  function measureAnchorBox(el) {
    if (!el || !el.isConnected || el.closest?.(HIDDEN_ANCESTOR)) return null
    if (isVisible(el, { ignoreScrollClip: true })) return el
    if (win?.getComputedStyle?.(el)?.display === 'contents') {
      return all(el, '*').find(ch => isVisible(ch, { ignoreScrollClip: true })) ?? null
    }
    return null
  }

  function collectChatAnchors(scroller) {
    const rawTop = Number(scroller?.scrollTop) || 0
    const maxScroll = Math.max(0, (Number(scroller?.scrollHeight) || 0) - (Number(scroller?.clientHeight) || 0))
    const curTop = currentTargetTop(scroller)
    if (!scroller || maxScroll <= 0) return { anchors: [], maxScroll, curTop }
    const outerFlow = all(scroller, '[data-chat-flow]').find(f => !f.parentElement?.closest?.('[data-chat-flow]')) ?? scroller
    const rows = []
    for (const row of all(outerFlow, '[data-chat-flow-kind]')) {
      if (outerFlow !== scroller && row.closest?.('[data-chat-flow]') !== outerFlow) continue
      if (row.closest?.('[data-composer-seat]')) continue
      const boxEl = measureAnchorBox(row)
      if (boxEl) rows.push({ row, boxEl })
    }
    if (!rows.length) return { anchors: [], maxScroll, curTop }
    const sBox = rectMetrics(rectOf(scroller))
    const readH = visibleReadingHeight(scroller)
    const topFor = boxEl => Math.max(0, Math.min(maxScroll, Math.round(rawTop + (rectMetrics(rectOf(boxEl)).top - sBox.top) - 20)))
    const groups = []
    let current = null
    let lastTurnAttr = null
    for (const item of rows) {
      const turnAttr = attr(item.row, 'data-chat-turn')
      const kind = attr(item.row, 'data-chat-flow-kind')
      const startsNew = turnAttr !== null
        ? (!current || turnAttr !== lastTurnAttr)
        : (!current || ['user', 'steering', 'question-reply'].includes(kind))
      if (startsNew) {
        current = []
        groups.push(current)
        lastTurnAttr = turnAttr
      }
      current.push(item)
    }
    const rawAnchors = []
    const splitGap = Math.max(120, readH * 0.36)
    for (const group of groups) {
      const firstBox = group[0].boxEl
      const firstTop = topFor(firstBox)
      rawAnchors.push(firstTop)
      const replyRows = group.filter(item =>
        attr(item.row, 'data-chat-flow-kind') === 'assistant-step' &&
        attr(item.row, 'data-chat-group-part') !== 'reasoning',
      )
      const mainReplyBox = replyRows.at(-1)?.boxEl ?? null
      if (mainReplyBox && mainReplyBox !== firstBox) {
        const replyTop = topFor(mainReplyBox)
        if (replyTop - firstTop > splitGap) rawAnchors.push(replyTop)
      }
    }
    rawAnchors.sort((a, b) => a - b)
    const anchors = []
    for (const pos of rawAnchors) {
      if (!anchors.length || pos - anchors[anchors.length - 1] > 24) anchors.push(pos)
    }
    return { anchors, maxScroll, curTop }
  }

  function stepChatAnchor(dir) {
    const scroller = findMainConversationScroller()
    if (!scroller) return false
    const { anchors, maxScroll, curTop } = collectChatAnchors(scroller)
    if (dir < 0) {
      const target = [...anchors].reverse().find(a => a < curTop - 24)
      if (target !== undefined) return smoothScrollTo(scroller, target, { tauMs: 55 })
      return smoothScrollTo(scroller, 0, { tauMs: 55, edge: 'top' })
    }
    const target = anchors.find(a => a > curTop + 24)
    if (target !== undefined && target < maxScroll - 24) return smoothScrollTo(scroller, target, { tauMs: 55 })
    return smoothScrollTo(scroller, maxScroll, { tauMs: 55, edge: 'bottom' })
  }

  function toggleLatestReplyOrBottom() {
    stopHold()
    clearRetryTimer()
    if (zone !== 'center') return enterCenter(true)
    const composer = getComposerCard()
    if (composer && focused !== composer) setFocus(composer, 'composer')
    const scroller = findMainConversationScroller()
    if (!scroller) return Boolean(composer)
    const { anchors, maxScroll, curTop } = collectChatAnchors(scroller)
    if (maxScroll <= 16) return true
    if (maxScroll - curTop > 48) {
      return smoothScrollTo(scroller, maxScroll, { tauMs: 55, edge: 'bottom' })
    }
    const target = [...anchors].reverse().find(a => a < maxScroll - 48)
    if (target !== undefined) return smoothScrollTo(scroller, target, { tauMs: 55 })
    return smoothScrollTo(scroller, 0, { tauMs: 55, edge: 'top' })
  }

  function enterCenter(scrollToBottom = false) {
    stopHold()
    clearRetryTimer()
    leftEntryMode = 'explicit'
    setZone('center')
    if (!hasDom()) {
      setFocus(null)
      return true
    }
    ensureObserver()
    const composer = getComposerCard()
    if (composer) setFocus(composer, 'composer')
    else setFocus(null)
    const scroller = findMainConversationScroller()
    if (scrollToBottom && scroller) smoothScrollTo(scroller, Math.max(0, (Number(scroller.scrollHeight) || 0) - (Number(scroller.clientHeight) || 0)), { tauMs: 55, edge: 'bottom' })
    return Boolean(composer || scroller)
  }

  function enterLeft(attempt = 0) {
    stopHold()
    clearRetryTimer()
    leftEntryMode = 'explicit'
    if (!hasDom()) {
      setZone('left')
      return true
    }
    ensureObserver()
    if (isSidebarCollapsed()) {
      expandSidebar()
      if (attempt === 0) {
        retryTimer = setTimer(() => { retryTimer = null; enterLeft(1) }, 140)
        return true
      }
    }
    const { sidebarRoot } = resolveColumns()
    const rows = collectLeftRows(sidebarRoot)
    if (!rows.length) {
      if (attempt === 0) {
        retryTimer = setTimer(() => { retryTimer = null; enterLeft(1) }, 140)
        return true
      }
      return false
    }
    const activeSid = getSessionId?.()
    const activeWsId = activeSid ? getWorkspaceId?.(activeSid) : null
    if (activeWsId && (!lastLeftRowKey || lastLeftRowKey === 'session:' + activeSid) && attempt < 2) {
      const wsRow = all(sidebarRoot, '[role="treeitem"]').find(el => attr(el, 'data-row-key') === 'workspace:' + activeWsId)
      if (wsRow && attr(wsRow, 'aria-expanded') === 'false') {
        wsRow.click?.()
        retryTimer = setTimer(() => { retryTimer = null; enterLeft(attempt + 1) }, 45)
        return true
      }
    }
    const target = (lastLeftRowKey ? rows.find(el => attr(el, 'data-row-key') === lastLeftRowKey) : null) ??
      rows.find(el => attr(el, 'role') === 'treeitem' && attr(el, 'aria-selected') === 'true') ??
      rows.find(el => attr(el, 'role') === 'treeitem') ??
      rows[0]
    setZone('left')
    revealElement(target)
    setFocus(target, 'list')
    return true
  }

  function enterRightbar(attempt = 0) {
    stopHold()
    clearRetryTimer()
    leftEntryMode = 'explicit'
    if (!hasDom()) return false
    ensureObserver()
    const bar = ctx?.sidebarRight
    if (bar?.toggleExpanded && !bar.isExpanded?.()) bar.toggleExpanded()
    const { rightbarRoot } = resolveColumns()
    const tabs = findRightbarTabs(rightbarRoot)
    const activeId = bar?.active?.()?.id
    const tab = (activeId ? tabs.find(el => attr(el, 'data-dockkit-tab') === activeId) : null) ??
      tabs.find(el => attr(el, 'aria-selected') === 'true') ??
      tabs[0]
    const target = tab ?? (rightbarRoot && isVisible(rightbarRoot, { ignoreScrollClip: true }) ? rightbarRoot : null)
    if (!target) {
      if (attempt === 0) {
        retryTimer = setTimer(() => { retryTimer = null; enterRightbar(1) }, 140)
        return true
      }
      return false
    }
    setZone('rightbar')
    setFocus(target, tab ? 'tab' : 'action')
    return true
  }

  function cycleRightbarTab(delta, exitOnLeftEdge = true) {
    const { rightbarRoot } = resolveColumns()
    const tabs = findRightbarTabs(rightbarRoot)
    const bar = ctx?.sidebarRight
    const activeId = bar?.active?.()?.id
    let idx = activeId ? tabs.findIndex(el => attr(el, 'data-dockkit-tab') === activeId) : -1
    if (idx < 0) idx = tabs.findIndex(el => attr(el, 'aria-selected') === 'true')
    if (idx < 0) idx = tabs.indexOf(focused)
    if (idx < 0) idx = 0
    if (exitOnLeftEdge && delta < 0 && (tabs.length <= 1 || idx <= 0)) {
      if (bar?.isFullscreen?.()) bar.exitFullscreen?.()
      return enterCenter()
    }
    if (tabs.length > 1) {
      const nextIdx = (idx + delta + tabs.length) % tabs.length
      const nextTab = tabs[nextIdx]
      const tabId = attr(nextTab, 'data-dockkit-tab')
      if (tabId && typeof bar?.focus === 'function') bar.focus(tabId)
      else nextTab.click?.()
      setZone('rightbar')
      setFocus(nextTab, 'tab')
    }
    return true
  }

  function scrollChatToEdge(edge) {
    const scroller = findMainConversationScroller()
    return scrollToEdge(scroller, edge)
  }

  function resolveLeftIndex(rows) {
    let idx = rows.indexOf(focused)
    if (idx < 0 && lastLeftRowKey) idx = rows.findIndex(el => attr(el, 'data-row-key') === lastLeftRowKey)
    if (idx < 0) idx = rows.findIndex(el => attr(el, 'aria-selected') === 'true')
    return idx
  }

  function stepLeft(delta) {
    const { sidebarRoot } = resolveColumns()
    const rows = collectLeftRows(sidebarRoot)
    if (!rows.length) return false
    const idx = resolveLeftIndex(rows)
    const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, idx + delta))
    const target = rows[nextIdx]
    if (idx === 0 && nextIdx === 0 && delta < 0) {
      const sidebarViewport = target.closest?.('[data-sidebar-scrollport]')
      const listArea = target.closest?.('[data-sidebar-list-area]')
      if (sidebarViewport && (Number(sidebarViewport.scrollTop) || 0) > 0 && (Number(listArea?.scrollTop) || 0) <= 1) {
        scrollToEdge(sidebarViewport, 'top')
        return true
      }
    }
    const ahead = rows[nextIdx + (delta < 0 ? -1 : 1)]
    if (ahead && Math.abs(rectMetrics(rectOf(ahead)).top - rectMetrics(rectOf(target)).top) <= 64) {
      revealElement(ahead)
    }
    revealElement(target)
    setFocus(target, 'list')
    return nextIdx !== idx || idx < 0
  }

  function jumpLeftWorkspace(delta) {
    const { sidebarRoot } = resolveColumns()
    const rows = collectLeftRows(sidebarRoot)
    if (!rows.length) return false
    const curIdx = resolveLeftIndex(rows)
    const wsIndices = []
    for (let i = 0; i < rows.length; i++) {
      if ((attr(rows[i], 'data-row-key') || '').startsWith('workspace:')) wsIndices.push(i)
    }
    let nextIdx
    if (wsIndices.length) {
      if (delta < 0) {
        nextIdx = [...wsIndices].reverse().find(i => i < (curIdx < 0 ? rows.length : curIdx)) ?? 0
      } else {
        nextIdx = wsIndices.find(i => i > (curIdx < 0 ? -1 : curIdx)) ?? (rows.length - 1)
      }
    } else {
      nextIdx = delta < 0 ? 0 : rows.length - 1
    }
    revealElement(rows[nextIdx])
    setFocus(rows[nextIdx], 'list')
    return true
  }

  function rememberActiveSession(sessionId) {
    if (sessionId) lastLeftRowKey = 'session:' + sessionId
  }

  function findAncestorWorkspaceIds(wsId) {
    if (!wsId) return []
    const items = ctx?.workspaces?.list?.getSnapshot?.()?.items ?? []
    const targetWs = items.find(w => (w.workspaceId ?? w.id) === wsId)
    if (!targetWs?.path) return []
    const norm = p => {
      const s = String(p).replace(/\\/g, '/').replace(/\/+$/, '')
      return /^[a-z]:/i.test(s) ? s.toLowerCase() : s
    }
    const targetPath = norm(targetWs.path)
    return items
      .map(w => ({ id: w.workspaceId ?? w.id, path: w.path ? norm(w.path) : '' }))
      .filter(w => w.id && w.id !== wsId && w.path && targetPath.startsWith(w.path + '/'))
      .sort((a, b) => a.path.length - b.path.length)
      .map(w => w.id)
  }

  function collectLeftDomRows() {
    if (!hasDom()) return []
    const { sidebarRoot } = resolveColumns()
    const root = sidebarRoot ?? doc.querySelector?.('[data-sidebar-list-area]') ?? doc.querySelector?.('[data-sidebar-scrollport]') ?? null
    if (!root) return []
    const out = []
    for (const el of all(root, '[role="treeitem"], button[data-row-key^="overflow:"]')) {
      const key = attr(el, 'data-row-key') || ''
      if (!key || !isVisible(el, { ignoreScrollClip: true })) continue
      if (key.startsWith('workspace:')) {
        out.push({ kind: 'workspace', id: key.slice('workspace:'.length), el, expanded: attr(el, 'aria-expanded') !== 'false' })
      } else if (key.startsWith('session:')) {
        out.push({ kind: 'session', id: key.slice('session:'.length), el })
      } else if (key.startsWith('overflow:')) {
        out.push({ kind: 'overflow', id: key.slice('overflow:'.length), el })
      }
    }
    return out
  }

  function syncActiveSession(sessionId, workspaceId, { focusRow = false, volumeFollow = false } = {}) {
    if (focusRow) leftEntryMode = volumeFollow ? 'volume' : 'explicit'
    if (sessionId) lastLeftRowKey = 'session:' + sessionId
    else if (workspaceId) lastLeftRowKey = 'workspace:' + workspaceId
    if (!hasDom()) return false

    const attemptSync = (attempt = 0) => {
      clearRevealTimer()
      if (disposed || isSidebarCollapsed()) return
      const { sidebarRoot } = resolveColumns()
      if (!sidebarRoot) {
        if (attempt < 2) revealTimer = setTimer(() => { revealTimer = null; attemptSync(attempt + 1) }, 50)
        return
      }
      const wsId = workspaceId || (sessionId ? getWorkspaceId?.(sessionId) : null)
      const treeitems = all(sidebarRoot, '[role="treeitem"]')
      let clickedCollapsed = false
      for (const ancId of findAncestorWorkspaceIds(wsId)) {
        const ancEl = treeitems.find(el => attr(el, 'data-row-key') === 'workspace:' + ancId)
        if (ancEl && attr(ancEl, 'aria-expanded') === 'false') {
          ancEl.click?.()
          clickedCollapsed = true
        }
      }
      const wsEl = wsId ? treeitems.find(el => attr(el, 'data-row-key') === 'workspace:' + wsId) ?? null : null
      if (wsEl && attr(wsEl, 'aria-expanded') === 'false') {
        wsEl.click?.()
        clickedCollapsed = true
      }
      if (clickedCollapsed && attempt < 3) {
        revealTimer = setTimer(() => { revealTimer = null; attemptSync(attempt + 1) }, 45)
        return
      }
      const sessEl = (sessionId ? treeitems.find(el => attr(el, 'data-row-key') === 'session:' + sessionId) : null) ??
        treeitems.find(el => attr(el, 'aria-selected') === 'true') ??
        null
      if (!sessEl && sessionId && attempt < 3) {
        revealTimer = setTimer(() => { revealTimer = null; attemptSync(attempt + 1) }, 45)
        return
      }
      const row = sessEl ?? wsEl
      if (row) {
        const key = attr(row, 'data-row-key')
        if (key) lastLeftRowKey = key
        if (wsEl && sessEl && Math.abs(rectMetrics(rectOf(sessEl)).top - rectMetrics(rectOf(wsEl)).top) <= 88) {
          revealElement(wsEl)
          revealElement(sessEl)
        } else {
          revealElement(row)
        }
        if (focusRow || zone === 'left') {
          setZone('left')
          setFocus(row, 'list')
        } else if (zone === 'center') {
          const comp = getComposerCard()
          if (comp && focused !== comp) setFocus(comp, 'composer')
        }
      }
    }

    if (isSidebarCollapsed()) {
      if (!focusRow) return false
      expandSidebar()
      setZone('left')
      clearRevealTimer()
      revealTimer = setTimer(() => { revealTimer = null; attemptSync(1) }, 140)
      return true
    }
    if (focusRow) setZone('left')
    attemptSync(0)
    return true
  }

  function activate() {
    if (!hasDom()) return false
    ensureObserver()
    const modal = activeModalDialog()
    if (modal) {
      const items = collectPopupItems(modal)
      if (!focused || !modal.contains?.(focused) || !isVisible(focused, { ignoreScrollClip: true })) {
        const preferred = pickPreferredPopupItem(items)
        if (!preferred) return false
        setFocus(preferred.el, preferred.kind)
      }
      if (!isVisible(focused, { ignoreScrollClip: true })) return false
      pushOpener(focused)
      focused.click?.()
      schedulePopupSync()
      return true
    }
    const cmdPopup = getCommandPopup()
    if (isCommandPopupOpen(cmdPopup)) {
      const s = cmdPopup.state.getSnapshot()
      if (s.confirming !== null) {
        cmdPopup.acknowledge?.(true)
        void cmdPopup.confirm?.()
      } else if (s.status === 'failed') {
        cmdPopup.retry?.()
      } else {
        void cmdPopup.select?.(s.active ?? 0)
      }
      schedulePopupSync()
      return true
    }
    const menu = activeMenuLayer()
    if (menu) {
      const items = collectPopupItems(menu)
      if (!focused || !menu.contains?.(focused) || !isVisible(focused, { ignoreScrollClip: true })) {
        const preferred = pickPreferredPopupItem(items)
        if (!preferred) return false
        setFocus(preferred.el, preferred.kind)
      }
      if (!isVisible(focused, { ignoreScrollClip: true })) return false
      focused.click?.()
      schedulePopupSync()
      return true
    }
    if (zone === 'left') {
      if (!focused || !isVisible(focused, { ignoreScrollClip: true })) {
        if (!enterLeft()) return false
      }
      const rowKey = attr(focused, 'data-row-key') || ''
      if (rowKey.startsWith('overflow:')) {
        const { sidebarRoot } = resolveColumns()
        const prevIdx = Math.max(0, resolveLeftIndex(collectLeftRows(sidebarRoot)))
        focused.click?.()
        clearRetryTimer()
        retryTimer = setTimer(() => {
          retryTimer = null
          if (disposed || zone !== 'left') return
          const rows = collectLeftRows(resolveColumns().sidebarRoot)
          if (!rows.length) return
          const next = rows[Math.min(prevIdx, rows.length - 1)]
          revealElement(next)
          setFocus(next, 'list')
        }, 40)
        return true
      }
      if (rowKey.startsWith('workspace:')) {
        const wasCollapsed = attr(focused, 'aria-expanded') === 'false'
        focused.click?.()
        if (wasCollapsed) {
          clearRevealTimer()
          revealTimer = setTimer(() => {
            revealTimer = null
            if (disposed || zone !== 'left') return
            const rows = collectLeftRows(resolveColumns().sidebarRoot)
            const wsIdx = rows.findIndex(r => attr(r, 'data-row-key') === rowKey)
            if (wsIdx >= 0) {
              revealElement(rows[Math.min(rows.length - 1, wsIdx + 3)])
              revealElement(rows[wsIdx])
            }
          }, 45)
        }
        schedulePopupSync()
        return true
      }
      if (rowKey.startsWith('session:')) {
        const sid = rowKey.slice('session:'.length)
        onOpenSession?.(sid)
        if (typeof focused.click === 'function') focused.click()
        else if (sid && typeof ctx?.uiWorkspace?.openSession === 'function') ctx.uiWorkspace.openSession(sid)
        enterCenter()
        return true
      }
      focused.click?.()
      enterCenter()
      return true
    }
    if (zone === 'rightbar') {
      const bar = ctx?.sidebarRight
      if (!bar?.isFullscreen) return false
      if (bar.isFullscreen()) bar.exitFullscreen?.()
      else bar.enterFullscreen?.()
      return true
    }
    // zone === 'center'
    const composer = getComposerCard()
    if (composer && focused !== composer) setFocus(composer, 'composer')
    if (canSubmitComposer?.()) return Boolean(onSubmitComposer?.('enter'))
    if (composer && (!getSessionId?.() || /WorkspaceTrigger/i.test(String(composer.className || '')))) {
      composer.click?.()
      schedulePopupSync()
      return true
    }
    return false
  }

  function openContextMenu() {
    if (!hasDom()) return false
    if (zone === 'left' && focused && isVisible(focused, { ignoreScrollClip: true })) {
      const rowKey = attr(focused, 'data-row-key') || ''
      if (rowKey.startsWith('workspace:') && ctx?.uiWorkspace?.startSession) {
        onOpenSession?.(null)
        ctx.uiWorkspace.startSession(rowKey.slice('workspace:'.length))
        enterCenter()
        return true
      }
      if (rowKey.startsWith('session:') && ctx?.uiWorkspace?.startSession) {
        const wsId = getWorkspaceId?.(rowKey.slice('session:'.length))
        if (wsId) {
          onOpenSession?.(null)
          ctx.uiWorkspace.startSession(wsId)
          enterCenter()
          return true
        }
      }
    }
    const target = (focused && isVisible(focused, { ignoreScrollClip: true })) ? focused : getComposerCard()
    if (!target) return false
    if (attr(target, 'role') === 'treeitem') {
      const trigger = all(target, '[aria-haspopup="menu"], button').find(el => isVisible(el, { ignoreScrollClip: true }))
      if (trigger) {
        pushOpener(target)
        trigger.click?.()
        schedulePopupSync()
        return true
      }
    }
    const box = rectMetrics(rectOf(target))
    const Ctor = win?.MouseEvent ?? globalThis.MouseEvent
    if (Ctor) {
      target.dispatchEvent?.(new Ctor('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: box.cx, clientY: box.cy,
      }))
    }
    schedulePopupSync()
    return true
  }

  function dismissLayer() {
    if (!hasDom()) {
      if (zone !== 'center') { setZone('center'); setFocus(null); return 'to-center' }
      if (focused) { setFocus(null); return 'cleared-focus' }
      return false
    }
    const modal = activeModalDialog()
    if (modal) {
      const KeyEvt = win?.KeyboardEvent ?? globalThis.KeyboardEvent
      if (KeyEvt) {
        const active = doc.activeElement && modal.contains?.(doc.activeElement) ? doc.activeElement : modal
        active.dispatchEvent?.(new KeyEvt('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        if (active !== modal) {
          modal.dispatchEvent?.(new KeyEvt('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        }
      }
      if (modal.isConnected && isVisible(modal, { ignoreScrollClip: true })) {
        const cancelBtn = all(modal, 'button, [role="button"]').find(el => {
          if (!isVisible(el, { ignoreScrollClip: true })) return false
          const label = String(attr(el, 'aria-label') || el.textContent || '').trim()
          return /^(?:取消|关闭|Cancel|Close)$/i.test(label)
        })
        cancelBtn?.click?.()
      }
      schedulePopupSync()
      return 'popup'
    }
    const cmdPopup = getCommandPopup()
    if (isCommandPopupOpen(cmdPopup)) {
      const s = cmdPopup.state.getSnapshot()
      if (s.confirming !== null) {
        cmdPopup.cancelConfirmation?.()
        schedulePopupSync()
        return 'popup-confirm'
      }
      cmdPopup.dismiss?.({ focusComposer: true })
      activePopupEl = null
      popupUserMoved = false
      enterCenter()
      return 'popup'
    }
    const menu = activeMenuLayer()
    if (menu) {
      const KeyEvt = win?.KeyboardEvent ?? globalThis.KeyboardEvent
      if (KeyEvt) {
        const active = doc.activeElement && menu.contains?.(doc.activeElement) ? doc.activeElement : menu
        active.dispatchEvent?.(new KeyEvt('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        if (active !== menu) {
          menu.dispatchEvent?.(new KeyEvt('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        }
      }
      schedulePopupSync()
      return 'popup'
    }
    if (ctx?.sidebarRight?.isFullscreen?.()) {
      ctx.sidebarRight.exitFullscreen()
      return 'fullscreen'
    }
    if (zone !== 'center') {
      enterCenter()
      return 'to-center'
    }
    return false
  }

  function handle(action, msg = {}) {
    if (disposed || !hasDom()) return false
    ensureObserver()
    if (msg.phase === 'longEnd' && (action === 'context.scrollUp' || action === 'context.scrollDown')) {
      return stopHold(msg.pressId)
    }
    const modal = activeModalDialog()
    if (modal) {
      if (action === 'context.up' || action === 'context.scrollUp' || action === 'context.prevAnchor') return moveInPopup(modal, 'up')
      if (action === 'context.down' || action === 'context.scrollDown' || action === 'context.nextAnchor') return moveInPopup(modal, 'down')
      if (action === 'context.left') return moveInPopup(modal, 'left')
      if (action === 'context.right') return moveInPopup(modal, 'right')
      return false
    }
    const cmdPopup = getCommandPopup()
    if (isCommandPopupOpen(cmdPopup)) {
      if (action === 'context.up' || action === 'context.scrollUp') {
        cmdPopup.move?.(-1)
        syncCommandPopupFocus()
        return true
      }
      if (action === 'context.down' || action === 'context.scrollDown') {
        cmdPopup.move?.(1)
        syncCommandPopupFocus()
        return true
      }
      if (action === 'context.prevAnchor') {
        cmdPopup.highlight?.(0)
        syncCommandPopupFocus()
        return true
      }
      if (action === 'context.nextAnchor') {
        const rendered = all(doc.querySelector?.('[data-composer-overlay]') ?? doc, '[role="option"]').length
        const n = rendered || (cmdPopup.state.getSnapshot()?.options?.length ?? 0)
        if (n > 0) cmdPopup.highlight?.(n - 1)
        syncCommandPopupFocus()
        return true
      }
      if (action === 'context.left' || action === 'context.right') return true
      return false
    }
    const menu = activeMenuLayer()
    if (menu) {
      if (action === 'context.up' || action === 'context.scrollUp' || action === 'context.prevAnchor') return moveInPopup(menu, 'up')
      if (action === 'context.down' || action === 'context.scrollDown' || action === 'context.nextAnchor') return moveInPopup(menu, 'down')
      if (action === 'context.left') return moveInPopup(menu, 'left')
      if (action === 'context.right') return moveInPopup(menu, 'right')
      return false
    }

    if (zone === 'left' && leftEntryMode === 'volume') {
      if ([
        'context.up', 'context.down', 'context.scrollUp', 'context.scrollDown',
        'context.prevAnchor', 'context.nextAnchor',
        'chat.scrollUp', 'chat.scrollDown', 'chat.scrollTop', 'chat.scrollBottom',
      ].includes(action)) {
        enterCenter(false)
      } else if (action === 'context.left') {
        leftEntryMode = 'explicit'
        return true
      }
    }

    if (zone === 'left') {
      switch (action) {
        case 'context.up': return stepLeft(-1) || true
        case 'context.down': return stepLeft(1) || true
        case 'context.scrollUp': return startLeftHold(action, msg, -1)
        case 'context.scrollDown': return startLeftHold(action, msg, 1)
        case 'context.prevAnchor': return jumpLeftWorkspace(-1)
        case 'context.nextAnchor': return jumpLeftWorkspace(1)
        case 'context.left': {
          const rowKey = attr(focused, 'data-row-key') || ''
          if (rowKey.startsWith('workspace:') && attr(focused, 'aria-expanded') === 'true') {
            focused.click?.()
            schedulePopupSync()
            return true
          }
          if (rowKey.startsWith('session:')) {
            const { sidebarRoot } = resolveColumns()
            const rows = collectLeftRows(sidebarRoot)
            const idx = rows.indexOf(focused)
            for (let i = idx - 1; i >= 0; i--) {
              if ((attr(rows[i], 'data-row-key') || '').startsWith('workspace:')) {
                revealElement(rows[i])
                setFocus(rows[i], 'list')
                return true
              }
            }
          }
          return true
        }
        case 'context.right': return enterCenter()
        default: return false
      }
    }

    if (zone === 'rightbar') {
      const scroller = () => findRightbarScroller()
      const stepSize = el => Math.round(Math.max(120, Math.min(320, (Number(el?.clientHeight) || 400) * 0.36)))
      switch (action) {
        case 'context.up': {
          const el = scroller()
          return el ? smoothScrollBy(el, -stepSize(el)) : false
        }
        case 'context.down': {
          const el = scroller()
          return el ? smoothScrollBy(el, stepSize(el)) : false
        }
        case 'context.scrollUp': return startContinuousScroll(scroller, -1, action, msg)
        case 'context.scrollDown': return startContinuousScroll(scroller, 1, action, msg)
        case 'context.prevAnchor': {
          const el = scroller()
          return el ? smoothScrollTo(el, 0, { tauMs: 55, edge: 'top' }) : false
        }
        case 'context.nextAnchor': {
          const el = scroller()
          return el ? smoothScrollTo(el, Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0)), { tauMs: 55, edge: 'bottom' }) : false
        }
        case 'context.right': return cycleRightbarTab(1, false)
        case 'context.left': return cycleRightbarTab(-1, true)
        default: return false
      }
    }

    // zone === 'center' (default): pin focus steadily on composer and page the main chat scroller
    const composer = getComposerCard()
    if (composer && focused !== composer) setFocus(composer, 'composer')
    const chatScroller = () => findMainConversationScroller()
    const chatStep = el => Math.round(Math.max(130, Math.min(340, visibleReadingHeight(el) * 0.36)))
    switch (action) {
      case 'context.up':
      case 'chat.scrollUp': {
        const el = chatScroller()
        return el ? smoothScrollBy(el, -chatStep(el)) : false
      }
      case 'context.down':
      case 'chat.scrollDown': {
        const el = chatScroller()
        return el ? smoothScrollBy(el, chatStep(el)) : false
      }
      case 'context.scrollUp': return startContinuousScroll(chatScroller, -1, action, msg)
      case 'context.scrollDown': return startContinuousScroll(chatScroller, 1, action, msg)
      case 'context.prevAnchor': return stepChatAnchor(-1)
      case 'context.nextAnchor': return stepChatAnchor(1)
      case 'chat.scrollTop': {
        const el = chatScroller()
        return el ? smoothScrollTo(el, 0, { tauMs: 55, edge: 'top' }) : false
      }
      case 'chat.scrollBottom': {
        const el = chatScroller()
        return el ? smoothScrollTo(el, Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0)), { tauMs: 55, edge: 'bottom' }) : false
      }
      case 'context.left': return enterLeft()
      case 'context.right': return enterRightbar()
      default: return false
    }
  }

  function reset() {
    stopHold()
    stopAllScrollAnims()
    clearSyncTimer()
    clearRetryTimer()
    clearRevealTimer()
    disconnectObserver()
    detachCommandPopup()
    openerStack.length = 0
    activePopupEl = null
    popupUserMoved = false
    focused = null
    focusedKind = 'composer'
    zone = 'center'
    leftEntryMode = 'explicit'
    lastLeftRowKey = null
  }

  return {
    hasDom,
    hasPopup,
    getZone: () => zone,
    isComposerCard,
    enterCenter,
    focusComposer: enterCenter,
    enterLeft,
    focusSidebar: enterLeft,
    enterRightbar,
    focusRightbar: enterRightbar,
    cycleRightbarTab,
    scrollChatToEdge,
    toggleLatestReplyOrBottom,
    schedulePopupSync,
    collectLeftDomRows,
    rememberActiveSession,
    syncActiveSession,
    activate,
    openContextMenu,
    dismissLayer,
    handle,
    reset,
    dispose() {
      disposed = true
      reset()
    },
  }
}
