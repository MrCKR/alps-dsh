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
  // A new child always follows the current depth of its parent.
  const parent = rows.get(source)
  if (parent && parent.depth + 1 !== depth) return false
  rows.set(id, Object.freeze({ source, depth, order: rows.size + 1 }))
  return true
}

// source is the current parent. Only moved sessions need a separate creator
// (null for a manually created root). Map order remains stable across moves.
function planMove(rows, { id, from, parent }) {
  const prior = rows.get(id)
  if ((prior?.source ?? null) !== from || from === parent) throw new Error('Stale parent')
  const children = new Map()
  for (const [child, row] of rows) {
    if (!children.has(row.source)) children.set(row.source, [])
    children.get(row.source).push(child)
  }
  const changes = new Map()
  function visit(key, depth) {
    if (key === parent || depth > 2 || changes.has(key)) throw new Error('Invalid session depth')
    const row = rows.get(key)
    const moved = key === id ? { source: parent, creator: row?.creator === undefined ? from : row.creator,
      order: row?.order ?? rows.size + 1 } : row
    changes.set(key, Object.freeze({ ...moved, depth }))
    for (const child of children.get(key) ?? []) visit(child, depth + 1)
  }
  visit(id, parent === null ? 0 : (rows.get(parent)?.depth ?? 0) + 1)
  return changes
}

export function validView(view) {
  if (!validId(view?.id)) return false
  const fields = Object.keys(view).filter(key => key !== 'id')
  return fields.length > 0 && fields.every(key => (key === 'collapsed' || key === 'detached') && typeof view[key] === 'boolean')
}

function restore(root) {
  const rows = new Map()
  const views = new Map()
  const failures = new Map()
  const { file, exists } = checkedPath(root, false)
  if (!exists) return { rows, views, failures }
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const v2 = data?.version === 2 && Array.isArray(data.views)
  if ((!v2 && data?.version !== 1) || !Array.isArray(data.rows)) throw new Error('Invalid session tree')
  for (const { id, source, depth, creator } of data.rows) {
    if (!validId(id) || rows.has(id) || source === id || !(validId(source) || (v2 && source === null))
      || !Number.isInteger(depth) || depth < 0 || depth > 2 || (source === null) !== (depth === 0)
      || (creator !== undefined && (!v2 || creator === id || !(creator === null || validId(creator))))) throw new Error('Invalid session relation')
    rows.set(id, Object.freeze({ source, depth, order: rows.size + 1, ...(creator !== undefined && { creator }) }))
  }
  for (const { source, depth } of rows.values()) {
    if (rows.has(source) && rows.get(source).depth + 1 !== depth) throw new Error('Invalid session depth')
  }
  for (const view of data.views ?? []) {
    const { rank, ...flags } = view
    if (views.has(view.id) || !validId(view.id) || (rank !== undefined && (!Number.isSafeInteger(rank) || rank < 0))
      || ((rank === undefined || Object.keys(flags).length > 1) && !validView(flags))) throw new Error('Invalid session view')
    views.set(view.id, view)
  }
  for (const { id, token } of data.failures ?? []) {
    if (!validId(id) || !validId(token) || failures.has(id)) throw new Error('Invalid failure marker')
    failures.set(id, token)
  }
  return { rows, views, failures }
}

async function save(root, rows, views, failures) {
  const version = [...rows.values()].some(row => row.creator !== undefined) ? 2 : 1
  const data = JSON.stringify({ version, rows: Array.from(rows, ([id, { source, depth, creator }]) => ({ id, source, depth, creator })),
    views: [...views.values()], failures: Array.from(failures, ([id, token]) => ({ id, token })) })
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
  let failures = new Map()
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
    failures = data.failures
  } catch {
    // Never overwrite a corrupt file, an unknown format, or data behind a link.
    root = undefined
    warn()
  }
  let pending = Promise.resolve()
  // Capture errors even if the conversation is already open. A stale menu
  // action can acknowledge only the failure visible when the menu was drawn.
  function saveFailures() {
    if (root) pending = pending.then(() => save(root, rows, views, failures)).catch(warn)
  }
  function fail(ids) {
    if (!ids.length || !ids.every(validId)) return
    for (const id of ids) failures.set(id, randomUUID())
    saveFailures()
  }
  function clearFailure(id) {
    if (failures.delete(id)) saveFailures()
  }
  function acknowledge(id, token, guard) {
    const write = pending.then(async () => {
      guard()
      if (!root || failures.get(id) !== token) throw new Error('Failure changed or storage unavailable')
      const next = new Map(failures)
      next.delete(id)
      await save(root, rows, views, next)
      if (failures.get(id) === token) failures.delete(id)
    })
    pending = write.catch(() => {})
    return write
  }
  let saved = rows.size
  const creating = new Map()
  let moving
  function reserve(source) {
    if (moving?.has(source)) throw new Error('Session is moving. Retry creation.')
    creating.set(source, (creating.get(source) ?? 0) + 1)
    return () => {
      const remaining = creating.get(source) - 1
      if (remaining) creating.set(source, remaining)
      else creating.delete(source)
    }
  }
  function move(command, guard) {
    const write = pending.then(async () => {
      if (!root) throw new Error('Storage unavailable')
      const changes = planMove(rows, command)
      guard(changes)
      for (const key of changes.keys()) if (creating.has(key)) throw new Error('Creation in progress')
      moving = changes
      try {
        const next = new Map(rows)
        for (const [key, row] of changes) next.set(key, row)
        const nextViews = new Map(views)
        const view = views.get(command.id)
        if (view) nextViews.set(view.id, { id: view.id, collapsed: view.collapsed, detached: false })
        await save(root, next, nextViews, failures)
        // Keep unrelated sessions recorded while the file was being written.
        for (const [key, row] of changes) rows.set(key, row)
        views = nextViews
        return changes.get(command.id).depth
      } finally { moving = undefined }
    })
    pending = write.catch(() => {})
    return write
  }
  function sort(ids, parent, check) {
    const write = pending.then(async () => {
      if (!root) throw new Error('Storage unavailable')
      check(new Set(parent ? [parent, ...ids] : ids))
      const next = new Map(views)
      for (const [rank, id] of ids.entries()) {
        if ((rows.get(id)?.source ?? null) !== parent || views.get(id)?.detached) throw new Error('Expected siblings')
        next.set(id, { ...views.get(id), id, rank })
      }
      await save(root, rows, next, failures)
      views = next
    })
    pending = write.catch(() => {})
    return write
  }
  function enqueue(view, guard) {
    const write = pending.then(async () => {
      if (view) guard()
      if (!view && saved === rows.size) return
      const count = rows.size
      const next = view ? new Map(views) : views
      if (view) next.set(view.id, { ...next.get(view.id), ...view })
      try {
        if (!root) throw new Error('Storage unavailable')
        await save(root, rows, next, failures)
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
    failure: id => failures.get(id),
    fail, clearFailure, acknowledge,
    update: enqueue,
    move, reserve, sort,
    record(id, { source, depth }) {
      if (!insert(rows, id, source, depth) || !root) return pending
      return enqueue()
    },
    flush: () => pending,
  }
}
