import { watch } from 'node:fs'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { compatibleManifest, mountBundle, parseBundle, retainProjectModuleHooks } from './native-host.js'
import { discoverBundles, readBundleAsset } from './discovery.js'
import { createProjectRuntime, PROJECT_PLUGIN_ROUTE, resolveWorkspace } from './runtime.js'
import { createProjectPluginStore } from './store.js'

export const name = 'alps-dsh/project-plugins'
export const inject = ['loader', 'agents', 'sessions', 'workspaceRegistry', 'connection', 'profileContext']
const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/
const BUNDLE_ID = /^[a-f0-9]{24}$/
const HEX = /^[a-f0-9]{64}$/
const METHOD_NAME = /^[a-zA-Z0-9_.:/-]{1,128}$/
const MAX_REQUEST_BYTES = 8192
const MAX_CALL_REQUEST_BYTES = 256 * 1024
const WATCH_DEBOUNCE_MS = 150
const WATCH_RETRY_MS = 250
const FIELDS = {
  list: ['action', 'sessionId'],
  reload: ['action', 'sessionId'],
  watch: ['action', 'sessionId', 'since'],
  toggle: ['action', 'sessionId', 'bundleId', 'enabled'],
  source: ['action', 'sessionId', 'bundleId', 'revision', 'clientId', 'clientRevision'],
  asset: ['action', 'sessionId', 'bundleId', 'revision', 'path'],
}
const CALL_KEYS = new Set(['action', 'sessionId', 'bundleId', 'method', 'params'])

function isDirectorySync(target) {
  try { return statSync(target).isDirectory() } catch { return false }
}

function shouldIgnoreWatchEvent(mode, filename) {
  if (!filename) return false
  const norm = value => process.platform === 'win32' ? value.toLowerCase() : value
  const text = String(filename).replace(/\\/g, '/')
  if (mode === 'workspace') {
    const first = norm(text.split('/')[0])
    return first !== '.dsh'
  }
  if (mode === 'dsh') {
    const first = norm(text.split('/')[0])
    return first !== '.alps-dsh'
  }
  if (/(^|\/)(node_modules|\.git)(\/|$)/.test(norm(text))) return true
  const base = norm(text.slice(text.lastIndexOf('/') + 1))
  return base === '.ds_store' || base === 'thumbs.db' || base.endsWith('.swp') || base.endsWith('~')
}

