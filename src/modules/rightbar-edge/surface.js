import { surfaceMode } from './actions.js'

// DSH 0.2.2 has no right-edge slot (verified rc.3 and rc.5). Keep its layout anchors in this adapter.
const PANEL = '[data-sidebar-right-panel][data-sidebar-right-session]'
const BODY = '[data-conversation-content][data-conversation-session]'
const TAB_BODY = '[data-sidebar-right-tab]:has(> [data-slot="sidebar.right.pane.tab"])'
const PANEL_CONTROL = '[data-sidebar-right-mode], [data-sidebar-right-toggle]'
const OBSERVED = ['hidden', 'aria-hidden', 'data-sidebar-right-panel', 'data-sidebar-right-open', 'data-conversation-session']

export function edgeGeometry(mode, bodyBox, panelBox, tabTop) {
  const bodyFits = bodyBox !== undefined && bodyBox.width >= (mode === 'split' ? 400 : 426) && bodyBox.height >= 48
  const panelFits = panelBox !== undefined && panelBox.width >= (mode === 'split' ? 280 : 300)
    && tabTop > panelBox.top && panelBox.top + panelBox.height - tabTop >= 48
  if (mode === 'split' && bodyFits && panelFits) {
    const top = Math.ceil(Math.max(bodyBox.top, tabTop))
    if (Math.min(bodyBox.top + bodyBox.height, panelBox.top + panelBox.height) - top >= 48) {
      return { conversationTop: top - bodyBox.top, panelTop: top - panelBox.top }
    }
  }
  return {
    conversationTop: mode === 'closed' && bodyFits ? 0 : undefined,
    panelTop: mode === 'fullscreen' && panelFits ? Math.ceil(tabTop - panelBox.top) : undefined,
  }
}

function visibleBox(element) {
  if (!element || element.closest('[hidden], [aria-hidden="true"]')
    || element.checkVisibility?.({ visibilityProperty: true }) === false) return undefined
  const box = element.getBoundingClientRect()
  return box.width > 0 && box.height > 0 ? box : undefined
}

export function getMode(panel) {
  if (!panel?.isConnected || panel.closest('[hidden]')) return undefined
  return surfaceMode(panel.getAttribute('data-sidebar-right-panel'), panel.hasAttribute('data-sidebar-right-open'))
}

export function observeSurface(anchor, sessionId, publish) {
  const frame = anchor?.closest('[data-shell-overlay]')?.parentElement
  const column = frame?.querySelector(':scope > [data-rightbar-col]')
  const main = frame?.querySelector('[data-slot="main"]')
  if (!column || !main || !sessionId) return undefined

  let current
  let observed = []
  const resize = new ResizeObserver(() => sync())
  const sync = () => {
    const panel = Array.from(column.querySelectorAll(PANEL)).find(element =>
      element.getAttribute('data-sidebar-right-session') === sessionId && !element.closest('[hidden]'))
    const mode = getMode(panel)
    const body = mode && mode !== 'fullscreen'
      ? main.querySelector('[data-slot="main.conversation"]')?.querySelector(BODY) : undefined
    const conversation = body?.getAttribute('data-conversation-session') === sessionId ? body : undefined
    const tabs = mode && mode !== 'closed' ? Array.from(panel.querySelectorAll(TAB_BODY)).filter(tab =>
      tab.closest('[data-dockkit-host]')?.getAttribute('data-dockkit-host') === 'dock') : []
    const controls = mode && mode !== 'closed' ? [...panel.querySelectorAll(PANEL_CONTROL)] : []
    // The guide or a loading tab may not expose a visible content wrapper yet.
    const chrome = controls.map(control => {
      const strip = control.closest('[data-window-drag]')
      return strip && strip !== panel && panel.contains(strip) ? { element: strip, gap: 0 } : { element: control, gap: 8 }
    })
    const elements = [conversation, panel, ...tabs, ...chrome.map(item => item.element)]
    if (elements.length !== observed.length || elements.some((element, index) => element !== observed[index])) {
      resize.disconnect()
      observed = elements
      for (const element of new Set(observed.filter(Boolean))) resize.observe(element, { box: 'border-box' })
    }
    const tabTop = tabs.reduce((lowest, tab) => {
      const box = visibleBox(tab)
      return box ? Math.max(lowest ?? box.top, box.top) : lowest
    }, undefined)
    const chromeBottom = chrome.reduce((lowest, { element, gap }) => {
      const box = visibleBox(element)
      return box ? Math.max(lowest ?? box.bottom + gap, box.bottom + gap) : lowest
    }, undefined)
    const geometry = edgeGeometry(mode, conversation?.getBoundingClientRect(), panel?.getBoundingClientRect(), tabTop ?? chromeBottom)
    const next = mode ? {
      sessionId, column, panel, mode,
      conversation: geometry.conversationTop === undefined ? undefined : conversation,
      conversationTop: geometry.conversationTop,
      panelTop: geometry.panelTop,
    } : undefined
    if (next?.panel !== current?.panel || next?.mode !== current?.mode
      || next?.conversation !== current?.conversation || next?.conversationTop !== current?.conversationTop
      || next?.panelTop !== current?.panelTop) {
      current = next
      publish(next)
    }
  }
  const anchors = `${PANEL}, ${BODY}, ${TAB_BODY}, [data-slot="sidebar.right.pane.tab"], ${PANEL_CONTROL}`
  const observer = new MutationObserver(records => {
    if (records.some(record => {
      if (record.type === 'attributes') {
        return record.target === current?.panel
          || record.target.matches('[data-sidebar-right-session]')
          || record.target === column
          || record.attributeName === 'data-conversation-session'
          || record.target === main
          || Boolean(record.target.closest('[data-dockkit-host]'))
      }
      return [...record.addedNodes, ...record.removedNodes].some(node =>
        node.nodeType === 1 && (node.matches(anchors) || node.querySelector(anchors)))
    })) sync()
  })
  const options = { subtree: true, childList: true, attributes: true, attributeFilter: OBSERVED }
  observer.observe(column, options)
  observer.observe(main, options)
  sync()
  return () => { observer.disconnect(); resize.disconnect() }
}
