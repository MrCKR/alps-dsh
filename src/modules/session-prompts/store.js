import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { MAX_TEXT } from './contract.js'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_SESSION_TEXT = 32768
const isId = id => typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,160}$/.test(id)
const isMode = mode => mode === 'auto' || mode === 'off'
const empty = { mode: 'auto', rules: [], undo: null, generation: 0 }
export const isPosition = value => value === 'system' || value === 'prefix'
export function ruleText(value, allowEmpty = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > MAX_TEXT || (!allowEmpty && !value.trim())) {
    throw new Error('Invalid rule text')
  }
  return value.trim()
}

function reasonText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 240 || value.includes('\0')) throw new Error('Invalid reason')
  return value.trim()
}

function validate(rows, global) {
  if (!Array.isArray(rows) || rows.length > (global ? 500 : 64)) throw new Error('Too many rules')
  const ids = new Set()
  let size = 0
  for (const item of rows) {
    if (!isId(item?.id) || ids.has(item.id)) throw new Error('Invalid rule')
    if (!global && (!isPosition(item.position) || !['user', 'ai'].includes(item.author) || typeof item.locked !== 'boolean')) {
      throw new Error('Invalid rule')
    }
    ids.add(item.id)
    size += ruleText(item.text).length
  }
  if (!global && size > MAX_SESSION_TEXT) throw new Error('Session rules exceed 32768 characters')
}

function publicRule({ id, position, text, author, locked }) {
  return { id, position, text, author, locked }
}

// Only the latest AI edit has an inverse. Restoring an update also restores the original author.
function revert(rules, undo) {
  const { action, index, before, ruleId } = undo
  const current = rules[index]
  if (!isId(undo.id) || !isId(ruleId) || !Number.isInteger(index) || index < 0 || index > rules.length
    || !['add', 'update', 'delete'].includes(action)) throw new Error('Invalid undo')
  reasonText(undo.reason)
  if (action !== 'delete' && (current?.id !== ruleId || (current.locked && current.author !== 'user'))) throw new Error('Invalid undo target')
  if (action === 'add') {
    if (current.author !== 'ai' || before !== null) throw new Error('Invalid undo target')
    rules.splice(index, 1)
  } else {
    if (before?.id !== ruleId || (before.locked && before.author !== 'user') || (action === 'update' && current.author !== before.author)) {
      throw new Error('Invalid undo source')
    }
    rules.splice(index, action === 'update' ? 1 : 0, publicRule(before))
  }
}

