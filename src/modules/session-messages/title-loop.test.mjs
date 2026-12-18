import assert from 'node:assert/strict'
import test from 'node:test'
import { bindTitleLoop } from './title-loop.js'

function fixture({ native = false, reduced = false, width = 110, textWidth = 150.5 } = {}) {
  const animations = [], timers = new Map(), media = new EventTarget()
  const listeners = new Map()
  const observers = { resize: new Set(), text: new Set() }
  let now = 0, timerId = 0
  media.matches = reduced
  function observer(kind) {
    return class {
      constructor(callback) { this.callback = callback }
      observe(target, options) {
        this.target = target
        this.options = options
        observers[kind].add(this)
      }
      disconnect() { observers[kind].delete(this) }
    }
  }
  const view = {
    matchMedia: query => {
      assert.equal(query, '(prefers-reduced-motion: reduce)')
      return media
    },
    setTimeout(callback, delay) {
      timers.set(++timerId, { callback, time: now + delay })
      return timerId
    },
    clearTimeout: id => timers.delete(id),
    ResizeObserver: observer('resize'),
    MutationObserver: observer('text'),
    getComputedStyle: () => ({ width: `${textWidth}px`, direction: 'rtl' }),
  }
  const doc = { defaultView: view, createElement: () => element() }
  function element() {
    const attributes = new Map()
    return {
      ownerDocument: doc, dataset: {}, style: {}, children: [], isConnected: true,
      get firstElementChild() { return this.children[0] },
      setAttribute: (key, value) => attributes.set(key, value),
      getAttribute: key => attributes.get(key) ?? null,
      append(...children) {
        for (const child of children) child.parent = this
        this.children.push(...children)
      },
      remove() {
        const siblings = this.parent.children
        siblings.splice(siblings.indexOf(this), 1)
      },
      animate(keyframes, options) {
        const animation = { keyframes, options, canceled: false, cancel() { this.canceled = true } }
        animations.push(animation)
        return animation
      },
    }
  }
  const row = {
    addEventListener: (name, handler, capture = false) => listeners.set(name, { handler, capture }),
    removeEventListener(name, handler, capture = false) {
      assert.deepEqual(listeners.get(name), { handler, capture })
      listeners.delete(name)
    },
  }
  const title = element(), source = element(), nested = element()
  nested.textContent = '项目：长会话 / a title wider than the sidebar'
  source.append(nested)
  Object.defineProperty(source, 'textContent', { get: () => nested.textContent })
  Object.defineProperties(title, {
    clientWidth: { get: () => width },
    scrollWidth: { get: () => Math.max(width, Math.round(textWidth)) },
  })
  title.append(source)
  if (native) title.dataset.marquee = ''

  return {
    row, title, source, nested, animations, observers, listeners, timers,
    dispose: bindTitleLoop(row, title, { native }),
    dispatch: (name, pointerType = 'mouse') => listeners.get(name)?.handler({ pointerType }),
    advance(ms) {
      now += ms
      for (const [id, { time, callback }] of timers) if (time <= now) {
        timers.delete(id)
        callback()
      }
    },
    setReduced(value) {
      media.matches = value
      media.dispatchEvent(new Event('change'))
    },
    resize(value) {
      width = value
      for (const item of observers.resize) item.callback()
    },
    rename(value, nextTextWidth) {
      nested.textContent = value
      textWidth = nextTextWidth
      for (const item of observers.text) item.callback()
    },
  }
}

