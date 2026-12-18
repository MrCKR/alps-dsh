import { createTreeStore, validId, validView } from './tree-store.js'

export const TREE_ROUTE = '/api/alps-dsh/session-tree'
const MAX_IDS = 2048
const MAX_BYTES = 288 * 1024

// dsh-client-connection 0.2.2-rc.5 gates exact routes to authenticated owners.
// Its HTTP bridge constructs an internal URL and forwards the original Host.
function localRequest(request) {
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return false
  try {
    const url = new URL(request.url)
    const host = request.headers.get('host') ?? url.host
    const origin = request.headers.get('origin')
    const base = new URL(`${url.protocol}//${host}`)
    return ['http:', 'https:'].includes(url.protocol) && !base.username && !base.password
      && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
      && (!origin || origin === base.origin)
  } catch { return false }
}

async function parseRequest(request, signal) {
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) {
        abort()
        throw new Error('Oversized request')
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    reader.releaseLock()
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  if (!Array.isArray(data?.sessionIds) || data.sessionIds.length > MAX_IDS || !data.sessionIds.every(validId)
    || Object.keys(data).some(key => !['sessionIds', 'view', 'sortParent', 'ackFailure'].includes(key))
    || (data.view !== undefined && (!validView(data.view) || !data.sessionIds.includes(data.view.id)))) {
    throw new Error('Invalid request')
  }
  if (data.sortParent !== undefined && (data.view !== undefined || !(data.sortParent === null || validId(data.sortParent))
    || data.sessionIds.length < 2 || new Set(data.sessionIds).size !== data.sessionIds.length)) throw new Error('Invalid sort')
  if (data.ackFailure !== undefined && (!validId(data.ackFailure) || data.sessionIds.length !== 1
    || data.view !== undefined || data.sortParent !== undefined)) throw new Error('Invalid acknowledgement')
  return data
}

// Workspace.sessionIds already enforces canonical cwd membership. Recheck archive
// state at read time, including parents outside the client's current batch.
function membership(registry, ids) {
  const members = new Map()
  const archived = new Set(registry.archivedSessionIds)
  for (const workspace of registry.list()) {
    for (const id of workspace.sessionIds) {
      if (!ids.has(id) || archived.has(id)) continue
      members.set(id, members.has(id) ? null : workspace)
    }
  }
  return members
}

function snapshot(registry, store, sessionIds) {
  const ids = new Set(sessionIds)
  const endpoints = new Set(ids)
  for (const id of ids) {
    const row = store.get(id)
    if (row) endpoints.add(row.source)
  }
  const members = membership(registry, endpoints)
  const relations = []
  const views = []
  const failures = []
  for (const id of ids) {
    const workspace = members.get(id)
    if (!workspace) continue
    const row = store.get(id)
    if (row && members.get(row.source) === workspace) relations.push({ id, source: row.source, depth: row.depth, order: row.order })
    const view = store.view(id)
    if (view) views.push(view)
    const token = store.failure(id)
    if (token) failures.push({ id, token })
  }
  return { relations, views, ...(failures.length && { failures }) }
}

