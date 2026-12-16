import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const MAX_BYTES = 8 * 1024 * 1024
const FILE = 'session-tree.json'
export const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,128}$/.test(id)

function checkedPath(root, create) {
  const dir = join(root, 'alps-dsh')
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const directory = lstatSync(dir, { throwIfNoEntry: false })
  if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new Error('Unsafe tree directory')
  const file = join(dir, FILE)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES)) throw new Error('Unsafe tree data')
  return { file, exists: Boolean(stat) }
}

function insert(rows, id, source, depth) {
  if (!validId(id) || !validId(source) || id === source || rows.has(id)
    || !Number.isSafeInteger(depth) || depth < 1 || depth > 2) return false
  // Records are immutable and ordered by creation. A known parent must precede its child.
  const parent = rows.get(source)
  if (parent && parent.depth + 1 !== depth) return false
  rows.set(id, Object.freeze({ source, depth, order: rows.size + 1 }))
  return true
}

export function validView(view) {
  if (!validId(view?.id)) return false
  const fields = Object.keys(view).filter(key => key !== 'id')
  return fields.length > 0 && fields.every(key => (key === 'collapsed' || key === 'detached') && typeof view[key] === 'boolean')
}

function restore(root) {
  const rows = new Map()
  const views = new Map()
  const { file, exists } = checkedPath(root, false)
  if (!exists) return { rows, views }
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (data?.version !== 1 || !Array.isArray(data.rows)) throw new Error('Invalid session tree')
  for (const row of data.rows) {
    if (!insert(rows, row?.id, row?.source, row?.depth)) throw new Error('Invalid session relation')
  }
  for (const { source, depth } of rows.values()) {
    if (rows.has(source) && rows.get(source).depth + 1 !== depth) throw new Error('Invalid session depth')
  }
  for (const view of data.views ?? []) {
    if (!validView(view) || views.has(view.id)) throw new Error('Invalid session view')
    views.set(view.id, view)
  }
  return { rows, views }
}

async function save(root, rows, views) {
  const data = JSON.stringify({ version: 1, rows: Array.from(rows, ([id, { source, depth }]) => ({ id, source, depth })), views: [...views.values()] })
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('Session tree too large')
  const { file } = checkedPath(root, true)
  const temp = `${file}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally { await handle.close() }
    checkedPath(root, false)
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/** Synchronous depth lookups keep creation limits effective immediately after a restart. */
export function createTreeStore(ctx) {
  let root
  let rows = new Map()
  let views = new Map()
  let warned = false
  const warn = () => {
    if (warned) return
    warned = true
    ctx.logger?.warn?.('Session tree storage unavailable. New relations remain in memory only.')
  }
  try {
    const directory = ctx.profileContext?.dir
    if (!directory || !isAbsolute(directory)) throw new Error('Missing profile directory')
    root = realpathSync(directory)
    const data = restore(root)
    rows = data.rows
    views = data.views
  } catch {
    // Never overwrite a corrupt file, an unknown format, or data behind a link.
    root = undefined
    warn()
  }
  let pending = Promise.resolve()
  let saved = rows.size
  function enqueue(view, guard) {
    const write = pending.then(async () => {
      if (view) guard()
      if (!view && saved === rows.size) return
      const count = rows.size
      const next = view ? new Map(views) : views
      if (view) next.set(view.id, { ...next.get(view.id), ...view })
      try {
        if (!root) throw new Error('Storage unavailable')
        await save(root, rows, next)
        views = next
        saved = count
      } catch (error) {
        warn()
        if (view) throw error
      }
    })
    pending = write.catch(() => {})
    return view ? write : pending
  }
  return {
    get: id => rows.get(id),
    view: id => views.get(id),
    update: enqueue,
    record(id, { source, depth }) {
      if (!insert(rows, id, source, depth) || !root) return pending
      return enqueue()
    },
    flush: () => pending,
  }
}
