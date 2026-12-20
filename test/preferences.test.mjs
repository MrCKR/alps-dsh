import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { setModuleEnabled } from '../src/platform/preferences.js'
import { MODULES } from '../src/shared/modules.js'

const built = await build({
  entryPoints: [fileURLToPath(new URL('../src/platform/SettingsPage.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', external: ['react'],
  loader: { '.css': 'text' }, write: false,
})
function pageFixture(initial, saveSwitch = async () => true) {
  const state = []
  const refs = []
  let stateIndex = 0
  let refIndex = 0
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) }),
    useState: initialValue => {
      const index = stateIndex++
      if (!(index in state)) state[index] = initialValue
      return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next }]
    },
    useRef: initialValue => {
      const index = refIndex++
      return refs[index] ??= { current: initialValue }
    },
  }
  const module = { exports: {} }
  new Function('require', 'module', built.outputFiles[0].text)(() => React, module)
  let snapshot = initial
  const t = (key, params) => key + (params?.message ? ': ' + params.message : '')
  const render = () => {
    stateIndex = 0
    refIndex = 0
    return module.exports.SettingsPage({ usePreferences: select => select(snapshot), saveSwitch, t })
  }
  return { render, setSnapshot: value => { snapshot = value } }
}
function elements(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(child => elements(child, predicate))
  if (!tree || typeof tree !== 'object') return []
  return [...(predicate(tree) ? [tree] : []), ...tree.children.flatMap(child => elements(child, predicate))]
}
const switches = tree => elements(tree, item => item.props.role === 'switch')
const alerts = tree => elements(tree, item => item.props.role === 'alert')
const ready = enabled => ({ status: 'ready', value: { sessionMessagesEnabled: enabled }, writable: true, revision: 1 })

test('settings page exposes only module switches and ignores retired preferences', () => {
  const saved = ready(true)
  const f = pageFixture({ ...saved, value: { ...saved.value, workRecoveryEnabled: true, rightbarEdgeEnabled: true, sessionTreeEnabled: true, workRecoveryAutoEnabled: true } })
  const tree = f.render()
  assert.deepEqual(switches(tree).map(button => button.props['aria-label']), MODULES.map(row => row.titleKey))
  assert.equal(switches(pageFixture(ready(false)).render()).length, MODULES.length)
  assert.ok(!switches(tree).some(button => button.props['aria-label'] === 'module.rightbarEdge.title'))
  assert.ok(!switches(tree).some(button => button.props['aria-label'] === 'module.workRecoveryAuto.title'))
  assert.ok(!switches(tree).some(button => button.props['aria-label'] === 'module.sessionCreate.title'))
  assert.equal(switches(tree)[0].props['aria-checked'], true)
  assert.equal(elements(tree, item => item.type === 'input' || item.type === 'select').length, 0)
  assert.equal(elements(tree, item => item.type === 'button' && item.props.role !== 'switch').length, 0)
})

test('Gemini Web settings appear only after the opt-in is accepted', async () => {
  const saved = []
  const f = pageFixture(ready(false), async (key, value) => { saved.push([key, value]); return true })
  const panels = () => elements(f.render(), item => item.props.key === 'geminiWebSettings')
  const button = switches(f.render()).find(item => item.props['aria-label'] === 'module.geminiWeb.title')
  assert.equal(button.props['aria-checked'], false)
  await button.props.onClick()
  assert.deepEqual(saved, [['geminiWebEnabled', true]])
  assert.equal(panels().length, 0)
  f.setSnapshot({ ...ready(false), value: { geminiWebEnabled: true } })
  assert.equal(panels().length, 1)
  f.setSnapshot(ready(false))
  assert.equal(panels().length, 0)
})