export function createTreeHost(ctx, enabled) {
  const lifetime = new AbortController()
  const store = createTreeStore(ctx)
  const active = () => !lifetime.signal.aborted && enabled()
  const failedTurns = new Map()
  const observed = new Set()
  let importing = true
  const off = ctx.on?.('session/event', (session, event) => {
    if (!active() || (event.type !== 'turn/end' && event.type !== 'turn/start') || session.header.origin === 'subagent') return
    if (importing) observed.add(session.id)
    failedTurns.delete(session.id)
    if (event.type === 'turn/start' || event.data.reason.kind === 'completed') {
      store.clearFailure(session.id)
      return
    }
    if (event.data.reason.kind !== 'error') return
    failedTurns.set(session.id, event.data.turn)
    store.fail([session.id])
  })
  // On a hot reload, adopt failures that still have a native unread marker.
  // Only read the initial baseline. Future failures come from turn/end, even
  // for an open session whose native marker can be acknowledged immediately.
  async function adoptUnread() {
    const status = ctx.get?.('sessionStatus')
    if (!status?.follow || !active()) return
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, lifetime.signal, AbortSignal.timeout(2000)])
    try {
      for await (const frame of status.follow(signal)) {
        stop.abort()
        if (frame.type !== 'baseline' || !active()) break
        const members = membership(ctx.workspaceRegistry, new Set(frame.items.map(item => item.sessionId)))
        const missing = []
        for (const { sessionId: id, completedTurn, failed, readTurn, manualUnread } of frame.items) {
          if (!validId(id) || !members.get(id) || observed.has(id)) continue
          const running = ctx.agents?.get?.(id)?.status === 'running'
          if (running || (!failed && completedTurn > 0)) {
            store.clearFailure(id)
            continue
          }
          if (!failed || !(manualUnread || completedTurn > readTurn || store.failure(id))) continue
          failedTurns.set(id, completedTurn)
          if (!store.failure(id)) missing.push(id)
        }
        store.fail(missing)
        break
      }
    } finally { stop.abort() }
  }
  const baseline = adoptUnread().catch(() => {
    if (active()) ctx.logger?.warn?.('Could not import existing unread failures. New errors are still tracked.')
  }).finally(() => {
    importing = false
    observed.clear()
  })
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
  const unavailable = () => reply({ error: 'Session tree unavailable' }, 503)
  async function checkMembers(signal) {
    const { items } = await ctx.sessionController.list({}, signal)
    const ordinary = new Set(items.filter(row => row.origin !== 'subagent').map(row => row.sessionId))
    return ids => {
      const members = membership(ctx.workspaceRegistry, ids)
      const project = members.get(ids.values().next().value)
      if (!active() || signal.aborted || !project) throw new Error('Session unavailable')
      for (const key of ids) {
        if (!ordinary.has(key) || members.get(key) !== project) throw new Error('Expected ordinary sessions in the same workspace')
      }
    }
  }
  async function move({ session_id: id, parent_id, to_root }, caller, signal, guard) {
    if (!validId(id) || (to_root === true ? parent_id !== undefined : !validId(parent_id))) throw new Error('Provide session_id and either parent_id or to_root:true')
    const parent = to_root === true ? null : parent_id
    const from = store.get(id)?.source ?? null
    const check = await checkMembers(signal)
    const depth = await store.move({ id, from, parent }, changes => {
      guard()
      if (changes.has(caller)) throw new Error('Cannot move your own session or its ancestors')
      const ids = new Set([caller, ...changes.keys()])
      if (parent) ids.add(parent)
      check(ids)
    })
    return { session_id: id, ...(from && { previous_parent_id: from }), ...(parent && { parent_id: parent }), depth }
  }
  async function fetch(request) {
    if (request.method !== 'POST') return reply({ error: 'Expected POST' }, 405)
    if (!localRequest(request)) return reply({ error: 'Local client required' }, 403)
    if (!active()) return unavailable()
    if (!request.body || request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply({ error: 'JSON required' }, 415)
    }
    const signal = AbortSignal.any([request.signal, lifetime.signal])
    let data
    try { data = await parseRequest(request, signal) }
    catch { return signal.aborted ? unavailable() : reply({ error: 'Invalid session tree request' }, 400) }
    try {
      await baseline
      if (!active() || signal.aborted) return unavailable()
      if (data.ackFailure !== undefined) {
        const [id] = data.sessionIds
        const guard = () => {
          if (!active() || signal.aborted || !membership(ctx.workspaceRegistry, new Set([id])).get(id)) throw new Error('Session unavailable')
          if (store.failure(id) !== data.ackFailure) throw new Error('Failure changed')
        }
        guard()
        // Acknowledge only the observed error turn. A later successful result
        // may still be unread. Never advance its read position here.
        const turn = failedTurns.get(id)
        if (Number.isSafeInteger(turn)) await ctx.get?.('sessionStatus')?.mark(id, { type: 'read', throughTurn: turn })
        await store.acknowledge(id, data.ackFailure, guard)
        if (!store.failure(id)) failedTurns.delete(id)
      }
      if (data.sortParent !== undefined) {
        const check = await checkMembers(signal)
        await store.sort(data.sessionIds, data.sortParent, check)
      }
      if (data.view) {
        await store.update(data.view, () => {
          const id = data.view.id
          if (!active() || signal.aborted || !membership(ctx.workspaceRegistry, new Set([id])).get(id)) {
            throw new Error('Session unavailable')
          }
        })
      }
      if (!active() || signal.aborted) return unavailable()
      return reply(snapshot(ctx.workspaceRegistry, store, data.sessionIds))
    } catch { return unavailable() }
  }
  let unregister
  try {
    unregister = ctx.connection.fetch.register({ path: TREE_ROUTE, methods: ['POST'], requestBody: 'streaming', fetch })
  } catch {
    ctx.logger?.warn?.('Session tree route unavailable. Session creation is still available.')
  }
  return {
    move, reserve: store.reserve,
    record(id, relation) { if (active()) return store.record(id, relation) },
    get(id) { if (!lifetime.signal.aborted) return store.get(id) },
    dispose() {
      if (!lifetime.signal.aborted) {
        lifetime.abort()
        off?.()
        unregister?.()
      }
      return store.flush()
    },
  }
}
