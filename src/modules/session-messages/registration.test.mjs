import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'

// Exercise the actual built bundle without connecting to a profile, network or model.
const runtime = process.env.DSH_NODE_EXECUTABLE
const loader = new URL('../../../test/host-runtime-loader.mjs', import.meta.url)
const fixture = new URL('./registration.host.mjs', import.meta.url)
test('installed DSH accepts the built collaboration tools and releases all registrations', {
  skip: !runtime || !process.env.DSH_INSTALL_DIR,
}, () => {
  const result = spawnSync(runtime, ['--import', loader.href, fileURLToPath(fixture)], {
    stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 20000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0)
})