test('WeCom Bot settings appear only after the opt-in is accepted', async () => {
  const saved = []
  const f = pageFixture(ready(false), async (key, value) => { saved.push([key, value]); return true })
  const panels = () => elements(f.render(), item => item.props.key === 'wecomBotSettings')
  const button = switches(f.render()).find(item => item.props['aria-label'] === 'module.wecomBot.title')
  assert.equal(button.props['aria-checked'], false)
  await button.props.onClick()
  assert.deepEqual(saved, [['wecomBotEnabled', true]])
  assert.equal(panels().length, 0)
  f.setSnapshot({ ...ready(false), value: { wecomBotEnabled: true } })
  assert.equal(panels().length, 1)
  f.setSnapshot(ready(false))
  assert.equal(panels().length, 0)
})

test('Godot Web settings show the prior value and save new choices under the new key', async () => {
  const definition = MODULES.find(module => module.id === 'godotWeb')
  const saved = []
  const current = { ...ready(true), value: { [definition.legacyConfigKey]: true } }
  const f = pageFixture(current, async (key, enabled) => { saved.push([key, enabled]); return true })
  const getSwitch = () => switches(f.render()).find(button => button.props['aria-label'] === definition.titleKey)
  assert.equal(getSwitch().props['aria-checked'], true)
  await getSwitch().props.onClick()
  assert.deepEqual(saved, [[definition.configKey, false]])
  f.setSnapshot({ ...current, value: { ...current.value, [definition.configKey]: false } })
  assert.equal(getSwitch().props['aria-checked'], false)
})

test('switch remains at the accepted value until Host confirms, then follows shared state', async () => {
  let resolve
  const saved = new Promise(done => { resolve = done })
  let calls = 0
  const f = pageFixture(ready(true), async (key, enabled) => {
    calls++
    assert.equal(key, 'sessionMessagesEnabled')
    assert.equal(enabled, false)
    return await saved
  })
  const button = switches(f.render())[0]
  const pending = button.props.onClick()
  await button.props.onClick()
  assert.equal(calls, 1, 'same-frame double click must not submit twice')
  const waiting = switches(f.render())[0]
  assert.equal(waiting.props.disabled, true)
  assert.equal(waiting.props['aria-checked'], true)
  f.setSnapshot(ready(false))
  resolve(true)
  await pending
  const accepted = switches(f.render())[0]
  assert.equal(accepted.props['aria-checked'], false)
  assert.equal(accepted.props.disabled, false)
  assert.equal(alerts(f.render()).length, 0)
})

test('Host rejection is visible and does not pretend to save the switch', async () => {
  const f = pageFixture(ready(true), async () => false)
  await switches(f.render())[0].props.onClick()
  assert.equal(switches(f.render())[0].props['aria-checked'], true)
  assert.equal(alerts(f.render()).length, 1)
})

test('transport errors are visible and release the busy state for retry', async () => {
  const f = pageFixture(ready(true), async () => { throw new Error('connection lost') })
  await switches(f.render())[0].props.onClick()
  assert.equal(alerts(f.render()).length, 1)
  assert.equal(switches(f.render())[0].props.disabled, false)
})

test('loading, unavailable and read-only snapshots cannot be edited', async () => {
  for (const snapshot of [
    { status: 'loading', writable: false },
    { status: 'unavailable', writable: false },
    { ...ready(true), writable: false },
  ]) {
    let writes = 0
    const f = pageFixture(snapshot, async () => { writes++; return true })
    const button = switches(f.render())[0]
    assert.equal(button.props.disabled, true)
    await button.props.onClick()
    assert.equal(writes, 0)
  }
})

test('preference boundary only writes declared boolean fields', async () => {
  const writes = []
  const form = { set: async (...args) => { writes.push(args); return true } }
  assert.equal(await setModuleEnabled(form, 'sessionMessagesEnabled', false), true)
  await assert.rejects(setModuleEnabled(form, 'width', true), TypeError)
  await assert.rejects(setModuleEnabled(form, 'sessionMessagesEnabled', 'false'), TypeError)
  assert.deepEqual(writes, [['sessionMessagesEnabled', false]])
})
