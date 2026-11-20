// Keep the same dialog and canvas in both modes. Setting the passive `open`
// attribute directly avoids the focus steps of the native show() method.
export function presentGodotWeb(dialog, full, opener) {
  if (full) {
    if (dialog.matches(':modal')) return true
    dialog.removeAttribute('open')
    try { dialog.showModal(); return true }
    catch { dialog.setAttribute('open', ''); return false }
  }
  if (dialog.matches(':modal')) dialog.close()
  dialog.setAttribute('open', '')
  if (opener?.isConnected) {
    const target = opener.disabled ? opener.parentElement?.querySelector('button:not(:disabled)') : opener
    target?.focus({ preventScroll: true })
  }
  return true
}

export function exitGodotWebOnEscape(event, exit) {
  if (event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat) exit()
}

export function settingsPosition(anchor, viewportWidth, maxWidth = 240) {
  const gap = 8
  const panelWidth = Math.min(maxWidth, Math.max(0, viewportWidth - gap * 2))
  const right = Math.max(gap, Math.min(viewportWidth - anchor.right, viewportWidth - panelWidth - gap))
  return { right, top: anchor.bottom + 6 }
}
