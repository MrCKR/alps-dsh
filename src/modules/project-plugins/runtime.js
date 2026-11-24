import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { publicBundle } from './discovery.js'

export const PROJECT_PLUGIN_ROUTE = '/api/alps-dsh/project-plugins'

export async function resolveWorkspace(ctx, sessionId, session) {
  const header = session?.header ?? ctx.sessions.get(sessionId)?.header
    ?? (await ctx.get('sessionPersistence')?.stat(sessionId))?.header
  if (!header?.cwd || !isAbsolute(header.cwd)) return undefined
  const root = await realpath(header.cwd).catch(() => undefined)
  if (!root) return undefined
  const key = p => process.platform === 'win32' ? p.toLowerCase() : p
  // The native workspace list and the committed Session header identify the same canonical root.
  // The membership list can settle after agent/created for the first Session in a workspace.
  const workspace = ctx.workspaceRegistry.list().find(workspace => key(workspace.path) === key(root))
  if (!workspace) return undefined
  return { root, id: workspace.id, key: key(root) }
}

export function createProjectRuntime({ scan, mount, report = () => {} }) {
  let closed = false
  const projects = new Map()
  const agents = new Map()

  function get(workspace) {
    let project = projects.get(workspace.key)
    if (!project) {
      project = { workspace, agents: new Set(), queue: Promise.resolve() }
      projects.set(workspace.key, project)
    }
    project.workspace = workspace
    return project
  }

  function enqueue(project, operation) {
    const next = project.queue.then(operation)
    project.queue = next.catch(() => {})
    return next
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
          entry.mounts.set(id, { revision: bundle.revision, dispose: await mount(entry.agent, bundle) })
          entry.failures.delete(id)
        } catch (error) {
          entry.failures.set(id, { revision: bundle.revision, message: `${bundle.name}: ${error instanceof Error ? error.message : String(error)}` })
          report(new Error(`Could not activate ${bundle.name}`, { cause: error }))
        }
      }
      for (const id of entry.failures.keys()) if (!desired.has(id)) entry.failures.delete(id)
    }
  }

  async function refresh(project) {
    if (closed) throw new Error('Project plugin loader is disabled')
    const result = await scan(project.workspace.root)
    await reconcile(project, result.bundles)
    return result
  }

  function view(workspace, result, sessionId) {
    const entry = [...agents.values()].find(entry => entry.agent.session.id === sessionId)
    const diagnostics = [...result.diagnostics, ...Array.from(entry?.failures.values() ?? [], failure => failure.message)]
    return {
      workspaceId: workspace.id, status: 'ready', bundles: result.bundles.map(publicBundle),
      ...(diagnostics.length ? { message: diagnostics.join('\n').slice(0, 4000) } : {}),
    }
  }

  return {
    async attach(agent, workspace) {
      if (closed || agents.has(agent)) return
      const project = get(workspace)
      const entry = { agent, project, mounts: new Map(), failures: new Map(), closed: false }
      agents.set(agent, entry)
      project.agents.add(entry)
      await enqueue(project, () => refresh(project))
    },
    async detach(agent) {
      const entry = agents.get(agent)
      if (!entry) return
      agents.delete(agent)
      entry.closed = true
      await enqueue(entry.project, async () => {
        entry.project.agents.delete(entry)
        for (const mount of entry.mounts.values()) await disposeMount(mount)
        entry.mounts.clear()
      })
    },
    async request(workspace, payload, signal) {
      const project = get(workspace)
      return enqueue(project, async () => {
        signal.throwIfAborted()
        const { action, bundleId, revision, clientId, clientRevision } = payload
        if (action === 'source') {
          // Serving Client code must not start or retry any Host plugins.
          if (closed) throw new Error('Project plugin loader is disabled')
          const { bundles } = await scan(workspace.root)
          signal.throwIfAborted()
          const bundle = bundles.find(bundle => bundle.id === bundleId && bundle.revision === revision)
          if (bundle?.client?.id !== clientId || bundle?.client?.revision !== clientRevision || !bundle.client) {
            throw new Error('The project plugin changed. Reload its list.')
          }
          return { source: bundle.client.source }
        }
        if (action === 'reload') {
          for (const entry of project.agents) entry.failures.clear()
        }
        const result = await refresh(project)
        signal.throwIfAborted()
        return view(workspace, result, payload.sessionId)
      })
    },
    async dispose() {
      closed = true
      for (const entry of agents.values()) entry.closed = true
      await Promise.all([...projects.values()].map(project => enqueue(project, async () => {
        for (const entry of project.agents) for (const mounted of entry.mounts.values()) await disposeMount(mounted)
        project.agents.clear()
      })))
      agents.clear()
      projects.clear()
    },
  }
}
