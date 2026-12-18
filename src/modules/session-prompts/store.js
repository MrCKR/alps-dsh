import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { MAX_TEXT } from './contract.js'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_SESSION_TEXT = 32768
const isId = id => typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,160}$/.test(id)
export const isPosition = value => value === 'system' || value === 'prefix'
export function ruleText(value, allowEmpty = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > MAX_TEXT || (!allowEmpty && !value.trim())) {
    throw new Error('Invalid rule text')
  }
  return value.trim()
}

function validate(rows, global) {
  if (!Array.isArray(rows) || rows.length > (global ? 500 : 64)) throw new Error('Too many rules')
  const ids = new Set()
  let size = 0
  for (const item of rows) {
    if (!isId(item?.id) || ids.has(item.id) || (!global && !isPosition(item.position))) throw new Error('Invalid rule')
    ids.add(item.id)
    size += ruleText(item.text).length
  }
  if (!global && size > MAX_SESSION_TEXT) throw new Error('Session rules exceed 32768 characters')
  return rows
}

function revision(sessionId, rules, favorites) {
  return createHash('sha256').update(JSON.stringify([sessionId, rules, favorites])).digest('hex')
}

function readProfile(dir, file) {
  const folder = lstatSync(dir, { throwIfNoEntry: false })
  if (folder && (!folder.isDirectory() || folder.isSymbolicLink())) throw new Error('Unsafe prompts directory')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { sessions: new Map(), favorites: [] }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('Unsafe prompts file')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (data?.version !== 1 || !Array.isArray(data.sessions)) throw new Error('Unknown prompts format')
  const sessions = new Map()
  for (const { sessionId, rules } of data.sessions) {
    if (!isId(sessionId) || sessions.has(sessionId)) throw new Error('Invalid prompts session')
    sessions.set(sessionId, validate(rules, false))
  }
  return { sessions, favorites: validate(data.favorites, true) }
}

// One profile writer. Prompt assembly reads only the last successfully renamed snapshot.
export function openStore(profileDir) {
  if (!isAbsolute(profileDir)) throw new Error('Missing profile directory')
  const dir = join(realpathSync(profileDir), 'alps-dsh')
  const file = join(dir, 'session-prompts.json')
  let { sessions, favorites } = readProfile(dir, file)
  let pending = Promise.resolve()

  function snapshot(sessionId) {
    if (!isId(sessionId)) throw new Error('Invalid session')
    const rules = sessions.get(sessionId) ?? []
    return { rules, favorites, revision: revision(sessionId, rules, favorites) }
  }

  async function commit(cmd, signal) {
    signal.throwIfAborted()
    const { sessionId, action, id, position } = cmd
    const current = snapshot(sessionId)
    if (cmd.revision !== current.revision) throw Object.assign(new Error('Rules changed'), { status: 409 })
    const global = action === 'addFavorite' || action === 'deleteFavorite'
    const rows = (global ? favorites : current.rules).slice()
    const index = rows.findIndex(item => item.id === id)
    if (action === 'deleteFavorite' || action === 'deleteRule') {
      if (index < 0) throw new Error('Rule not found')
      rows.splice(index, 1)
    } else if (action === 'addFavorite') {
      const text = ruleText(cmd.text)
      if (rows.some(item => item.text === text)) return current
      rows.push({ id: randomUUID(), text })
    } else if (action === 'saveRule') {
      if (!isPosition(position) || (id !== undefined && index < 0)) throw new Error('Invalid rule')
      rows[index < 0 ? rows.length : index] = { id: id ?? randomUUID(), position, text: ruleText(cmd.text) }
    } else throw new Error('Invalid action')
    validate(rows, global)
    const next = new Map(sessions)
    if (!global) {
      if (rows.length) next.set(sessionId, rows)
      else next.delete(sessionId)
    }
    const nextFavorites = global ? rows : favorites
    const json = JSON.stringify({ version: 1, favorites: nextFavorites,
      sessions: Array.from(next, ([sessionId, rules]) => ({ sessionId, rules })) })
    if (Buffer.byteLength(json) > MAX_BYTES) throw new Error('Prompts storage full')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (realpathSync(dir) !== dir) throw new Error('Unsafe prompts directory')
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, json, { flag: 'wx', mode: 0o600, signal })
      signal.throwIfAborted()
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
    sessions = next
    favorites = nextFavorites
    return snapshot(sessionId)
  }

  return {
    snapshot,
    rules: sessionId => sessions.get(sessionId) ?? [],
    write(cmd, signal) {
      const result = pending.then(() => commit(cmd, signal))
      pending = result.catch(() => {})
      return result
    },
    settled: () => pending,
  }
}
