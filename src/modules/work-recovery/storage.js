import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'

const maxBytes = 16 * 1024 * 1024
export const validId = value => typeof value === 'string' && /^[\w:-]{1,128}$/.test(value)

// Separate live checkpoints from a user-selected restart so that shutdown events
// cannot silently replace the plan. One write queue owns both files.
export function recoveryFiles(profile) {
  let pending = Promise.resolve()
  async function pathFor(key) {
    if (!['checkpoint', 'restart'].includes(key) || !profile || !isAbsolute(profile)) throw new Error('Invalid recovery storage')
    const base = join(await realpath(profile), 'alps-dsh')
    await mkdir(base, { recursive: true, mode: 0o700 })
    const dir = await lstat(base)
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Unsafe recovery directory')
    const path = join(base, `work-${key}.json`)
    const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)) throw new Error('Unsafe recovery file')
    return { path, exists: Boolean(stat) }
  }
  function serialize(operation) {
    const next = pending.then(operation)
    pending = next.catch(() => {})
    return next
  }
  return {
    read: key => serialize(async () => {
      const { path, exists } = await pathFor(key)
      if (!exists) return null
      const record = JSON.parse(await readFile(path, 'utf8'))
      if (record.version !== 1 || !validId(record.ticket) || typeof record.boot !== 'string' || !Number.isFinite(record.time)
        || !Array.isArray(record.items) || !record.items.every(row => validId(row.id) && Number.isSafeInteger(row.turn)
          && Number.isSafeInteger(row.seq) && ['session', 'child', 'subagent'].includes(row.kind))
        || new Set(record.items.map(row => row.id)).size !== record.items.length) throw new Error('Invalid recovery record')
      return record
    }),
    write(key, record) {
      const text = JSON.stringify({ ...record, version: 1 })
      return serialize(async () => {
        if (Buffer.byteLength(text) > maxBytes) throw new Error('Recovery record too large')
        const { path } = await pathFor(key)
        const temp = `${path}.${randomUUID()}.tmp`
        const handle = await open(temp, 'wx', 0o600)
        try {
          try { await handle.writeFile(text, 'utf8'); await handle.sync() } finally { await handle.close() }
          await pathFor(key)
          await rename(temp, path)
        } catch (error) {
          await unlink(temp).catch(() => {})
          throw error
        }
      })
    },
    remove: key => serialize(async () => {
      const { path, exists } = await pathFor(key)
      if (exists) await unlink(path)
    }),
    flush: () => pending,
  }
}
