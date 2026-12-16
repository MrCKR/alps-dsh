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
    || Object.keys(data).some(key => key !== 'sessionIds' && key !== 'view')
    || (data.view !== undefined && (!validView(data.view) || !data.sessionIds.includes(data.view.id)))) {
    throw new Error('Invalid request')
  }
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
  for (const id of ids) {
    const workspace = members.get(id)
    if (!workspace) continue
    const row = store.get(id)
    if (row && members.get(row.source) === workspace) relations.push({ id, ...row })
    const view = store.view(id)
    if (view) views.push(view)
  }
  return { relations, views }
}

export function createTreeHost(ctx, enabled) {
  const lifetime = new AbortController()
  const store = createTreeStore(ctx)
  const active = () => !lifetime.signal.aborted && enabled()
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
  const unavailable = () => reply({ error: 'Session tree unavailable' }, 503)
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
    record(id, relation) { if (active()) return store.record(id, relation) },
    get(id) { if (!lifetime.signal.aborted) return store.get(id) },
    dispose() {
      if (!lifetime.signal.aborted) {
        lifetime.abort()
        unregister?.()
      }
      return store.flush()
    },
  }
}