export function watchWorkspaceDirectory(workspaceRoot, onChange) {
  const dshDir = join(workspaceRoot, '.dsh')
  const pluginDir = join(dshDir, '.alps-dsh')
  let disposed = false
  let watcher
  let mode
  let debounceTimer
  let retryTimer

  function currentTarget() {
    if (isDirectorySync(pluginDir)) return { mode: 'plugins', path: pluginDir, recursive: true }
    if (isDirectorySync(dshDir)) return { mode: 'dsh', path: dshDir, recursive: false }
    if (isDirectorySync(workspaceRoot)) return { mode: 'workspace', path: workspaceRoot, recursive: false }
    return undefined
  }

  function closeWatcher() {
    if (!watcher) return
    try { watcher.close() } catch { /* ignore close error */ }
    watcher = undefined
    mode = undefined
  }

  function scheduleArm() {
    if (disposed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      arm()
    }, WATCH_RETRY_MS)
    retryTimer.unref?.()
  }

  function scheduleChange(rearm) {
    if (disposed) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      if (disposed) return
      if (rearm) arm()
      try { onChange() } catch { /* contained by caller */ }
    }, WATCH_DEBOUNCE_MS)
    debounceTimer.unref?.()
  }

  function arm() {
    if (disposed) return
    const target = currentTarget()
    if (!target) {
      closeWatcher()
      scheduleArm()
      return
    }
    if (watcher && mode === target.mode) return
    closeWatcher()
    try {
      const next = watch(target.path, { recursive: target.recursive, persistent: false }, (_eventType, filename) => {
        if (disposed) return
        if (shouldIgnoreWatchEvent(target.mode, filename)) return
        const nextMode = currentTarget()?.mode
        scheduleChange(nextMode !== target.mode || target.mode !== 'plugins')
      })
      next.on('error', () => {
        if (disposed) return
        closeWatcher()
        scheduleChange(true)
        scheduleArm()
      })
      watcher = next
      mode = target.mode
    } catch {
      closeWatcher()
      scheduleArm()
    }
  }

  arm()
  return () => {
    disposed = true
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    debounceTimer = undefined
    retryTimer = undefined
    closeWatcher()
  }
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
      if (size > MAX_CALL_REQUEST_BYTES) {
        void reader.cancel().catch(() => {})
        throw new Error('Project plugin request is too large')
      }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  const action = data?.action
  if (action === 'call') {
    const keys = Object.keys(data)
    if (keys.some(key => !CALL_KEYS.has(key))
      || typeof data.sessionId !== 'string' || !SESSION_ID.test(data.sessionId)
      || typeof data.bundleId !== 'string' || !BUNDLE_ID.test(data.bundleId)
      || typeof data.method !== 'string' || !METHOD_NAME.test(data.method)) {
      throw new Error('Invalid project plugin request fields')
    }
    return data
  }
  if (size > MAX_REQUEST_BYTES) throw new Error('Project plugin request is too large')
  if (action === 'watch') {
    const keys = Object.keys(data)
    if (keys.some(key => key !== 'action' && key !== 'sessionId' && key !== 'since' && key !== 'eventSeq')
      || typeof data.sessionId !== 'string' || !SESSION_ID.test(data.sessionId)
      || typeof data.since !== 'string' || data.since.length > 128
      || (data.eventSeq !== undefined && (!Number.isSafeInteger(data.eventSeq) || data.eventSeq < 0))) {
      throw new Error('Invalid project plugin request fields')
    }
    return data
  }
  const fields = Object.hasOwn(FIELDS, action) ? FIELDS[action] : undefined
  if (!fields || fields.length !== Object.keys(data).length) {
    throw new Error('Invalid project plugin request fields')
  }
  if (typeof data.sessionId !== 'string' || !SESSION_ID.test(data.sessionId)) {
    throw new Error('Invalid project plugin request fields')
  }
  if (action === 'toggle' && (typeof data.bundleId !== 'string' || !BUNDLE_ID.test(data.bundleId) || typeof data.enabled !== 'boolean')) {
    throw new Error('Invalid project plugin request fields')
  }
  if (action === 'source' && (
    typeof data.bundleId !== 'string' || !BUNDLE_ID.test(data.bundleId)
    || typeof data.revision !== 'string' || !HEX.test(data.revision)
    || typeof data.clientRevision !== 'string' || !HEX.test(data.clientRevision)
    || typeof data.clientId !== 'string' || data.clientId.length > 214
  )) {
    throw new Error('Invalid project plugin request fields')
  }
  if (action === 'asset' && (
    typeof data.bundleId !== 'string' || !BUNDLE_ID.test(data.bundleId)
    || typeof data.revision !== 'string' || !HEX.test(data.revision)
    || typeof data.path !== 'string' || !data.path || data.path.length > 512
  )) {
    throw new Error('Invalid project plugin request fields')
  }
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
  const releaseHooks = retainProjectModuleHooks()
  const runtime = createProjectRuntime({
    scan: root => discoverBundles(root, { parse: parseBundle, compatible: compatibleManifest }),
    mount: (agent, bundle, info) => mountBundle(ctx, agent, bundle, info),
    readAsset: readBundleAsset,
    store: createProjectPluginStore(ctx.profileContext?.dir),
    watchWorkspace: watchWorkspaceDirectory,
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
    return async () => { lifetime.abort(); dispose(); await runtime.dispose(); releaseHooks() }
  }, 'project-plugins: route and runtime')
}
