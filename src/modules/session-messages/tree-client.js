import { activityOf, forest } from './tree-model.js'

export async function requestTree(payload, signal) {
  const response = await fetch(new URL('api/alps-dsh/session-tree', document.baseURI), {
    method: 'POST', credentials: 'same-origin', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!response.ok) throw new Error(`Session tree HTTP ${response.status}`)
  return response.json()
}

export function createTreeClient(ctx, form, request = requestTree, notify = () => {}) {
  const listeners = new Set()
  const sessions = ctx.sessions.list
  const workspaces = ctx.workspaces.list
  const statuses = ctx.uiSession.sessionStatus
  const lifetime = new AbortController()
  let views = new Map()
  let failures = new Map()
  let edges = []
  let snapshot = { nodes: new Map() }
  let generation = 0
  let idsKey
  let timer
  let current
  let reveal
  let active = false
  let ready = false
  let writing = Promise.resolve()
  const local = new Map()
  const publish = () => { for (const listener of listeners) listener() }
  function update() {
    if (lifetime.signal.aborted) return
    const config = form.getSnapshot()
    if (config.status !== 'ready') return
    const values = config.value
    active = values.sessionTreeEnabled !== false
    if (!active) {
      clearTimeout(timer)
      idsKey = undefined
      ready = false
      local.clear()
      generation++
      snapshot = { nodes: new Map() }
      publish()
      return
    }
    const list = sessions.getSnapshot().byId
    const projects = workspaces.getSnapshot()
    const visible = Object.values(list).filter(item => item.origin !== 'subagent')
    const selected = visible.find(item => item.retainedBy?.mainView > 0)?.id
    if (selected !== current) reveal = current = selected
    const ids = visible.map(item => item.id).filter(id => /^[a-zA-Z0-9_:-]{1,128}$/.test(id)).sort()
    // A tool can reparent existing sessions without changing the list of IDs.
    const activity = statuses.getSnapshot()
    const nextKey = JSON.stringify([ids, ids.filter(id => activity.get(id)?.running ?? list[id].running),
      ids.filter(id => activity.get(id)?.completionFailed), projects.archivedSessionIds, projects.items.map(item => [item.workspaceId, item.sessionIds])])
    if (nextKey !== idsKey) {
      idsKey = nextKey
      clearTimeout(timer)
      const token = ++generation
      // Join the workspace membership and the create acknowledgement before querying.
      timer = setTimeout(() => void load(ids, token), 90)
    }
    const merged = new Map(views)
    for (const [id, patch] of local) merged.set(id, { ...views.get(id), ...patch })
    const projections = sessions.getSnapshot().projectionsBySession
    const nodes = forest({ sessions: list, workspaces: projects, statuses: activity, edges, projections, failures,
      selected, views: merged, expand: values.sessionTreeExpandEnabled !== false })
    // Reveal a search/navigation target once. A subsequent manual collapse wins.
    if (reveal && nodes.has(reveal)) {
      for (let node = nodes.get(reveal).parent; node; node = node.parent) {
        if (node.collapsed) {
          node.collapsed = false
          local.set(node.id, { ...local.get(node.id), collapsed: false })
        }
      }
      reveal = undefined
    }
    const peers = new Map()
    const archived = new Set(projects.archivedSessionIds)
    const pinned = new Set(projects.pinnedSessionIds)
    if (ready) for (const project of projects.items) for (const id of project.sessionIds) {
      if (!Object.hasOwn(list, id) || archived.has(id) || list[id].origin === 'subagent' || merged.get(id)?.detached) continue
      peers.set(id, { workspace: project.workspaceId, parent: nodes.get(id)?.creator ?? null,
        rank: merged.get(id)?.rank, pinned: pinned.has(id) })
    }
    const sessionActivity = new Map(ids.map(id => [id, nodes.get(id) ?? activityOf(id, list, activity, projections, failures)]))
    // Suppress stale persisted and native failures as soon as a new turn is visible.
    const visibleFailures = new Map([...failures].filter(([id]) => !sessionActivity.get(id)?.ownRunning))
    snapshot = { nodes, peers, failures: visibleFailures, sessionActivity,
      count: values.sessionTreeCountEnabled !== false, status: values.sessionTreeStatusEnabled !== false }
    publish()
  }
  async function load(ids, token, retry = true) {
    const relations = []
    const nextViews = new Map()
    const nextFailures = new Map()
    try {
      for (let i = 0; i < ids.length; i += 2048) {
        const batch = await request({ sessionIds: ids.slice(i, i + 2048) }, lifetime.signal)
        if (token !== generation) return
        relations.push(...batch.relations)
        for (const view of batch.views) nextViews.set(view.id, view)
        for (const { id, token } of batch.failures ?? []) nextFailures.set(id, token)
      }
      if (token !== generation) return
      const prior = new Map(edges.map(edge => [edge.id, edge.source]))
      const next = new Map(relations.map(edge => [edge.id, edge.source]))
      for (const [id, patch] of local) if (prior.get(id) !== next.get(id)) delete patch.detached
      edges = relations
      views = nextViews
      failures = nextFailures
      ready = true
      update()
    } catch (error) {
      if (token !== generation) return
      if (retry) timer = setTimeout(() => void load(ids, token, false), 900)
      else {
        edges = []
        ready = false
        update()
        ctx.logger?.warn?.(error)
        notify('loadFailed', () => { if (token === generation) { idsKey = undefined; update() } })
      }
    }
  }
  function acknowledge(id, token) {
    if (!active || !token || failures.get(id) !== token) return
    writing = writing.then(async () => {
      if (!active || failures.get(id) !== token) return
      try {
        await request({ sessionIds: [id], ackFailure: token }, lifetime.signal)
      } catch (error) {
        if (!active) return
        ctx.logger?.warn?.(error)
        notify('ackFailed', () => {
          if (failures.get(id) === token) return acknowledge(id, token)
          idsKey = undefined
          update()
        })
      }
      idsKey = undefined
      update()
    })
    return writing
  }
  function sort(sessionIds, sortParent) {
    if (!active || !ready) return
    writing = writing.then(async () => {
      if (!active) return
      try {
        const result = await request({ sessionIds, sortParent }, lifetime.signal)
        if (!active) return
        for (const view of result.views) views.set(view.id, view)
      } catch (error) {
        if (!active) return
        notify('failed', () => sort(sessionIds, sortParent))
        ctx.logger?.warn?.(error)
      }
      idsKey = undefined
      update()
    })
    return writing
  }
  function change(id, patch) {
    if (!active || !snapshot.nodes.has(id)) return
    const previous = local.get(id)
    const value = { ...previous, ...patch }
    local.set(id, value)
    update()
    writing = writing.then(async () => {
      if (lifetime.signal.aborted) return
      try {
        await request({ sessionIds: [id], view: { id, ...patch } }, lifetime.signal)
      } catch (error) {
        if (lifetime.signal.aborted || local.get(id) !== value) return
        if (previous) local.set(id, previous)
        else local.delete(id)
        update()
        snapshot = { ...snapshot, saveFailed: id }
        publish()
        notify('failed', () => change(id, patch))
        ctx.logger?.warn?.(error)
      }
    })
    return writing
  }
  const subscriptions = [sessions, workspaces, statuses, form].map(source => source.subscribe(update))
  subscriptions.push(ctx.on('connection/reset', () => { idsKey = undefined; update() }))
  update()
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    change, sort, acknowledge,
    menu(id, title, point) {
      if (active && snapshot.nodes.has(id)) ctx.contextMenus.open({ kind: 'session', value: { sessionId: id, displayTitle: title } }, point)
    },
    open(id) { reveal = id; update(); ctx.uiWorkspace.openSession(id) },
    dispose() {
      active = false
      generation++
      lifetime.abort()
      clearTimeout(timer)
      for (const off of subscriptions) off()
      listeners.clear()
    },
  }
}