test('after 300 ms of row hover the overflow loops at 26 CSS px/s without changing the original title', () => {
  const f = fixture({ native: true })
  assert.equal(f.title.dataset.alpsTitleLoop, 'native')
  f.dispatch('pointerenter')
  f.advance(299)
  assert.deepEqual(f.title.children, [f.source])
  f.advance(1)

  const [original, overlay] = f.title.children
  assert.equal(original, f.source)
  assert.deepEqual(original.children, [f.nested])
  assert.equal(original.getAttribute('aria-hidden'), null)
  assert.equal(overlay.dataset.alpsTitleLoopOverlay, '')
  assert.equal(overlay.getAttribute('aria-hidden'), 'true')
  assert.equal(f.title.dataset.alpsTitleLoopActive, '')
  const track = overlay.firstElementChild
  assert.equal(track.dataset.alpsTitleLoopTrack, '')
  assert.equal(track.style.direction, 'ltr')
  assert.deepEqual(track.children.map(copy => copy.dir), ['rtl', 'rtl'])
  assert.deepEqual(track.children.map(copy => copy.textContent), [f.nested.textContent, f.nested.textContent])
  const distance = 150.5 + Number.parseFloat(track.style.columnGap)
  const [animation] = f.animations
  assert.deepEqual(animation.keyframes, [{ transform: 'translateX(0px)' }, { transform: `translateX(-${distance}px)` }])
  assert.deepEqual(animation.options, { duration: distance * 1000 / 26, iterations: Infinity, easing: 'linear' })

  f.dispatch('pointerleave')
  assert.equal(animation.canceled, true)
  assert.deepEqual(f.title.children, [f.source])
  assert.equal(f.title.dataset.alpsTitleLoopActive, undefined)
  assert.equal(f.observers.resize.size + f.observers.text.size, 0)
  f.dispose()
  assert.deepEqual(f.title.dataset, { marquee: '' })
})

test('leave, drag start, pointer cancellation and disposal release hover work immediately', () => {
  const f = fixture()
  assert.equal(f.title.dataset.alpsTitleLoop, 'companion')
  f.dispatch('pointerenter')
  f.advance(200)
  f.dispatch('pointerleave')
  assert.equal(f.timers.size, 0)
  f.advance(500)
  assert.equal(f.animations.length, 0)

  f.dispatch('pointerenter')
  f.advance(300)
  assert.equal(f.listeners.get('dragstart').capture, true)
  f.dispatch('dragstart')
  assert.equal(f.animations[0].canceled, true)

  f.dispatch('pointerenter')
  f.advance(300)
  f.dispatch('pointercancel')
  assert.equal(f.animations[1].canceled, true)

  f.dispatch('pointerenter')
  f.advance(300)
  f.dispose()
  assert.equal(f.animations[2].canceled, true)
  assert.equal(f.observers.resize.size + f.observers.text.size, 0)
  assert.equal(f.listeners.size, 0)
  f.setReduced(true)
  f.setReduced(false)
  assert.equal(f.timers.size, 0)
  assert.deepEqual(f.title.children, [f.source])
  assert.deepEqual(f.title.dataset, {})

  const disposeAgain = bindTitleLoop(f.row, f.title)
  f.dispose()
  assert.equal(f.title.dataset.alpsTitleLoop, 'companion')
  f.dispatch('pointerenter')
  disposeAgain()
  assert.equal(f.timers.size, 0)
})

test('fit, hidden rows and live title edits are handled during the same hover', () => {
  const f = fixture({ width: 200 })
  f.dispatch('pointerenter')
  f.advance(300)
  assert.equal(f.animations.length, 0)
  const [textObserver] = f.observers.text
  assert.equal(textObserver.target, f.source)
  assert.deepEqual(textObserver.options, { childList: true, characterData: true, subtree: true })

  f.resize(120)
  const firstAnimation = f.animations[0]
  f.resize(111)
  assert.equal(f.animations.length, 1)
  f.rename('A renamed session with a wider title', 214.75)
  assert.equal(firstAnimation.canceled, true)
  const replacement = f.animations[1]
  assert.equal(replacement.keyframes.at(-1).transform, 'translateX(-238.75px)')
  assert.equal(f.title.children[1].firstElementChild.firstElementChild.textContent, f.nested.textContent)
  f.resize(250)
  assert.equal(replacement.canceled, true)
  f.resize(0)
  assert.deepEqual(f.title.children, [f.source])
  assert.equal(f.animations.length, 2)
  f.dispose()
})

test('touch and reduced motion suppress animation and a preference change restores the title', () => {
  const f = fixture({ reduced: true })
  f.dispatch('pointerenter', 'touch')
  f.setReduced(false)
  f.advance(500)
  assert.equal(f.animations.length, 0)

  f.setReduced(true)
  f.dispatch('pointerenter')
  f.advance(500)
  assert.equal(f.animations.length, 0)
  assert.equal(f.observers.resize.size + f.observers.text.size, 0)
  f.setReduced(false)
  f.advance(299)
  assert.equal(f.animations.length, 0)
  f.advance(1)
  assert.equal(f.animations.length, 1)
  f.setReduced(true)
  assert.equal(f.animations[0].canceled, true)
  assert.deepEqual(f.title.children, [f.source])
  f.dispose()
})
