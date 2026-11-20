import test from 'node:test'
import assert from 'node:assert/strict'
import { godotWebFrame, createGodotWebAnchors, showsGodotWebWallpaper } from './mount.js'

test('wallpaper resolves only the three-column frame above shell.overlay', () => {
  const frame = { querySelector(selector) {
    assert.equal(selector, ':scope > [data-rightbar-col]')
    return {}
  } }
  const anchor = { closest(selector) {
    assert.equal(selector, '[data-shell-overlay]')
    return { parentElement: frame }
  } }
  assert.equal(godotWebFrame(anchor), frame)
  assert.equal(godotWebFrame({ closest: () => null }), null)
  assert.equal(godotWebFrame({ closest: () => ({ parentElement: { querySelector: () => null } }) }), null)
})

test('chat transitions track only the foreground eligibility without moving the game', () => {
  const anchors = createGodotWebAnchors()
  const states = []
  const unsubscribe = anchors.subscribe(() => states.push(anchors.snapshot()?.compact ?? null))
  const first = anchors.register(false)
  const second = anchors.register(false)
  first.resize(true)
  second.resize(true)
  second.dispose()
  first.dispose()
  unsubscribe()
  anchors.register(false)
  assert.deepEqual(states, [false, false, true, true, null])
})

test('the host tint and background turn off together whenever wallpaper is unavailable', () => {
  const readyChat = { eligible: true, ready: true, compact: false, full: false, strength: 55 }
  assert.equal(showsGodotWebWallpaper(readyChat), true)
  for (const [key, value] of Object.entries({ eligible: false, ready: false, compact: true, full: true, strength: 0 })) {
    assert.equal(showsGodotWebWallpaper({ ...readyChat, [key]: value }), false, key)
  }
})
