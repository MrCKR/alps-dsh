const HOVER_DELAY = 300
const SPEED = 26 // CSS pixels per second
const GAP = 24 // CSS pixels between successive copies

// `title` is the clipping span and its first child is the owned text span.
// DSH 0.3.0-rc.3 MarqueeText and the React companion both use this shape.
export function bindTitleLoop(row, title, { native = false } = {}) {
  const doc = title?.ownerDocument
  const view = doc?.defaultView
  const source = title?.firstElementChild
  if (!row || !view || !source || title.dataset.alpsTitleLoop !== undefined) return () => {}

  const motion = view.matchMedia?.('(prefers-reduced-motion: reduce)')
  let timer, watchingSize, watchingText, loop
  let disposed = false
  title.dataset.alpsTitleLoop = native ? 'native' : 'companion'

  function restore() {
    if (!loop) return
    loop.animation.cancel()
    loop.overlay.remove()
    delete title.dataset.alpsTitleLoopActive
    loop = undefined
  }

  function sync() {
    const text = source.textContent
    const width = title.clientWidth
    if (!text || !title.isConnected || !width || title.scrollWidth <= width) {
      restore()
      return
    }
    if (loop?.text === text) return
    restore()

    const overlay = doc.createElement('span')
    overlay.dataset.alpsTitleLoopOverlay = ''
    overlay.setAttribute('aria-hidden', 'true')
    const track = doc.createElement('span')
    track.dataset.alpsTitleLoopTrack = ''
    track.style.columnGap = `${GAP}px`
    track.style.direction = 'ltr'
    const first = doc.createElement('span')
    const second = doc.createElement('span')
    first.textContent = second.textContent = text
    first.dir = second.dir = view.getComputedStyle(source).direction
    track.append(first, second)
    overlay.append(track)
    if (typeof track.animate !== 'function') return
    title.append(overlay)

    // One copy's rendered width plus the gap puts the second copy at exactly
    // the starting position on the last frame of each iteration.
    const copyWidth = Number.parseFloat(view.getComputedStyle(first).width)
    if (!(copyWidth > 0)) {
      overlay.remove()
      return
    }
    const distance = copyWidth + GAP
    const animation = track.animate([
      { transform: 'translateX(0px)' },
      { transform: `translateX(${-distance}px)` },
    ], { duration: distance * 1000 / SPEED, iterations: Infinity, easing: 'linear' })
    loop = { text, overlay, animation }
    title.dataset.alpsTitleLoopActive = ''
  }

  function start() {
    timer = undefined
    if (motion?.matches || !title.isConnected) return
    // Observe only while the row is hovered. The overlay is outside the source
    // span and out of flow, so our writes do not trigger either observer.
    if (view.ResizeObserver) {
      watchingSize = new view.ResizeObserver(sync)
      watchingSize.observe(title)
    }
    if (view.MutationObserver) {
      watchingText = new view.MutationObserver(sync)
      watchingText.observe(source, { childList: true, characterData: true, subtree: true })
    }
    sync()
  }

  function stop() {
    if (timer !== undefined) view.clearTimeout(timer)
    timer = undefined
    watchingSize?.disconnect()
    watchingText?.disconnect()
    watchingSize = watchingText = undefined
    restore()
  }

  function dwell() {
    stop()
    if (!motion?.matches) timer = view.setTimeout(start, HOVER_DELAY)
  }

  function enter(event) {
    if (event.pointerType === 'touch') return
    motion?.addEventListener('change', dwell)
    dwell()
  }

  function leave() {
    motion?.removeEventListener('change', dwell)
    stop()
  }

  row.addEventListener('pointerenter', enter)
  row.addEventListener('pointerleave', leave)
  row.addEventListener('pointercancel', leave)
  // Restore the original before the host captures its drag preview.
  row.addEventListener('dragstart', leave, true)
  return () => {
    if (disposed) return
    disposed = true
    row.removeEventListener('pointerenter', enter)
    row.removeEventListener('pointerleave', leave)
    row.removeEventListener('pointercancel', leave)
    row.removeEventListener('dragstart', leave, true)
    leave()
    delete title.dataset.alpsTitleLoop
  }
}
