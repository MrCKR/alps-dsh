import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { Mode } from './contracts.ts'

const errors = new Set(['AUTH','STALE','OFFLINE','TIMEOUT','PROTOCOL','RATE_LIMIT','ABORTED','INVALID','BUSY','FORBIDDEN','STORAGE','UNAVAILABLE','DRAFT','MODE_CHANGED','FAILED','PORT','NO_IMAGE','NO_VIDEO','NO_MUSIC','UPLOAD','DOWNLOAD','UNSUPPORTED'])
export function failure(code: string) { return Object.assign(new Error(code), { code }) }
export function codeOf(e: any): string {
  if (errors.has(e?.code)) return e.code
  return e?.name === 'AbortError' ? 'ABORTED' : e?.name === 'TimeoutError' ? 'TIMEOUT' : 'FAILED'
}
export function requireValid(condition: unknown, code = 'INVALID'): asserts condition {
  if (!condition) throw failure(code)
}
export const isProfile = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{1,100}$/.test(s)
export const isAlias = (s: unknown): s is string => typeof s === 'string' && s.length <= 32 && s.trim().length > 0 && !/[\p{C}]/u.test(s)
export const isEffort = (s: unknown) => typeof s === 'string' && ['off', 'low', 'medium', 'high'].includes(s)
export const isTimeout = (s: number) => Number.isInteger(s) && s >= 30 && s <= 600
export const isModelId = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s)
export const isMode = (s: unknown): s is Mode => s === 'stream' || s === 'chat' || s === 'task'
export type Account = {
  binding: string, profile: string, alias: string, identity: string, mode: Mode,
  enabled: boolean, effort: string, timeout: number, tools: boolean, disabled: string[]
}
export type AccountStore = { read(): Account[], save(rows: Account[]): void }

// Persist only durable preferences. A new binding always receives a fresh namespace,
// even when a previous binding to this exact Chrome profile has been removed.
function preferences(rows: Account[]): Account[] {
  requireValid(Array.isArray(rows) && rows.length <= 16)
  const profiles = new Set(), ids = new Set()
  // Version 1 accounts created before the mode selector used streaming exclusively.
  return rows.map(({binding, profile, alias, identity, enabled, mode = 'stream', effort, timeout, tools, disabled}) => {
    requireValid(isMode(mode))
    requireValid(typeof binding === 'string' && /^[0-9a-f]{32}$/.test(binding) && !ids.has(binding))
    requireValid(isProfile(profile) && !profiles.has(profile) && isAlias(alias))
    requireValid(typeof identity === 'string' && /^[a-f0-9]{64}$/i.test(identity))
    requireValid(typeof enabled === 'boolean' && typeof tools === 'boolean' && isTimeout(timeout) && isEffort(effort))
    requireValid(Array.isArray(disabled) && disabled.length <= 256 && disabled.every(isModelId))
    profiles.add(profile)
    ids.add(binding)
    return { binding, profile, alias, identity, enabled, mode, effort, timeout, tools, disabled }
  })
}

// Writes are infrequent and bounded. The synchronous commit also prevents concurrent
// settings updates for two accounts from replacing each other's changes.
export function accountStore(root: string): AccountStore {
  return profileStore(root, 'gemini-web.json', 'accounts', preferences, [])
}

export function profileStore<T>(root: string, name: 'gemini-web.json' | 'gemini-web-images.json' | 'gemini-web-colab.json', field: string,
  validate: (value: any) => T, empty: T) {
  const cap = 384 * 1024
  function paths(create: boolean) {
    requireValid(root && isAbsolute(root))
    const dir = join(root, 'alps-dsh')
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    if (folder) requireValid(folder.isDirectory() && !folder.isSymbolicLink())
    const file = join(dir, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat) requireValid(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= cap)
    return { file, exists: !!stat }
  }
  return {
    read() {
      try {
        const {file, exists} = paths(false)
        if (!exists) return empty
        const data = JSON.parse(readFileSync(file, 'utf8'))
        requireValid(data.version === 1)
        return validate(data[field])
      } catch { throw failure('STORAGE') }
    },
    save(value: T) {
      try {
        const data = JSON.stringify({version: 1, [field]: validate(value)})
        requireValid(Buffer.byteLength(data) <= cap)
        const {file} = paths(true)
        const temp = `${file}.${randomUUID()}.tmp`
        const fd = openSync(temp, 'wx', 0o600)
        try {
          try { writeFileSync(fd, data); fsyncSync(fd) } finally { closeSync(fd) }
          paths(false)
          renameSync(temp, file)
        } catch (e) {
          try { unlinkSync(temp) } catch {}
          throw e
        }
      } catch { throw failure('STORAGE') }
    },
  }
}
