import { compatibleManifest, mountBundle, parseBundle } from './native-host.js'
import { discoverBundles } from './discovery.js'
import { createProjectRuntime, PROJECT_PLUGIN_ROUTE, resolveWorkspace } from './runtime.js'

export const name = 'alps-dsh/project-plugins'
export const inject = ['loader', 'agents', 'sessions', 'workspaceRegistry', 'connection', 'profileContext']
const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/
const HEX = /^[a-f0-9]{64}$/
const FIELDS = {
  list: ['action', 'sessionId'],
  reload: ['action', 'sessionId'],
  source: ['action', 'sessionId', 'bundleId', 'revision', 'clientId', 'clientRevision'],
}

async function parseRequest(request, signal) {
  if (!request.body || request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new Error('Expected a JSON project plugin request')
  }
  const reader = request.body.getReader()
  let size = 0
  const parts = []
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) {
        void reader.cancel().catch(() => {})
        throw new Error('Project plugin request is too large')
      }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  const fields = Object.hasOwn(FIELDS, data?.action) ? FIELDS[data.action] : undefined
  if (!fields || fields.length !== Object.keys(data).length || fields.some(key => typeof data[key] !== 'string')
    || !SESSION_ID.test(data.sessionId)
    || (data.action === 'source' && (!/^[a-f0-9]{24}$/.test(data.bundleId) || !HEX.test(data.revision)
      || !HEX.test(data.clientRevision) || data.clientId.length > 214))) throw new Error('Invalid project plugin request fields')
  return data
}

export async function handleRequest(ctx, runtime, request, lifetime) {
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return reply({ error: 'Expected the DSH application origin' }, 403)
  const signal = AbortSignal.any([lifetime, request.signal])
  try {
    const payload = await parseRequest(request, signal)
    const workspace = await resolveWorkspace(ctx, payload.sessionId)
    if (!workspace) return reply({ status: 'unavailable', bundles: [] }, payload.action === 'list' ? 200 : 404)
    return reply(await runtime.request(workspace, payload, signal))
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : String(error) }, 400)
  }
}

export function apply(ctx) {
  const lifetime = new AbortController()
  const report = error => ctx.logger.error(error)
  const runtime = createProjectRuntime({
    scan: root => discoverBundles(root, { parse: parseBundle, compatible: compatibleManifest }),
    mount: (agent, bundle) => mountBundle(ctx, agent, bundle),
    report,
  })
  async function attach(agent) {
    try {
      if (lifetime.signal.aborted) return
      const workspace = await resolveWorkspace(ctx, agent.session.id, agent.session)
      if (!lifetime.signal.aborted && workspace && ctx.agents.get(agent.session.id) === agent) {
        await runtime.attach(agent, workspace)
      }
    } catch (error) { report(error) }
  }
  ctx.on('agent/created', ({ agent }) => attach(agent))
  ctx.on('agent/disposed', ({ agent }) => runtime.detach(agent))
  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: PROJECT_PLUGIN_ROUTE, methods: ['POST'], requestBody: 'streaming',
      fetch: request => handleRequest(ctx, runtime, request, lifetime.signal),
    })
    for (const agent of ctx.agents.list()) void attach(agent)
    return async () => { lifetime.abort(); dispose(); await runtime.dispose() }
  }, 'project-plugins: route and runtime')
}