function readProfile(dir, file) {
  const folder = lstatSync(dir, { throwIfNoEntry: false })
  if (folder && (!folder.isDirectory() || folder.isSymbolicLink())) throw new Error('Unsafe prompts directory')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { sessions: new Map(), favorites: [] }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('Unsafe prompts file')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (![1, 2].includes(data?.version) || !Array.isArray(data.sessions)) throw new Error('Unknown prompts format')
  const sessions = new Map()
  for (const row of data.sessions) {
    const { sessionId } = row
    if (!isId(sessionId) || sessions.has(sessionId) || !Array.isArray(row.rules)) throw new Error('Invalid prompts session')
    const { undo, generation } = data.version === 1 ? empty : row
    const mode = data.version === 1 ? 'auto' : row.mode === 'manual' ? 'off' : row.mode
    if (!isMode(mode) || !Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid prompts session')
    const rules = row.rules.map(rule => data.version === 1
      ? publicRule({ ...rule, author: 'user', locked: true }) : publicRule(rule))
    validate(rules, false)
    if (undo !== null) {
      const previous = rules.slice()
      revert(previous, undo)
      validate(previous, false)
    }
    // Keep v2 readable by the previous release. An explicitly protected AI rule
    // transfers to the user. A former unlock never grants access to user text.
    for (const rule of rules) {
      if (rule.locked) rule.author = 'user'
      rule.locked = rule.author === 'user'
    }
    if (undo?.before?.author === 'user') undo.before.locked = true
    sessions.set(sessionId, { mode, rules, undo, generation })
  }
  validate(data.favorites, true)
  return { sessions, favorites: data.favorites.map(({ id, text }) => ({ id, text })) }
}

// Separate allowlists prevent a client-provided actor, lock or confirmation overriding policy.
const manualFields = {
  saveRule: ['id', 'position', 'text'], deleteRule: ['id'], addFavorite: ['text'], deleteFavorite: ['id'],
  setMode: ['mode'], undo: ['id'],
}
const aiFields = { add: ['text', 'position'], update: ['id', 'text', 'position'], delete: ['id'] }
function checkFields(cmd, ai) {
  const fields = ai ? aiFields : manualFields
  if (typeof cmd.action !== 'string' || !Object.hasOwn(fields, cmd.action)) throw new Error('Invalid action')
  const allowed = ['sessionId', 'revision', 'action', ...fields[cmd.action]]
  if (ai) allowed.push('reason')
  if (Object.keys(cmd).some(key => cmd[key] !== undefined && !allowed.includes(key))) throw new Error('Invalid rule parameters')
}

function applyAI(state, cmd, confirmed) {
  const { rules, mode } = state
  const { id, action } = cmd
  const reason = reasonText(cmd.reason)
  if (mode === 'off') throw new Error('AI rule management is disabled')
  const index = action === 'add' ? rules.length : rules.findIndex(rule => rule.id === id)
  if (index < 0) throw new Error('Rule not found')
  const before = rules[index] ?? null
  if (before && before.author !== 'ai') throw new Error('User rules are read-only')
  const position = cmd.position === undefined ? before?.position : cmd.position
  if (!isPosition(position)) throw new Error('Invalid position')
  if (confirmed !== true && (before?.position === 'system' || position === 'system')) {
    throw new Error('Confirmation required')
  }
  if (action === 'delete') {
    rules.splice(index, 1)
  } else {
    const text = ruleText(cmd.text === undefined ? before?.text : cmd.text)
    if (before && text === before.text && position === before.position) throw new Error('No rule change')
    if (rules.some(rule => rule.position === position && rule.text === text)) throw new Error('Duplicate rule')
    rules[index] = { id: before?.id ?? randomUUID(), position, text, author: before?.author ?? 'ai', locked: false }
  }
  state.undo = { id: randomUUID(), action, reason, index, ruleId: before?.id ?? rules[index].id, before }
}

function applyManual(state, cmd) {
  const { rules } = state
  const { id, action, position } = cmd
  if (action === 'setMode') {
    if (!isMode(cmd.mode)) throw new Error('Invalid mode')
    state.mode = cmd.mode
    return
  }
  if (action === 'undo') {
    if (!state.undo || id !== state.undo.id) throw new Error('Undo unavailable')
    revert(rules, state.undo)
  } else {
    const index = rules.findIndex(rule => rule.id === id)
    if (index < 0 && (action !== 'saveRule' || id !== undefined)) throw new Error('Rule not found')
    if (action === 'deleteRule') rules.splice(index, 1)
    else if (action === 'saveRule') {
      if (!isPosition(position)) throw new Error('Invalid position')
      rules[index < 0 ? rules.length : index] = { id: id ?? randomUUID(), position, text: ruleText(cmd.text), author: 'user', locked: true }
    } else throw new Error('Invalid action')
  }
  state.undo = null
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
    const state = sessions.get(sessionId) ?? empty
    const { mode, rules, undo } = state
    const revision = createHash('sha256').update(JSON.stringify([sessionId, state, favorites])).digest('hex')
    const target = undo && (undo.action === 'delete' ? undo.before : rules[undo.index])
    return {
      revision, mode, rules: rules.map(publicRule), favorites: favorites.map(item => ({ ...item })),
      undo: undo && { id: undo.id, action: undo.action, reason: undo.reason, ruleId: undo.ruleId,
        text: target.text, position: target.position },
    }
  }

  async function commit(cmd, signal, ai, confirmed) {
    signal.throwIfAborted()
    checkFields(cmd, ai)
    const { sessionId, action, id } = cmd
    const current = snapshot(sessionId)
    if (cmd.revision !== current.revision) throw Object.assign(new Error('Rules changed'), { status: 409 })
    const next = new Map(sessions)
    let nextFavorites = favorites
    if (action === 'addFavorite' || action === 'deleteFavorite') {
      nextFavorites = favorites.slice()
      if (action === 'deleteFavorite') {
        const index = favorites.findIndex(item => item.id === id)
        if (index < 0) throw new Error('Rule not found')
        nextFavorites.splice(index, 1)
      } else {
        const text = ruleText(cmd.text)
        if (favorites.some(item => item.text === text)) return current
        nextFavorites.push({ id: randomUUID(), text })
      }
      validate(nextFavorites, true)
    } else {
      const previous = sessions.get(sessionId) ?? empty
      const state = { ...previous, rules: previous.rules.slice(), generation: previous.generation + 1 }
      if (ai) applyAI(state, cmd, confirmed)
      else applyManual(state, cmd)
      validate(state.rules, false)
      next.set(sessionId, state)
    }
    const json = JSON.stringify({ version: 2, favorites: nextFavorites,
      sessions: Array.from(next, ([sessionId, state]) => ({ sessionId, ...state })) })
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

  function enqueue(command, signal, ai, confirmed) {
    const cmd = { ...command }
    const result = pending.then(() => commit(cmd, signal, ai, confirmed))
    pending = result.catch(() => {})
    return result
  }
  return {
    snapshot,
    rules: sessionId => sessions.get(sessionId)?.rules.map(publicRule) ?? [],
    mode: sessionId => sessions.get(sessionId)?.mode ?? 'auto',
    generation: sessionId => sessions.get(sessionId)?.generation ?? 0,
    write: (cmd, signal) => enqueue(cmd, signal, false, false),
    writeAI: (cmd, signal, confirmed = false) => enqueue(cmd, signal, true, confirmed),
    settled: () => pending,
  }
}
