// DSH layout (verified 0.2.2-rc.3 and 0.2.2-rc.5): shell.overlay is a direct child of the frame.
// Its own stacking context paints over chat, so the underlay is its sibling.
export function godotWebFrame(anchor) {
  const frame = anchor.closest('[data-shell-overlay]')?.parentElement
  return frame?.querySelector(':scope > [data-rightbar-col]') ? frame : null
}

export function showsGodotWebWallpaper({ eligible, ready, compact, full, strength }) {
  return eligible && ready && !compact && !full && strength > 0
}

// Chat views can overlap briefly during a transition. The most recently mounted
// eligible view controls presentation, without moving the live program iframe.
export function createGodotWebAnchors() {
  const anchors = new Map()
  const listeners = new Set()
  let current = null

  function reconcile() {
    const next = [...anchors.values()].at(-1) ?? null
    if (current === next) return
    current = next
    for (const listener of listeners) listener()
  }

  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    snapshot: () => current,
    register(compact) {
      const token = Symbol()
      anchors.set(token, { compact })
      reconcile()
      return {
        resize(next) {
          const anchor = anchors.get(token)
          if (!anchor || anchor.compact === next) return
          anchors.set(token, { compact: next })
          reconcile()
        },
        dispose() {
          anchors.delete(token)
          reconcile()
        },
      }
    },
  }
}
