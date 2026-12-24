// DSH 0.3.0-rc.3 adapter. ConversationContent owns the scrollport (including
// the sticky composer); ChatNodeSeat owns the flow/node keys. Never fall back
// to an arbitrary scrollport: embedded and retained views can coexist.
const FLOW = '[data-chat-flow]'
const ROW = '[data-chat-flow-kind]'
const SCROLL = '[data-conversation-scroll]'
const BLOCKED = '[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [disabled], [data-unavailable], [data-turn-process-hidden], [data-turn-process-inline], [data-approval-key], [data-question-key], [data-text-interaction-surface], [role="dialog"], [contenteditable="true"]'
const CONTROL = 'button, [role="button"], a[href], summary'
const POINTS = `${ROW}, h1, h2, h3, h4, h5, h6, ${CONTROL}, img, pre, [data-code-block-content]`
const attr = (el, key) => el?.getAttribute(key)
const all = (el, selector) => Array.from(el?.querySelectorAll?.(selector) ?? [])
const rect = el => el.getBoundingClientRect()

function visible(el) {
  if (!el || !el.isConnected || el.disabled || el.closest(BLOCKED)) return false
  if (el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false
  const box = rect(el)
  return box.width > 0 && box.height > 0
}

function conversation(doc, sid) {
  if (!sid) return null
  const roots = all(doc, SCROLL).filter(el => {
    const view = el.closest('[data-conversation-content]')
    return attr(view, 'data-conversation-variant') === 'main' && attr(view, 'data-conversation-session') === sid && visible(el)
  })
  return roots.length === 1 ? roots[0] : null
}

function readingBox(root) {
  const { top, bottom } = rect(root)
  const seat = Array.from(root.children).find(el => el.hasAttribute('data-composer-seat'))
  const end = visible(seat) ? Math.min(bottom, rect(seat).top) : bottom
  return { top, bottom: end, height: Math.max(0, end - top) }
}

function reachable(doc, root, el) {
  if (doc.hidden || doc.hasFocus?.() === false) return false
  const box = rect(el), view = readingBox(root)
  if (box.top >= view.bottom || box.bottom <= view.top) return false
  if (!doc.elementFromPoint) return true
  const x = box.left + box.width / 2
  const y = (Math.max(box.top, view.top) + Math.min(box.bottom, view.bottom)) / 2
  return el.contains(doc.elementFromPoint(x, y))
}

// The rc.3 flow is a flex column, but a slot wrapper may use display:contents.
// A boxless anchor borrows a painted descendant only for HUD/geometry, never
// as an alternate activation target.
function anchorBox(el) {
  if (visible(el)) return el
  if (el.ownerDocument?.defaultView?.getComputedStyle(el).display !== 'contents') return null
  return all(el, '*').find(visible)
}

// A file link is often a real button, not an anchor. Only the built-in
// PresentedFileCard and settled MarkdownFileLink/mention expose a path title.
function fileTitle(el) {
  if (el.tagName !== 'BUTTON' || !attr(el, 'title')) return null
  if (el.closest('[data-presented-file]')?.firstElementChild === el || (el.closest('[data-text-interaction-source]') &&
      attr(el, 'tabindex') === '0' && el.firstElementChild?.tagName === 'svg')) return attr(el, 'title')
  return null
}

function collect(root) {
  // Expanded tool groups also have data-chat-flow; only the outer transcript
  // supplies the navigation sequence. A nested flow must not disable it.
  const flows = all(root, FLOW).filter(el => el.closest(SCROLL) === root && !el.parentElement?.closest(FLOW) && anchorBox(el))
  if (flows.length !== 1) return []
  const minDepth = new Map()
  const points = []
  const indexes = new Map()
  for (const el of all(flows[0], POINTS)) {
    if (el.closest(FLOW) !== flows[0] || el.closest('[data-composer-seat]')) continue
    const row = el.closest(ROW)
    const type = attr(row, 'data-chat-flow-kind')
    const reply = type === 'assistant-step' && attr(row, 'data-chat-group-part') !== 'reasoning'
    let depth, link, signature, box = el
    if (el === row) {
      if (!reply && !['user', 'steering', 'question-reply'].includes(type)) continue
      box = anchorBox(el)
    } else if (/^H[1-6]$/.test(el.tagName)) {
      if (!reply || el.closest('[data-markdown-variant="compact"], [data-turn-process-inline]')) continue
      box = anchorBox(el)
      if (!box) continue
      depth = Number(el.tagName[1])
      minDepth.set(row, Math.min(minDepth.get(row) ?? 7, depth))
    } else {
      // An image inside a link or a pre inside CodeBlock is one stop, not two.
      if (el.parentElement?.closest(`${CONTROL}, [data-code-block-content]`) || !visible(el)) continue
      if (attr(el, 'aria-busy') === 'true' || (el.tagName === 'BUTTON' && el.form && el.type !== 'button')) continue
      const img = el.tagName === 'IMG' ? el : el.querySelector('img')
      const href = attr(el, 'href')
      const path = fileTitle(el)
      link = !!(href || path || img || el.closest('[data-changed-files]'))
      signature = JSON.stringify([href, path, attr(img, 'src'), attr(el, 'aria-label'), el.textContent?.slice(0, 100)])
    }
    if (!box) continue
    const key = attr(row, 'data-chat-flow-key')
    const index = indexes.get(row) ?? 0
    indexes.set(row, index + 1)
    points.push({ el: box, row, kind: signature ? 'action' : 'anchor', depth, key, index, link, signature })
  }
  return points.filter(p => !p.depth || p.depth === minDepth.get(p.row))
}

// Only current-session workspace files can auto-open. No arbitrary button
// clicks, external URL fetches, network shares, or scripted HTML on dwell.
function resourceFor(el, doc, sid, cwd, mapFile) {
  if (!sid || !cwd) return null
  try {
    const href = attr(el, 'href')
    let path = fileTitle(el)
    let hash = ''
    if (href) {
      const prefix = `dsh-resource://file/session/${encodeURIComponent(sid)}/`
      if (href.startsWith(prefix)) path = decodeURIComponent(href.slice(prefix.length).split(/[?#]/)[0])
      else if (/^file:\/\/\//i.test(href)) {
        const url = new URL(href)
        if (url.host) return null
        hash = url.hash
        path = decodeURIComponent(url.pathname)
      } else return null
    } else if (!path) {
      const src = attr(el.tagName === 'IMG' ? el : el.querySelector('img'), 'src')
      if (!src) return null
      const image = new URL(src, doc.baseURI)
      const media = new URL('api/file', doc.baseURI)
      if (image.origin !== media.origin || image.pathname !== media.pathname) return null
      path = image.searchParams.get('path')
    }
    if (!path) return null
    path = path.replace(/\\/g, '/').replace(/^\/(?=[a-z]:\/)/i, '').replace(/^(?:\.\/)+/, '')
    if (!path || path.startsWith('//') || path.endsWith('/') || path.split('/').includes('..') ||
        /[:\x00-\x1f]/.test(path.replace(/^[a-z]:\//i, '')) || /\.(?:html?|xhtml)$/i.test(path)) return null
    if (!/^(?:[a-z]:)?\//i.test(path)) {
      return { address: `dsh-resource://file/session/${encodeURIComponent(sid)}/${path.split('/').map(encodeURIComponent).join('/')}` }
    }
    if (path.startsWith('/') && !path.startsWith(`${cwd.replace(/\/+$/, '')}/`)) return null
    const encoded = path.split('/').map(encodeURIComponent).join('/').replace(/^([a-z])%3A/i, '$1:')
    return mapFile(sid, `file://${encoded.startsWith('/') ? '' : '/'}${encoded}${hash}`, cwd)
  } catch { return null }
}

// SidebarRightController.openResource returns void. tabsIn, closeIn and the
// occurrence lifetime are rc.3 controller details, not the narrow ISidebarRight
// interface. Never infer a tab id from its title, order, or a previous Session.
function sidebarAdapter(bar, doc, win) {
  const mounted = sid => !!sid && bar?.mounted?.getSnapshot() === sid
  const tabs = sid => bar.tabsIn(sid)
  const occurrence = (sid, tab) => bar.tabDomain?.occurrence(sid, tab)
  function owns(item) {
    const tab = tabs(item.sid).find(t => t.id === item.id && t.contentId === item.address)
    return !!tab && occurrence(item.sid, tab) === item.life && !item.life?.signal.aborted &&
      item.life?.navigation.getSnapshot().revision === item.revision
  }
  function preview(sid, target, previous) {
    if (!mounted(sid) || !bar.tabsIn || !bar.closeIn || !bar.tabDomain?.occurrence) return null
    if (previous && (previous.sid !== sid || !owns(previous))) return null
    if (previous?.address === target.address && previous.line === target.params?.line) {
      if (bar.active()?.id !== previous.id) bar.focus(previous.id)
      if (!bar.isExpanded()) bar.toggleExpanded()
      return previous
    }
    const before = new Set(tabs(sid).map(t => t.id))
    const original = previous?.original ?? { id: bar.active()?.id, expanded: bar.isExpanded(), full: bar.isFullscreen() }
    // destination would override both placement flags and move existing floats.
    bar.openResource(target.address, {
      kind: 'text', revealIfOpened: false,
      ...(previous && { replaceTab: previous.id }), ...(target.params && { params: target.params }),
    })
    const tab = bar.active()
    if (!tab || before.has(tab.id) || tab.contentId !== target.address) return null
    const life = occurrence(sid, tab)
    return { sid, id: tab.id, address: target.address, line: target.params?.line, original, life,
      revision: life?.navigation.getSnapshot().revision }
  }
  function restore(item) {
    if (!item || !owns(item)) return
    const { sid, original } = item
    bar.closeIn(sid, item.id)
    if (!mounted(sid)) return
    if (original.id && tabs(sid).some(t => t.id === original.id)) bar.focus(original.id)
    if (bar.isFullscreen() && !original.full) bar.exitFullscreen()
    if (bar.isExpanded() !== original.expanded) bar.toggleExpanded()
    if (original.full && !bar.isFullscreen()) bar.enterFullscreen()
  }
  function panel(sid) {
    return all(doc, '[data-sidebar-right-session]').find(el => attr(el, 'data-sidebar-right-session') === sid &&
      el.hasAttribute('data-sidebar-right-open') && visible(el))
  }
  function scroller(sid) {
    const id = bar.active()?.id
    const body = all(panel(sid), 'div[data-sidebar-right-tab]').find(el => attr(el, 'data-sidebar-right-tab') === id && visible(el))
    if (!body) return null
    const content = body.querySelector('[data-textpreview-body]') ?? body
    let best = null, area = 0
    for (const el of [content, ...all(content, '*')]) {
      if (el.scrollHeight <= el.clientHeight || el.clientWidth * el.clientHeight <= area || !visible(el)) continue
      if (!['auto', 'scroll', 'overlay'].includes(win.getComputedStyle(el).overflowY)) continue
      area = el.clientWidth * el.clientHeight
      best = el
    }
    return best
  }
  function cycle(sid, delta) {
    const ids = all(panel(sid), '[data-dockkit-tab]').filter(el => el.closest('[data-dockkit-pane]')).map(el => attr(el, 'data-dockkit-tab'))
    const order = ids.length ? ids : tabs(sid).map(tab => tab.id)
    const i = order.indexOf(bar.active()?.id)
    if (i >= 0 && order.length > 1) bar.focus(order[(i + delta + order.length) % order.length])
  }
  return { mounted, preview, restore, scroller, cycle }
}

function scroll(el, top) {
  // Native scroll deliveries let Chat distinguish reader movement from layout
  // growth, and reaching the floor re-enables follow. No extra tail observer.
  el.scrollTop = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight))
}

function nearest(points, root) {
  const view = readingBox(root)
  const middle = view.top + view.height / 2
  let best, distance = Infinity
  for (const p of points) {
    const box = rect(p.el)
    const y = p.kind === 'anchor' ? box.top : box.top + box.height / 2
    if (Math.abs(y - middle) < distance) {
      distance = Math.abs(y - middle)
      best = p
    }
  }
  return best
}

function sameRow(points, current, delta) {
  if (current?.kind !== 'action') return null
  const a = rect(current.el)
  let best, distance = Infinity
  for (const p of points) {
    if (p.kind !== 'action' || p.row !== current.row) continue
    const b = rect(p.el)
    const dx = (b.left - a.left) * delta
    if (dx <= 0 || dx >= distance || Math.abs((a.top + a.bottom - b.top - b.bottom) / 2) > Math.min(a.height, b.height) * 0.6) continue
    best = p
    distance = dx
  }
  return best
}

export function createNavigation({ ctx, doc, win, getSessionId, getCwd, onLeft, onZone, mark, clearMark, openMenu,
  setTimer = setTimeout, clearTimer = clearTimeout, fileUrlToResourceAddress }) {
  const bar = ctx?.sidebarRight
  const side = sidebarAdapter(bar, doc, win)
  let zone = 'center', selected, saved, temporary, dwell, hold, retry, disposed = false
  const getRoot = () => disposed ? null : conversation(doc, getSessionId())
  const target = p => resourceFor(p.el, doc, getSessionId(), getCwd(), fileUrlToResourceAddress)
  const current = points => points.find(p => p.el === selected?.el && p.signature === selected.signature)

  function cancelMotion() {
    if (hold) clearTimer(hold.timer)
    if (dwell != null) clearTimer(dwell)
    if (retry != null) clearTimer(retry)
    hold = dwell = retry = null
  }

  function setZone(next) {
    zone = next
    onZone(next)
    if (next === 'center' && visible(selected?.el)) mark(selected.el, selected.kind)
    else clearMark()
  }

  function closePreview() {
    const old = temporary
    temporary = null
    // Session teardown may have already released the corresponding store.
    try { side.restore(old) } catch {}
  }

  function select(p, root, move = true) {
    selected = p
    if (!p) return clearMark()
    if (move) {
      const view = readingBox(root)
      const box = rect(p.el)
      if (p.kind === 'anchor' || box.top < view.top || box.bottom > view.bottom) {
        const offset = p.kind === 'anchor' || box.height >= view.height ? view.height * 0.2 : (view.height - box.height) / 2
        scroll(root, root.scrollTop + box.top - view.top - offset)
      }
    }
    mark(p.el, p.kind)
    if (!move || !p.link) return
    const file = target(p)
    if (!file) return
    const sid = getSessionId()
    dwell = setTimer(() => {
      dwell = null
      if (disposed || saved || selected !== p || getSessionId() !== sid || getRoot() !== root || !current(collect(root))) return
      if (target(p)?.address !== file.address || !reachable(doc, root, p.el)) return
      try { temporary = side.preview(sid, file, temporary) ?? temporary } catch { /* unsupported resource / unmounted surface */ }
    }, 300)
  }

  function longScroll(action, pressId, sid, root, delta) {
    const right = zone === 'rightbar'
    const el = right ? side.scroller(sid) : root
    if (!el) return
    const job = hold = { action, pressId, sid, el, tab: right ? bar.active()?.id : null }
    let speed = 8
    clearMark()
    function step() {
      if (hold !== job) return
      if (doc.hidden || doc.hasFocus?.() === false || getSessionId() !== sid || !el.isConnected || (right
        ? !side.mounted(sid) || !bar.isExpanded() || bar.active()?.id !== job.tab
        : getRoot() !== el)) return cancelMotion()
      scroll(el, el.scrollTop + speed * delta)
      speed = Math.min(85, speed + 1.5)
      job.timer = setTimer(step, 24)
    }
    step()
  }

  function activate(p, root, sid) {
    if (!p || p.kind === 'anchor' || !reachable(doc, root, p.el)) return
    const file = p.link && target(p)
    if (file) {
      const opened = side.preview(sid, file, temporary)
      if (!opened) return
      temporary = opened
      bar.enterFullscreen()
      setZone('rightbar')
    } else if (p.el.tagName === 'PRE' || p.el.hasAttribute('data-code-block-content')) {
      // Select code locally. Never guess which toolbar action should run.
      win.getSelection?.()?.selectAllChildren(p.el)
    } else if (p.el.tagName !== 'A' || /^https?:\/\//i.test(attr(p.el, 'href'))) {
      p.el.click()
    }
  }

  function handle(action, msg = {}) {
    if (disposed || saved) return false
    const sid = getSessionId()
    if (msg.phase === 'longEnd') {
      if (!hold || hold.action !== action || hold.pressId !== msg.pressId) return false
      const job = hold
      cancelMotion()
      if (zone === 'center' && sid === job.sid && getRoot() === job.el) select(nearest(collect(job.el), job.el), job.el, false)
      return true
    }
    if (!/^(?:context|rightbar|chat)\./.test(action)) return false
    if (hold?.action === action && hold.pressId === msg.pressId && msg.phase === 'long') return true
    cancelMotion()
    if (action === 'context.menu') { openMenu(); return true }
    const mounted = side.mounted(sid)
    const root = getRoot()
    const delta = /(?:Up|Top|Prev|\.up|prevAnchor|left)$/.test(action) ? -1 : 1
    try {
      if (action.startsWith('rightbar.')) {
        if (!mounted) return false
        switch (action) {
          case 'rightbar.close':
          case 'rightbar.toggle':
            if (action === 'rightbar.close' || bar.isExpanded()) {
              closePreview()
              if (bar.isFullscreen()) bar.exitFullscreen()
              if (bar.isExpanded()) bar.toggleExpanded()
              setZone('center')
              return true
            }
            break
          case 'rightbar.open': break
          case 'rightbar.fullscreen':
            if (bar.isFullscreen()) bar.exitFullscreen()
            else bar.enterFullscreen()
            setZone(bar.isExpanded() ? 'rightbar' : 'center')
            return true
          case 'rightbar.tabPrev': case 'rightbar.tabNext': break
          default: return false
        }
        if (!bar.isExpanded()) bar.toggleExpanded()
        if (action.startsWith('rightbar.tab')) side.cycle(sid, delta)
        setZone('rightbar')
        return true
      }
      if (action === 'context.back' || action === 'context.read') {
        if (mounted && bar.isFullscreen()) {
          bar.exitFullscreen()
          if (action === 'context.back') {
            if (!bar.isExpanded()) setZone('center')
            return true
          }
        }
        if (temporary) closePreview()
        else if (action === 'context.back') {
          if (mounted && bar.isExpanded() && (zone === 'rightbar' || !selected)) bar.toggleExpanded()
          else if (zone === 'center') selected = null
        }
        if (action === 'context.read' && mounted && bar.isFullscreen()) bar.exitFullscreen()
        setZone('center')
        return true
      }
      if (action.startsWith('chat.') || action === 'context.confirmDouble') {
        if (!root) return false
        if (mounted && bar.isFullscreen() && !action.startsWith('chat.link')) bar.exitFullscreen()
        if (zone !== 'center') setZone('center')
      }
      if (zone === 'rightbar' && (!mounted || !bar.isExpanded())) setZone('center')
      if ((action === 'context.scrollUp' || action === 'context.scrollDown') && msg.phase === 'long') {
        longScroll(action, msg.pressId, sid, root, delta)
        return true
      }
      if (zone === 'rightbar') {
        if (action === 'context.left') {
          if (bar.isFullscreen()) bar.exitFullscreen()
          setZone('center')
        } else if (action === 'context.right') side.cycle(sid, 1)
        else if (action === 'context.confirm') return handle('rightbar.fullscreen')
        else if (['context.up', 'context.down', 'context.scrollUp', 'context.scrollDown', 'context.prevAnchor', 'context.nextAnchor'].includes(action)) {
          const el = side.scroller(sid)
          if (el) scroll(el, action.endsWith('Anchor') ? (delta < 0 ? 0 : el.scrollHeight) : el.scrollTop + delta * el.clientHeight * 0.65)
        } else return false
        return true
      }
      if (action === 'context.left' || action === 'context.right') {
        const points = root ? collect(root) : []
        const p = current(points)
        const adjacent = sameRow(points, p, delta)
        if (adjacent) select(adjacent, root)
        else if (delta < 0) onLeft()
        else if (mounted) {
          const file = p?.link && reachable(doc, root, p.el) && target(p)
          if (file) temporary = side.preview(sid, file, temporary) ?? temporary
          return handle('rightbar.open')
        }
        return true
      }
      if (!root) return false
      if (['chat.scrollTop', 'chat.scrollBottom', 'context.confirmDouble', 'chat.scrollUp', 'chat.scrollDown', 'context.scrollUp', 'context.scrollDown'].includes(action)) {
        scroll(root, /(?:Up|Down)$/.test(action) ? root.scrollTop + delta * readingBox(root).height * 0.7 : delta < 0 ? 0 : root.scrollHeight)
        select(nearest(collect(root), root), root, false)
        return true
      }
      const points = collect(root)
      const p = current(points)
      if (action === 'context.confirm' || action === 'chat.linkOpen') {
        if (p && (action === 'context.confirm' || p.link)) activate(p, root, sid)
        else if (!selected && action === 'context.confirm') select(nearest(points, root), root, false)
        return true
      }
      if (action === 'chat.toggleLinkMode' && p?.link) { select(null, root); return true }
      if (!['context.up', 'context.down', 'context.prevAnchor', 'context.nextAnchor', 'chat.linkPrev', 'chat.linkNext', 'chat.toggleLinkMode'].includes(action)) return false
      const view = readingBox(root)
      const ordered = delta < 0 ? points.reverse() : points
      const options = ordered.slice(ordered.indexOf(p) + 1).filter(item => action.startsWith('chat.') ? item.link : !action.endsWith('Anchor') || item.kind === 'anchor')
      const next = p ? options[0] : options.find(item => delta < 0 ? rect(item.el).top < view.bottom : rect(item.el).top >= view.top - 1)
      if (next) select(next, root)
      else if (!p) select(options.at(-1), root)
      return true
    } catch { return false } // A sidebar store can be unavailable during a Session hand-off.
  }

  function suspend() {
    if (disposed || saved) return
    cancelMotion()
    const sid = getSessionId()
    const root = getRoot()
    saved = { sid, top: root?.scrollTop, zone, full: side.mounted(sid) && bar.isFullscreen() }
    if (saved.full) bar.exitFullscreen()
    clearMark()
  }

  function resume() {
    if (disposed || !saved) return
    const state = saved
    saved = null
    let attempts = 0
    function restore() {
      retry = null
      const root = getRoot()
      if (state.sid !== getSessionId() || !root) {
        if (++attempts < 20) retry = setTimer(restore, 40)
        else reset()
        return
      }
      const points = collect(root)
      selected = current(points) ?? points.find(p => p.key && p.key === selected?.key && p.index === selected.index && p.signature === selected.signature)
      if (state.top != null) scroll(root, state.top)
      if (state.full && side.mounted(state.sid)) bar.enterFullscreen()
      setZone(state.zone)
    }
    restore()
  }

  function reset() {
    cancelMotion()
    closePreview()
    selected = saved = null
    setZone('center')
  }

  return { handle, getRoot, hasPreview: () => Boolean(temporary), suspend, resume, reset, dispose() { if (!disposed) reset(); disposed = true } }
}
