import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { MODULES } from '../../shared/modules.js'
import { createModuleManager } from '../../platform/module-manager.js'

test('session rules start empty by default and toggle independently on both sides', async () => {
  const definition = MODULES.find(entry => entry.id === 'sessionPrompts')
  assert.equal(definition.runtime, 'both')
  assert.equal(definition.defaultEnabled, true)
  const another = MODULES.find(entry => entry.id === 'sessionMessages')
  for (const side of ['client', 'host']) {
    const events = []
    let change
    const value = { sessionMessagesEnabled: true, sessionPromptsEnabled: true }
    const manager = createModuleManager({ plugin({ name }) {
      events.push(name)
      return { dispose() { events.push(`-${name}`) } }
    } }, {
      getSnapshot: () => ({ status: 'ready', value }),
      subscribe(fn) { change = fn; return () => { change = null } },
    }, [another, definition].map(d => ({ ...d, plugin: { name: `${side}/${d.id}` } })))
    await manager.whenSettled()
    value.sessionPromptsEnabled = false
    change()
    await manager.whenSettled()
    assert.deepEqual(events, [`${side}/sessionMessages`, `${side}/sessionPrompts`, `-${side}/sessionPrompts`])
    await manager.dispose()
    assert.equal(change, null)
  }
})

test('installed DSH assembles the built rules in isolation', {
  skip: !process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_INSTALL_DIR,
}, () => {
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, [
    '--import', new URL('../../../test/host-runtime-loader.mjs', import.meta.url).href,
    fileURLToPath(new URL('runtime.fixture.mjs', import.meta.url)),
  ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30000, windowsHide: true, stdio: 'inherit' })
  if (result.error) throw result.error
  assert.equal(result.status, 0)
})
