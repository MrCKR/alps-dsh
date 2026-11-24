import test from 'node:test'
import assert from 'node:assert/strict'
import { createModuleManager } from '../src/platform/module-manager.js'
import { MODULES } from '../src/shared/modules.js'

test('Godot Web is opt-in and toggles without remounting existing Client modules', async () => {
  const clientModules = MODULES.filter(entry => entry.runtime !== 'host')
  const godotWeb = clientModules.find(entry => entry.id === 'godotWeb')
  assert.equal(godotWeb.runtime, 'both')
  assert.equal(godotWeb.defaultEnabled, false)
  const defaults = Object.fromEntries(MODULES.map(entry => [entry.configKey, entry.defaultEnabled]))
  const form = observable({ status: 'ready', value: defaults })
  const events = []
  const runtime = createModuleManager({ plugin(plugin) {
    events.push(`mount:${plugin.name}`)
    return { dispose() { events.push(`stop:${plugin.name}`) } }
  } }, form, clientModules.map(entry => ({ ...entry, plugin: { name: entry.id, apply() {} } })))
  try {
    await runtime.whenSettled()
    assert.ok(events.includes('mount:rewind'))
    assert.ok(events.includes('mount:rightbarEdge'))
    assert.ok(!events.includes('mount:godotWeb'))
    const baseline = events.slice()
    form.set({ status: 'ready', value: { ...defaults, godotWebEnabled: true } })
    await runtime.whenSettled()
    form.set({ status: 'ready', value: defaults })
    await runtime.whenSettled()
    assert.deepEqual(events, [...baseline, 'mount:godotWeb', 'stop:godotWeb'])
  } finally { await runtime.dispose() }
  assert.equal(form.count(), 0)
})

test('UI prototype is opt-in and activates and disposes independently on each side', async () => {
  const prototype = MODULES.find(entry => entry.id === 'uiPrototype')
  const rewind = MODULES.find(entry => entry.id === 'rewind')
  assert.equal(prototype.runtime, 'both')
  assert.equal(prototype.defaultEnabled, false)
  const form = observable({ status: 'ready', value: { rewindEnabled: true } })
  const events = []
  const sides = ['host', 'client'].map(side => createModuleManager({
    plugin({ name }) {
      events.push(`mount:${name}`)
      return { dispose: () => events.push(`stop:${name}`) }
    },
  }, form, [rewind, prototype].map(entry => ({ ...entry, plugin: { name: `${side}/${entry.id}` } }))))
  const settle = () => Promise.all(sides.map(runtime => runtime.whenSettled()))
  try {
    await settle()
    assert.deepEqual(events.splice(0).sort(), ['mount:client/rewind', 'mount:host/rewind'])
    form.set({ status: 'ready', value: { rewindEnabled: true, uiPrototypeEnabled: true } })
    await settle()
    assert.deepEqual(events.splice(0).sort(), ['mount:client/uiPrototype', 'mount:host/uiPrototype'])
    form.set({ status: 'ready', value: { rewindEnabled: true, uiPrototypeEnabled: false } })
    await settle()
    assert.deepEqual(events.splice(0).sort(), ['stop:client/uiPrototype', 'stop:host/uiPrototype'])
  } finally {
    await Promise.all(sides.map(runtime => runtime.dispose()))
  }
  assert.equal(form.count(), 0)
  assert.deepEqual(events.sort(), ['stop:client/rewind', 'stop:host/rewind'])
})

function observable(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of [...listeners]) fn() },
    count: () => listeners.size,
  }
}
function fixture() {
  const form = observable({ status: 'loading', value: undefined })
  const events = []
  const errors = []
  let live = 0
  let maxLive = 0
  let release
  const ctx = {
    logger: { error: error => errors.push(error) },
    plugin() {
      const number = events.filter(x => x.startsWith('mount')).length + 1
      events.push('mount' + number)
      live++
      maxLive = Math.max(live, maxLive)
      let pending
      return { dispose() {
        if (pending) return pending
        events.push('stop' + number)
        pending = (async () => {
          if (release) await release.promise
          live--
          events.push('disposed' + number)
        })()
        return pending
      } }
    },
  }
  const definition = MODULES.find(module => module.id === 'rightbarEdge')
  const manager = createModuleManager(ctx, form, [{ ...definition, plugin: { apply() {} } }])
  const accepted = enabled => form.set({ status: 'ready', value: { [definition.configKey]: enabled }, writable: true })
  return { manager, form, events, errors, accepted, live: () => live, maxLive: () => maxLive,
    blockDispose() {
      let resolve
      const promise = new Promise(done => { resolve = done })
      release = { promise, resolve }
      return resolve
    },
  }
}

test('waits for accepted settings and mounts exactly once', async () => {
  const f = fixture()
  await f.manager.whenSettled()
  assert.equal(f.live(), 0)
  f.accepted(true)
  await f.manager.whenSettled()
  f.accepted(true)
  await f.manager.whenSettled()
  assert.deepEqual(f.events, ['mount1'])
  await f.manager.dispose()
  assert.equal(f.live(), 0)
  assert.equal(f.form.count(), 0)
})

test('disabling disposes the module and enabling creates a fresh fiber', async () => {
  const f = fixture()
  f.accepted(true)
  await f.manager.whenSettled()
  f.accepted(false)
  await f.manager.whenSettled()
  assert.equal(f.live(), 0)
  f.accepted(true)
  await f.manager.whenSettled()
  assert.deepEqual(f.events, ['mount1', 'stop1', 'disposed1', 'mount2'])
  assert.equal(f.maxLive(), 1)
  await f.manager.dispose()
})

test('rapid off/on waits for old cleanup before registering again', async () => {
  const f = fixture()
  f.accepted(true)
  await f.manager.whenSettled()
  const unblock = f.blockDispose()
  f.accepted(false)
  await Promise.resolve()
  f.accepted(true)
  await Promise.resolve()
  assert.deepEqual(f.events, ['mount1', 'stop1'])
  unblock()
  await f.manager.whenSettled()
  assert.equal(f.live(), 1)
  assert.equal(f.maxLive(), 1)
  assert.deepEqual(f.events, ['mount1', 'stop1', 'disposed1', 'mount2'])
  await f.manager.dispose()
})

test('reconnecting does not discard the last accepted running configuration', async () => {
  const f = fixture()
  f.accepted(true)
  await f.manager.whenSettled()
  f.form.set({ status: 'loading', value: undefined })
  await f.manager.whenSettled()
  assert.equal(f.live(), 1)
  f.accepted(false)
  await f.manager.whenSettled()
  assert.equal(f.live(), 0)
  await f.manager.dispose()
})

test('teardown prevents subsequent preference changes from mounting a module', async () => {
  const f = fixture()
  f.accepted(true)
  await f.manager.dispose()
  f.accepted(true)
  await f.manager.whenSettled()
  assert.equal(f.live(), 0)
  assert.equal(f.form.count(), 0)
  assert.deepEqual(f.errors, [])
})

test('repeated teardown calls share the same in-flight resource cleanup', async () => {
  const f = fixture()
  f.accepted(true)
  await f.manager.whenSettled()
  const release = f.blockDispose()
  const first = f.manager.dispose()
  const second = f.manager.dispose()
  assert.equal(first, second)
  assert.equal(f.manager.whenSettled(), first)
  await Promise.resolve()
  assert.equal(f.live(), 1)
  release()
  await second
  assert.equal(f.live(), 0)
  assert.deepEqual(f.events, ['mount1', 'stop1', 'disposed1'])
})
