import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const executable = process.env.DSH_NODE_EXECUTABLE
if (!executable || !process.env.DSH_INSTALL_DIR) {
  throw new Error('Run inside DSH or set DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR for the installed runtime.')
}
const testDir = new URL('../test/', import.meta.url)
const paths = name => fileURLToPath(new URL(name, testDir))
const test = spawnSync(executable, ['--import', new URL('host-runtime-loader.mjs', testDir).href, paths('project-plugins.host.mjs')], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true,
})
if (test.error) throw test.error
process.exitCode = test.status ?? 1
