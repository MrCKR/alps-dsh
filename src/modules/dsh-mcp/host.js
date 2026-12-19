import { MANAGEMENT_ROUTE } from './contract.js'
import { listenDshMcp } from './server.js'
import { openDshMcpStore } from './store.js'
import { discoverNativeTools, getAllowedRoots } from './tools.js'
import { createTunnelManager } from './tunnel.js'

export const name = 'my-dsh/dsh-mcp'
export const inject = ['connection', 'profileContext']

function reply(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

async function parseOwnerRequest(request) {
  if (request.method !== 'POST') throw Object.assign(new Error('Invalid method'), { status: 405 })
  const url = new URL(request.url)
  const host = request.headers.get('host') || url.host
  const origin = request.headers.get('origin')
  const site = request.headers.get('sec-fetch-site')
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
    || (origin && origin !== `${url.protocol}//${host}`)
    || (site && !['same-origin', 'none'].includes(site))
    || !request.body
    || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw Object.assign(new Error('Forbidden'), { status: 403 })
  }
  const chunks = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > 64 * 1024) throw Object.assign(new Error('Request too large'), { status: 413 })
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createDshMcpRuntime(ctx, { listen = listenDshMcp, tunnel = createTunnelManager() } = {}) {
  const store = openDshMcpStore(ctx.profileContext.dir)
  let listener = null
  let listenError = ''
  let disposed = false
  let serial = Promise.resolve()

  function runSerial(fn) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }

  async function ensureListening() {
    if (disposed) return
    const settings = store.getSettings()
    if (listener && listener.port === settings.port) {
      tunnel.sync(settings)
      return
    }
    if (listener) {
      const old = listener
      listener = null
      await old.close().catch(() => {})
    }
    try {
      listener = await listen({ ctx, store, port: settings.port })
      listenError = ''
      tunnel.sync(settings)
    } catch (error) {
      listenError = error?.code === 'EADDRINUSE'
        ? `端口 ${settings.port} 已被占用，请更换本机端口。`
        : (error instanceof Error ? error.message : String(error))
      tunnel.stop()
    }
  }

  async function buildStatus() {
    const settings = store.getSettings()
    const effectiveOrigin = settings.publicUrl || `http://127.0.0.1:${listener?.port ?? settings.port}`
    const workspaces = await getAllowedRoots(ctx, { ...settings, allowedRoots: [] })
    const nativeTools = await discoverNativeTools(ctx, settings)
    return {
      settings,
      running: Boolean(listener) && !disposed,
      port: listener?.port ?? settings.port,
      localUrl: `http://127.0.0.1:${listener?.port ?? settings.port}/mcp`,
      mcpUrl: `${effectiveOrigin}/mcp`,
      error: listenError,
      auth: store.authSummary(),
      tunnel: tunnel.snapshot(),
      workspaces,
      nativeTools: nativeTools.map(t => ({ name: t.name, description: t.description, host: t.host })),
      audit: store.getAuditLog(),
    }
  }

  async function handleAction(body) {
    const action = body?.action
    if (action === 'status') {
      return buildStatus()
    }
    if (action === 'save') {
      await runSerial(async () => {
        await store.updateSettings(body.settings)
        await ensureListening()
      })
      return buildStatus()
    }
    if (action === 'pair') {
      const pairing = store.generatePairingCode()
      const status = await buildStatus()
      return { ...status, pairingCode: pairing.code, pairingExpiresAt: pairing.expiresAt }
    }
    if (action === 'revokeAll') {
      await runSerial(() => store.revokeAll())
      return buildStatus()
    }
    if (action === 'clearAudit') {
      store.clearAudit()
      return buildStatus()
    }
    throw new Error('Unknown action')
  }

  async function start() {
    await runSerial(() => ensureListening())
  }

  async function dispose() {
    disposed = true
    tunnel.stop()
    await runSerial(async () => {
      if (listener) {
        const current = listener
        listener = null
        await current.close().catch(() => {})
      }
      await store.settled()
    })
  }

  return { start, handleAction, buildStatus, dispose, store }
}

export function apply(ctx) {
  const runtime = createDshMcpRuntime(ctx)
  void runtime.start()

  ctx.effect(() => {
    const disposeRoute = ctx.connection.fetch.register({
      path: MANAGEMENT_ROUTE,
      methods: ['POST'],
      requestBody: 'streaming',
      async fetch(request) {
        try {
          const body = await parseOwnerRequest(request)
          return reply(await runtime.handleAction(body))
        } catch (error) {
          const status = [403, 405, 413].includes(error?.status) ? error.status : 400
          return reply({ error: error instanceof Error ? error.message : '操作失败。' }, status)
        }
      },
    })
    return async () => {
      await Promise.all([disposeRoute(), runtime.dispose()])
    }
  }, 'dsh-mcp: local MCP server and owner route')
}
