import test from 'node:test'
import assert from 'node:assert/strict'
import { exitGodotWebOnEscape, presentGodotWeb, settingsPosition } from './presentation.js'

test('Escape consumes the Web game key once so the same press does not reach Godot', () => {
  const calls = []
  const event = { key: 'Escape', preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop') }
  const exit = () => calls.push('exit')
  exitGodotWebOnEscape({ ...event, key: 'Enter' }, exit)
  exitGodotWebOnEscape({ ...event, isComposing: true }, exit)
  assert.deepEqual(calls, [])
  exitGodotWebOnEscape(event, exit)
  assert.deepEqual(calls, ['prevent', 'stop', 'exit'])
  calls.length = 0
  exitGodotWebOnEscape({ ...event, repeat: true }, exit)
  assert.deepEqual(calls, ['prevent', 'stop'])
})

const fixture = () => {
  let modal = false, open = false
  const calls = [], child = {}
  const dialog = {
    matches: () => modal,
    setAttribute() { open = true },
    removeAttribute() { open = false },
    showModal() { assert.equal(open, false); modal = open = true; calls.push('modal') },
    close() { modal = open = false; calls.push('close') },
    child,
  }
  return { dialog, child, calls, read: () => ({ modal, open }) }
}

test('passive and full presentations use one dialog without passive focus steps', () => {
  const { dialog, child, calls, read } = fixture()
  const trigger = { isConnected: true, focus: options => calls.push(options) }
  assert.ok(presentGodotWeb(dialog, false))
  assert.deepEqual(read(), { modal: false, open: true })
  assert.deepEqual(calls, [])
  assert.ok(presentGodotWeb(dialog, true, trigger))
  assert.ok(presentGodotWeb(dialog, true, trigger))
  assert.deepEqual(read(), { modal: true, open: true })
  assert.ok(presentGodotWeb(dialog, false, trigger))
  assert.equal(dialog.child, child)
  assert.deepEqual(read(), { modal: false, open: true })
  assert.deepEqual(calls, ['modal', 'close', { preventScroll: true }])
})

test('native modal failure and context loss preserve an available way back', () => {
  const { dialog, calls, read } = fixture()
  dialog.showModal = () => { throw new Error('unavailable') }
  assert.equal(presentGodotWeb(dialog, true, null), false)
  assert.deepEqual(read(), { modal: false, open: true })
  presentGodotWeb(dialog, false, { isConnected: false, focus: () => assert.fail() })
  const fallback = { focus: options => calls.push(options) }
  presentGodotWeb(dialog, false, { disabled: true, isConnected: true, focus: () => assert.fail(), parentElement: { querySelector: () => fallback } })
  assert.deepEqual(calls, [{ preventScroll: true }])
})

test('settings stays inside both edges when opening in a narrow view', () => {
  assert.deepEqual(settingsPosition({ right: 42, bottom: 38 }, 255), { right: 8, top: 44 })
  assert.deepEqual(settingsPosition({ right: 1178, bottom: 38 }, 1200), { right: 22, top: 44 })
  assert.equal(settingsPosition({ right: 1220, bottom: 38 }, 1200).right, 8)
})
