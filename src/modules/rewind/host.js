import { join } from 'node:path'
import { homedir } from 'node:os'
import { install, inject } from '../../../third-party/rewind/src/index.mjs'

export { inject }
export const name = 'my-dsh-rewind-runtime'

/** Fixed upstream engine, with local namespace/receipt adaptations documented. */
export async function apply(ctx) {
  const storageDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-data', 'my-dsh', 'rewind-v1')
  await install(ctx, { storageDir })
}
