import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const MAX_WORKSPACES = 128
const MAX_DISABLED_PER_WORKSPACE = 64
const STORE_VERSION = 1

function emptyDocument() {
  return { version: STORE_VERSION, workspaces: {} }
}

function normalizeDocument(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== STORE_VERSION || typeof raw.workspaces !== 'object' || !raw.workspaces) {
    return emptyDocument()
  }
  const workspaces = {}
  const entries = Object.entries(raw.workspaces).slice(-MAX_WORKSPACES)
  for (const [workspaceId, value] of entries) {
    if (!workspaceId || !value || typeof value !== 'object' || !Array.isArray(value.disabled)) continue
    const disabled = [...new Set(value.disabled.filter(id => typeof id === 'string' && id.length > 0))]
      .slice(0, MAX_DISABLED_PER_WORKSPACE)
    if (disabled.length) workspaces[workspaceId] = { disabled }
  }
  return { version: STORE_VERSION, workspaces }
}

function applyToggle(workspaces, workspaceId, bundleId, enabled) {
  const existing = workspaces[workspaceId]?.disabled ?? []
  const next = new Set(existing)
  if (enabled) next.delete(bundleId)
  else next.add(bundleId)
  delete workspaces[workspaceId]
  if (next.size) {
    if (next.size > MAX_DISABLED_PER_WORKSPACE) {
      throw new Error('Too many disabled project plug-ins in this workspace.')
    }
    workspaces[workspaceId] = { disabled: [...next] }
    const keys = Object.keys(workspaces)
    while (keys.length > MAX_WORKSPACES) {
      delete workspaces[keys.shift()]
    }
  }
  return next
}

/** Persist per-workspace project Bundle enablement under the Host profile directory. */
export function createProjectPluginStore(profileDir) {
  const file = typeof profileDir === 'string' && profileDir
    ? join(profileDir, 'alps-dsh', 'project-plugins.json')
    : undefined
  const memory = new Map()
  let queue = Promise.resolve()
  let tempSeq = 0

  function enqueue(operation) {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
  }

  async function readDocument() {
    try {
      const text = await readFile(file, 'utf8')
      return normalizeDocument(JSON.parse(text))
    } catch {
      return emptyDocument()
    }
  }

  async function writeDocument(document) {
    const dir = dirname(file)
    await mkdir(dir, { recursive: true })
    const temp = `${file}.${process.pid}.${++tempSeq}.tmp`
    await writeFile(temp, JSON.stringify(document, null, 2), 'utf8')
    await rename(temp, file)
  }

  return {
    disabledSet(workspaceId) {
      if (typeof workspaceId !== 'string' || !workspaceId) return Promise.resolve(new Set())
      return enqueue(async () => {
        if (!file) return new Set(memory.get(workspaceId) ?? [])
        const doc = await readDocument()
        return new Set(doc.workspaces[workspaceId]?.disabled ?? [])
      })
    },
    setEnabled(workspaceId, bundleId, enabled) {
      if (typeof workspaceId !== 'string' || !workspaceId) {
        return Promise.reject(new Error('Invalid workspace id for project plug-in state.'))
      }
      if (typeof bundleId !== 'string' || !bundleId) {
        return Promise.reject(new Error('Invalid Bundle id for project plug-in state.'))
      }
      return enqueue(async () => {
        const allow = Boolean(enabled)
        if (!file) {
          const workspaces = Object.fromEntries([...memory.entries()].map(([id, set]) => [id, { disabled: [...set] }]))
          const next = applyToggle(workspaces, workspaceId, bundleId, allow)
          memory.clear()
          for (const [id, entry] of Object.entries(workspaces)) memory.set(id, new Set(entry.disabled))
          return new Set(next)
        }
        const doc = await readDocument()
        const next = applyToggle(doc.workspaces, workspaceId, bundleId, allow)
        await writeDocument(doc)
        return new Set(next)
      })
    },
  }
}
