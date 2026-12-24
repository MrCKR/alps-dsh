export const route = '/api/alps-dsh/git-sidebar'
export const prefix = 'dsh-resource://alps-git/'
export const gitKind = 'alps-git'
export const diffKind = 'alps-git-diff'
export const viewStorageKey = 'alps-dsh.git-sidebar.view.v1'
export const address = data => prefix + encodeURIComponent(JSON.stringify(data))
export function readTreeViewPreference(storage = globalThis.localStorage, fallback = false) {
  if (!storage || typeof storage.getItem !== 'function') return fallback
  try {
    const raw = storage.getItem(viewStorageKey)
    if (raw === null || raw === undefined) return false
    if (raw === 'tree' || raw === 'true') return true
    if (raw === 'list' || raw === 'false') return false
    const parsed = JSON.parse(raw)
    if (typeof parsed?.asTree === 'boolean') return parsed.asTree
    return false
  } catch {
    return fallback
  }
}
export function writeTreeViewPreference(asTree, storage = globalThis.localStorage) {
  const next = Boolean(asTree)
  try { storage?.setItem?.(viewStorageKey, JSON.stringify({ asTree: next })) } catch {}
  return next
}
export function createTreeViewStore(storage = () => globalThis.localStorage, target = () => globalThis.window) {
  let cached = readTreeViewPreference(storage(), false)
  const listeners = new Set()
  const emit = () => { for (const fn of listeners) fn() }
  return {
    get() {
      if (listeners.size === 0) cached = readTreeViewPreference(storage(), cached)
      return cached
    },
    set(next) {
      const value = writeTreeViewPreference(next, storage())
      if (value !== cached) { cached = value; emit() }
    },
    subscribe(fn) {
      if (listeners.size === 0) cached = readTreeViewPreference(storage(), cached)
      listeners.add(fn)
      const win = target()
      const onStorage = event => {
        if (event && event.key !== null && event.key !== viewStorageKey) return
        const next = readTreeViewPreference(storage(), cached)
        if (next !== cached) { cached = next; emit() }
      }
      win?.addEventListener?.('storage', onStorage)
      return () => {
        listeners.delete(fn)
        win?.removeEventListener?.('storage', onStorage)
      }
    },
  }
}
// Verified against @deepseek-ai/dsh-client-ui-sidebar-right@0.2.2-rc.5 (dsh-desktop-next 2.0.24-next):
// TabDomain.sync sets occurrence.paneId for docked tabs and undefined for floating tabs.
// Once DSH reaches its two-pane limit, preferNewPane alone falls back to Source Control's own pane;
// naming the existing sibling docked pane lands subsequent files and diffs beside Source Control.
export function siblingDockPane(sidebarRight, sessionId, currentPaneId) {
  if (!currentPaneId) return undefined
  for (const item of sidebarRight?.tabsIn?.(sessionId) || []) {
    try {
      const paneId = sidebarRight?.tabDomain?.occurrence?.(sessionId, item)?.paneId
      if (typeof paneId === 'string' && paneId && paneId !== currentPaneId) return paneId
    } catch {}
  }
  return undefined
}
export function previewPlacement({ sidebarRight, sessionId, panel, fromDiff = false } = {}) {
  if (panel?.isFloating) return {}
  if (fromDiff) return panel?.id ? { paneId: panel.id } : {}
  const sibling = siblingDockPane(sidebarRight, sessionId, panel?.id)
  if (sibling) return { paneId: sibling }
  return panel?.id ? { paneId: panel.id, preferNewPane: true } : { preferNewPane: true }
}
export function createGitVisibility() {
  const bySession = new Map()
  const listeners = new Set()
  const emit = () => { for (const fn of listeners) fn() }
  return {
    isOpen: sessionId => Boolean(bySession.get(sessionId)?.size),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    mark(sessionId, tabId) {
      let set = bySession.get(sessionId)
      if (!set) { set = new Set(); bySession.set(sessionId, set) }
      const before = set.size > 0
      set.add(tabId)
      if (!before) emit()
      return () => {
        const current = bySession.get(sessionId)
        if (!current?.delete(tabId)) return
        if (current.size === 0) { bySession.delete(sessionId); emit() }
      }
    },
  }
}
export function toggleGitSidebar(sidebarRight, sessionId, isOpen = false) {
  if (!sidebarRight) return
  const existing = sidebarRight.tabsIn?.(sessionId)?.find(item => item.kind === gitKind)
  if (isOpen && existing) {
    sidebarRight.hide?.(existing.id)
    return
  }
  if (existing) {
    if (!sidebarRight.isExpanded?.()) sidebarRight.toggleExpanded?.()
    sidebarRight.focus?.(existing.id)
    return
  }
  const target = sidebarRight.commandTarget?.(null)
  if (target && (!sessionId || target.sessionId === sessionId) && sidebarRight.openTabFromTarget) {
    sidebarRight.openTabFromTarget(gitKind, target)
  } else {
    sidebarRight.openTab?.(gitKind)
  }
}
// DSH 0.2.2-rc.5 sessionFileAddress grammar. Keep native file identity
// independent of Git's index, worktree and history views of the same path.
export function absoluteFilePath(cwd, repo, filePath) {
  if (!cwd || !filePath) return ''
  const isWin = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\') || cwd.includes('\\')
  const sep = isWin ? '\\' : '/'
  const base = isWin
    ? (/^[A-Za-z]:[\\/]+$/.test(cwd) ? cwd[0] + ':\\' : cwd.replace(/[\\/]+$/, '').replace(/\//g, '\\'))
    : (cwd === '/' ? '/' : cwd.replace(/\/+$/, ''))
  const segments = [
    ...(repo && repo !== '.' ? repo.split(/[\\/]/) : []),
    ...filePath.split(/[\\/]/),
  ].filter(part => part && part !== '.')
  if (!segments.length) return base
  return (base.endsWith(sep) ? base : base + sep) + segments.join(sep)
}
export function fileAddress(sessionId, { repo, path }) {
  if (!sessionId || !repo || !path) return null
  const parts = (repo === '.' ? path : `${repo}/${path}`).split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) return null
  return 'dsh-resource://file/session/' + [sessionId, ...parts].map(encodeURIComponent).join('/')
}
export function decode(value) {
  if (!value?.startsWith(prefix)) return null
  try {
    const { repo, path, staged, commit, oldPath } = JSON.parse(decodeURIComponent(value.slice(prefix.length)))
    if (typeof repo === 'string' && typeof path === 'string' && path) return { repo, path, staged: !!staged, commit, oldPath }
  } catch {}
  return null
}
export function groups(files) {
  const result = { conflict: [], staged: [], changes: [] }
  for (const file of files) {
    if (file.conflict) result.conflict.push(file)
    else {
      if (![' ', '?'].includes(file.x)) result.staged.push(file)
      if (file.y !== ' ') result.changes.push(file)
    }
  }
  return result
}
export function tree(files) {
  const root = { dirs: new Map(), files: [] }
  for (const file of files) {
    let node = root
    for (const dir of file.path.split('/').slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] })
      node = node.dirs.get(dir)
    }
    node.files.push(file)
  }
  return root
}
// Each open lane remembers the next commit expected on that branch.
export function lanes(commits) {
  const active = []
  return commits.map(commit => {
    let lane = active.indexOf(commit.hash)
    const incoming = lane !== -1
    if (!incoming) lane = active.push(commit.hash) - 1
    const before = [...active]
    active.splice(lane, 1)
    let cursor = lane
    for (const parent of commit.parents) if (!active.includes(parent)) active.splice(cursor++, 0, parent)
    const edges = []
    before.forEach((hash, i) => {
      if (i !== lane || incoming) edges.push([i, 0, i, 11, i])
      for (const next of i === lane ? commit.parents : [hash]) {
        const to = active.indexOf(next)
        edges.push([i, 11, to, 22, to])
      }
    })
    return { commit, lane, edges, width: Math.max(before.length, active.length) * 12 + 6 }
  })
}
