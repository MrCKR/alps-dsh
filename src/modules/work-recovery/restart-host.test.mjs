import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { realpath, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const executable = process.env.DSH_NODE_EXECUTABLE
const loader = new URL('../../../test/host-runtime-loader.mjs', import.meta.url)
const target = fileURLToPath(new URL('./restart.host.mjs', import.meta.url))
test('installed Cordis Host hands off one prepared turn to a second process and does not replay it on the third', {
  skip: !executable || !process.env.DSH_INSTALL_DIR,
}, async () => {
  const base = await realpath(tmpdir())
  const profile = await mkdtemp(join(base, 'alps-restart-host-'))
  try {
    for (const stage of ['prepare', 'recover', 'verify']) {
      const child = spawnSync(executable, ['--import', loader.href, target, profile, stage], {
        stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 15000,
      })
      if (child.error) throw child.error
      assert.equal(child.status, 0, stage)
    }
  } finally {
    assert.equal(dirname(profile), base)
    assert.equal(await realpath(profile), profile)
    await rm(profile, { recursive: true, force: true })
  }
})
