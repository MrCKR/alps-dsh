export const surfaces = Object.freeze({
  closed: [{ side: 'conversation', action: 'open', direction: 'left' }],
  split: [
    { side: 'conversation', action: 'collapse', direction: 'right' },
    { side: 'panel', action: 'fullscreen', direction: 'left' },
  ],
  fullscreen: [{ side: 'panel', action: 'restore', direction: 'right' }],
})

export function surfaceMode(presentation, expanded) {
  if (presentation !== 'push' && presentation !== 'fullscreen') return undefined
  if (!expanded) return 'closed'
  return presentation === 'fullscreen' ? 'fullscreen' : 'split'
}

export function activateEdge(sidebar, sessionId, currentMode, action) {
  if (sidebar.mounted.getSnapshot() !== sessionId
    || !surfaces[currentMode]?.some(control => control.action === action)
    || sidebar.isExpanded() !== (currentMode !== 'closed')) return false

  if (action === 'open' || action === 'collapse') {
    sidebar.toggleExpanded()
    return true
  }

  // Outside-focus target selection is the same selector used by native chrome.
  const target = sidebar.commandTarget(null)
  if (target?.sessionId !== sessionId || target.host !== 'dock') return false
  sidebar.toggleFullscreen(target)
  return true
}
