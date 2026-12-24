import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { publicBundle } from './discovery.js'
import { createProjectPluginStore } from './store.js'

export const PROJECT_PLUGIN_ROUTE = '/api/alps-dsh/project-plugins'

const MAX_PROJECT_EVENTS = 64
const REALPATH_TTL_MS = 5000
const MAX_REALPATH_CACHE = 128
const realpathCache = new Map()
const sha = value => createHash('sha256').update(value).digest('hex')
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value

async function cachedRealpath(targetPath) {
  const hit = realpathCache.get(targetPath)
  const now = Date.now()
  if (hit && now - hit.at < REALPATH_TTL_MS) return hit.value
  const value = await realpath(targetPath).catch(() => undefined)
  if (value !== undefined) {
    if (realpathCache.has(targetPath)) realpathCache.delete(targetPath)
    else if (realpathCache.size >= MAX_REALPATH_CACHE) realpathCache.delete(realpathCache.keys().next().value)
    realpathCache.set(targetPath, { value, at: now })
  }
  return value
}

function isWithin(parentPath, childPath) {
  const rel = relative(pathKey(parentPath), pathKey(childPath))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export async function resolveWorkspace(ctx, sessionId, session) {
  const liveSession = session ?? ctx.sessions.get(sessionId)
  const header = liveSession?.header
    ?? (await ctx.get?.('sessionPersistence')?.stat(sessionId))?.header
  const rawWorkspaces = ctx.workspaceRegistry.list()
  const workspaces = []
  for (const workspace of rawWorkspaces) {
    if (!workspace?.path || !isAbsolute(workspace.path)) continue
    const root = await cachedRealpath(workspace.path)
    if (root) workspaces.push({ workspace, root })
  }
  if (!workspaces.length) return undefined

  const candidates = []
  const liveCwd = liveSession ? ctx.get?.('workingDirectory')?.get?.(liveSession) : undefined
  if (typeof liveCwd === 'string' && isAbsolute(liveCwd)) candidates.push(liveCwd)
  if (typeof header?.cwd === 'string' && isAbsolute(header.cwd) && header.cwd !== liveCwd) candidates.push(header.cwd)

  for (const candidate of candidates) {
    const target = await cachedRealpath(candidate)
    if (!target) continue
    let best
    for (const item of workspaces) {
      if (!isWithin(item.root, target)) continue
      if (!best || item.root.length > best.root.length) best = item
    }
    if (best) {
      return { root: best.root, id: best.workspace.id, title: best.workspace.title, key: pathKey(best.root) }
    }
  }

  // Fallback for external Git worktrees tracked via workspace session membership.
  const member = workspaces.find(({ workspace }) => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
  if (!member) return undefined
  return { root: member.root, id: member.workspace.id, title: member.workspace.title, key: pathKey(member.root) }
}

function computeStateRevision(project, bundles, diagnostics) {
  const failures = []
  for (const entry of project.agents) {
    const sessionId = entry.agent?.session?.id ?? ''
    if (!entry.failures.size) continue
    const items = [...entry.failures.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    failures.push([sessionId, items.map(([id, failure]) => [id, failure.revision, failure.message])])
  }
  failures.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  return sha(JSON.stringify({
    bundles: bundles.map(bundle => [bundle.id, bundle.revision, bundle.enabled !== false]),
    diagnostics,
    failures,
  })).slice(0, 24)
}

function normalizeMountHandle(raw) {
  if (typeof raw === 'function') return { dispose: raw }
  return raw ?? { dispose() {} }
}

function stopWatcher(project) {
  const dispose = project.watcher
  project.watcher = undefined
  if (typeof dispose === 'function') {
    try { dispose() } catch { /* ignore watcher close errors */ }
  }
}

export function createProjectRuntime({
  scan, mount, readAsset, store = createProjectPluginStore(), watchWorkspace,
  watchTimeoutMs = 25000, report = () => {},
}) {
  let closed = false
  const projects = new Map()
  const agents = new Map()

  function get(workspace) {
    let project = projects.get(workspace.key)
    if (!project) {
      project = {
        workspace, agents: new Set(), waiters: new Set(), queue: Promise.resolve(),
        latest: undefined, watcher: undefined, eventSeq: 0, events: [],
      }
      projects.set(workspace.key, project)
    }
    project.workspace = workspace
    return project
  }

  function pushEvent(project, sessionId, bundleId, event, data) {
    if (closed) return
    project.events.push({ seq: ++project.eventSeq, sessionId, bundleId, event, data })
    if (project.events.length > MAX_PROJECT_EVENTS) {
      project.events.splice(0, project.events.length - MAX_PROJECT_EVENTS)
    }
    notifyWaiters(project, 'event')
  }

  function eventsSince(project, sessionId, sinceSeq) {
    if (typeof sinceSeq !== 'number' || !Number.isInteger(sinceSeq) || sinceSeq < 0) return []
    return project.events
      .filter(item => item.seq > sinceSeq && (!item.sessionId || item.sessionId === sessionId))
      .map(({ seq, bundleId, event, data }) => ({ seq, bundleId, event, data }))
  }

  function enqueue(project, operation) {
    const next = project.queue.then(operation)
    project.queue = next.catch(() => {})
    return next
  }

  function notifyWaiters(project, payload) {
    if (!project.waiters.size) return
    const pending = [...project.waiters]
    project.waiters.clear()
    for (const wake of pending) wake(payload)
  }

  function ensureWatcher(project) {
    if (closed || project.watcher || typeof watchWorkspace !== 'function') return
    try {
      project.watcher = watchWorkspace(project.workspace.root, () => {
        if (closed) return
        void enqueue(project, () => refresh(project)).catch(report)
      })
    } catch (error) {
      report(error)
    }
  }

  async function disposeMount(mounted) {
    try { await mounted.dispose() } catch (error) { report(error) }
  }

  async function reconcile(project, bundles) {
    const desired = new Map(bundles.map(bundle => [bundle.id, bundle]))
    for (const entry of project.agents) {
      for (const [id, mounted] of entry.mounts) {
        if (desired.get(id)?.revision === mounted.revision) continue
        entry.mounts.delete(id)
        await disposeMount(mounted)
      }
      if (closed || entry.closed) continue
      for (const [id, bundle] of desired) {
        if (entry.mounts.has(id) || entry.failures.get(id)?.revision === bundle.revision) continue
        try {
          const handle = normalizeMountHandle(await mount(entry.agent, bundle, {
            workspace: project.workspace,
            emit: (event, data) => pushEvent(project, entry.agent?.session?.id, bundle.id, event, data),
          }))
          entry.mounts.set(id, {
            revision: bundle.revision,
            dispose: handle.dispose,
            ...(typeof handle.invoke === 'function' ? { invoke: handle.invoke } : {}),
          })
          entry.failures.delete(id)
        } catch (error) {
          entry.failures.set(id, { revision: bundle.revision, message: `${bundle.name}: ${error instanceof Error ? error.message : String(error)}` })
          report(new Error(`Could not activate ${bundle.name}`, { cause: error }))
        }
      }
      for (const id of [...entry.failures.keys()]) {
        if (!desired.has(id)) entry.failures.delete(id)
      }
    }
  }

  async function refresh(project) {
    if (closed) throw new Error('Project plugin loader is disabled')
    ensureWatcher(project)
    const disabled = await store.disabledSet(project.workspace.id)
    const result = await scan(project.workspace.root)
    const bundles = result.bundles.map(bundle => ({ ...bundle, enabled: !disabled.has(bundle.id) }))
    await reconcile(project, bundles.filter(bundle => bundle.enabled))
    const previousRev = project.latest?.stateRev
    const stateRev = computeStateRevision(project, bundles, result.diagnostics)
    project.latest = { bundles, diagnostics: result.diagnostics, stateRev }
    if (previousRev !== undefined && previousRev !== stateRev) {
      notifyWaiters(project, 'changed')
    }
    return project.latest
  }

  async function syncCachedOrRefresh(project) {
    if (closed) throw new Error('Project plugin loader is disabled')
    ensureWatcher(project)
    if (!project.latest || !project.watcher) return refresh(project)
    await reconcile(project, project.latest.bundles.filter(bundle => bundle.enabled))
    const previousRev = project.latest.stateRev
    const stateRev = computeStateRevision(project, project.latest.bundles, project.latest.diagnostics)
    if (stateRev !== previousRev) {
      project.latest = { ...project.latest, stateRev }
      notifyWaiters(project, 'changed')
    }
    return project.latest
  }

  function view(project, sessionId) {
    const latest = project.latest ?? { bundles: [], diagnostics: [], stateRev: '' }
    const entry = [...project.agents].find(item => item.agent.session.id === sessionId)
    const diagnostics = [...latest.diagnostics, ...Array.from(entry?.failures.values() ?? [], failure => failure.message)]
    return {
      workspaceId: project.workspace.id,
      status: 'ready',
      stateRev: latest.stateRev,
      eventSeq: project.eventSeq,
      bundles: latest.bundles.map(publicBundle),
      ...(diagnostics.length ? { message: diagnostics.join('\n').slice(0, 4000) } : {}),
    }
  }

  function waitForChange(project, signal) {
    if (closed) return Promise.resolve('closed')
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        project.waiters.delete(onWake)
        signal.removeEventListener('abort', onAbort)
      }
      const finish = value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const onWake = reason => finish(reason)
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(signal.reason ?? new Error('Aborted'))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      project.waiters.add(onWake)
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => finish('timeout'), watchTimeoutMs)
    })
  }

  return {
    async attach(agent, workspace) {
      if (closed || agents.has(agent)) return
      const project = get(workspace)
      const entry = { agent, project, mounts: new Map(), failures: new Map(), closed: false }
      agents.set(agent, entry)
      project.agents.add(entry)
      await enqueue(project, () => syncCachedOrRefresh(project))
    },
    async detach(agent) {
      const entry = agents.get(agent)
      if (!entry) return
      agents.delete(agent)
      entry.closed = true
      await enqueue(entry.project, async () => {
        entry.project.agents.delete(entry)
        for (const mounted of entry.mounts.values()) await disposeMount(mounted)
        entry.mounts.clear()
      })
    },
    async request(workspace, payload, signal) {
      const project = get(workspace)
      if (payload.action === 'watch') {
        const initial = await enqueue(project, async () => {
          signal.throwIfAborted()
          if (closed) throw new Error('Project plugin loader is disabled')
          if (!project.latest) await refresh(project)
          else ensureWatcher(project)
          return view(project, payload.sessionId)
        })
        const initialEvents = eventsSince(project, payload.sessionId, payload.eventSeq)
        if (initial.stateRev !== payload.since) {
          return { changed: true, ...initial, ...(initialEvents.length ? { events: initialEvents } : {}) }
        }
        if (initialEvents.length > 0) {
          return { changed: false, stateRev: initial.stateRev, eventSeq: project.eventSeq, events: initialEvents }
        }
        const outcome = await waitForChange(project, signal)
        if (outcome === 'closed') {
          return { changed: false, stateRev: initial.stateRev, eventSeq: project.eventSeq }
        }
        const current = view(project, payload.sessionId)
        const nextEvents = eventsSince(project, payload.sessionId, payload.eventSeq)
        if (current.stateRev !== payload.since) {
          return { changed: true, ...current, ...(nextEvents.length ? { events: nextEvents } : {}) }
        }
        return {
          changed: false,
          stateRev: current.stateRev,
          eventSeq: project.eventSeq,
          ...(nextEvents.length ? { events: nextEvents } : {}),
        }
      }
      if (payload.action === 'call') {
        await enqueue(project, () => Promise.resolve())
        signal.throwIfAborted()
        if (closed) throw new Error('Project plugin loader is disabled')
        const entry = [...project.agents].find(item => item.agent.session?.id === payload.sessionId)
        const mounted = entry?.mounts.get(payload.bundleId)
        if (!entry || entry.closed || !mounted?.invoke) {
          throw new Error('Project plugin Host handler is unavailable for this session.')
        }
        const result = await mounted.invoke(payload.method, payload.params, {
          signal, agent: entry.agent, sessionId: payload.sessionId, workspace: project.workspace,
        })
        return { ok: true, result: result ?? null }
      }
      return enqueue(project, async () => {
        signal.throwIfAborted()
        const { action, bundleId, revision, clientId, clientRevision } = payload
        if (action === 'source') {
          // Serving Client code must not start or retry any Host plugins.
          if (closed) throw new Error('Project plugin loader is disabled')
          const disabled = await store.disabledSet(workspace.id)
          if (disabled.has(bundleId)) throw new Error('The project plugin is disabled.')
          let bundle = project.latest && project.watcher
            ? project.latest.bundles.find(item => item.id === bundleId && item.revision === revision)
            : undefined
          if (!bundle) {
            const { bundles } = await scan(workspace.root)
            signal.throwIfAborted()
            bundle = bundles.find(item => item.id === bundleId && item.revision === revision)
          }
          if (bundle?.client?.id !== clientId || bundle?.client?.revision !== clientRevision || !bundle.client) {
            throw new Error('The project plugin changed. Reload its list.')
          }
          return { source: bundle.client.source }
        }
        if (action === 'asset') {
          if (closed) throw new Error('Project plugin loader is disabled')
          if (typeof readAsset !== 'function') throw new Error('Project plugin assets are not supported.')
          const disabled = await store.disabledSet(workspace.id)
          if (disabled.has(bundleId)) throw new Error('The project plugin is disabled.')
          let bundle = project.latest && project.watcher
            ? project.latest.bundles.find(item => item.id === bundleId && item.revision === revision)
            : undefined
          if (!bundle) {
            const { bundles } = await scan(workspace.root)
            signal.throwIfAborted()
            bundle = bundles.find(item => item.id === bundleId && item.revision === revision)
          }
          if (!bundle) throw new Error('The project plugin changed. Reload its list.')
          return await readAsset(workspace.root, bundle.root, payload.path)
        }
        if (action === 'toggle') {
          if (closed) throw new Error('Project plugin loader is disabled')
          await store.setEnabled(workspace.id, payload.bundleId, payload.enabled)
          for (const entry of project.agents) entry.failures.delete(payload.bundleId)
          await refresh(project)
          signal.throwIfAborted()
          return view(project, payload.sessionId)
        }
        if (action === 'reload') {
          for (const entry of project.agents) entry.failures.clear()
          await refresh(project)
        } else {
          await syncCachedOrRefresh(project)
        }
        signal.throwIfAborted()
        return view(project, payload.sessionId)
      })
    },
    async dispose() {
      closed = true
      for (const entry of agents.values()) entry.closed = true
      for (const project of projects.values()) {
        stopWatcher(project)
        notifyWaiters(project, 'closed')
      }
      await Promise.all([...projects.values()].map(project => enqueue(project, async () => {
        for (const entry of project.agents) for (const mounted of entry.mounts.values()) await disposeMount(mounted)
        project.agents.clear()
      })))
      agents.clear()
      projects.clear()
    },
  }
}
