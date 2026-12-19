import { CORE_NATIVE_TOOL_SET, MANAGEMENT_ROUTE } from './contract.js'
import { listenDshMcp } from './server.js'
import { openDshMcpStore } from './store.js'
import { discoverAllNativeTools, getWorkspaces } from './tools.js'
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
  const guardedAgents = new WeakSet()
  const guardDisposers = new Set()
  let listener = null
  let listenError = ''
  let disposed = false
  let serial = Promise.resolve()

  function runSerial(fn) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }

  // Permanently block human/local LLM turns on any MCP-marked session.
  function guardMcpAgent(agent) {
    if (!agent || !store.isMcpSession(agent.id) || guardedAgents.has(agent)) return
    if (typeof agent.ctx?.waterfall !== 'function') return
    guardedAgents.add(agent)
    try {
      const disposeGuard = agent.ctx.waterfall('agent/pre-step', () => ({
        kind: 'reject',
        reason: '此会话为远端 MCP 专属只读会话，无法在此发送消息。',
      }))
      if (typeof disposeGuard === 'function') guardDisposers.add(disposeGuard)
    } catch {
      // Ignore if agent scope is already disposed.
    }
  }

  function guardExistingAgents() {
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (agents?.list) {
      for (const agent of agents.list()) guardMcpAgent(agent)
    }
  }

  async function ensureListening() {
    if (disposed) return
    const settings = store.getSettings()
    if (!settings.endpointPath) {
      if (listener) {
        const old = listener
        listener = null
        await old.close().catch(() => {})
      }
      tunnel.stop()
      listenError = '请先填写路径后缀（例如 office 或 /office）并保存后启动服务。'
      return
    }
    if (listener && listener.port === settings.port) {
      listenError = ''
      tunnel.sync(settings)
      return
    }
    if (listener) {
      const old = listener
      listener = null
      await old.close().catch(() => {})
    }
    try {
      listener = await listen({
        ctx,
        store,
        port: settings.port,
        onActivateSession: agent => guardMcpAgent(agent),
        getDynamicOrigin: () => tunnel.snapshot().quickUrl || '',
      })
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
    const tunnelSnap = tunnel.snapshot()
    const effectiveOrigin = settings.tunnelMode === 'quick'
      ? (tunnelSnap.quickUrl || '')
      : (settings.publicUrl || `http://127.0.0.1:${listener?.port ?? settings.port}`)
    const workspaces = await getWorkspaces(ctx)
    const allNative = await discoverAllNativeTools(ctx, store)
    const extraNative = allNative.filter(t => !CORE_NATIVE_TOOL_SET.has(t.name))
    return {
      settings,
      running: Boolean(listener) && !disposed,
      port: listener?.port ?? settings.port,
      localUrl: settings.endpointPath ? `http://127.0.0.1:${listener?.port ?? settings.port}${settings.endpointPath}` : '',
      mcpUrl: settings.endpointPath && effectiveOrigin ? `${effectiveOrigin}${settings.endpointPath}` : '',
      error: listenError,
      auth: store.authSummary(),
      mcpSessions: store.sessionsSummary(),
      tunnel: tunnelSnap,
      workspaces: workspaces.map(w => w.path),
      nativeTools: extraNative.map(t => ({ name: t.name, description: t.description, host: t.host })),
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
    if (action === 'deactivate') {
      await runSerial(() => store.releaseActiveSession())
      return buildStatus()
    }
    if (action === 'installCloudflared') {
      await runSerial(() => tunnel.install(store.getSettings().tunnelBin))
      return buildStatus()
    }
    if (action === 'loginCloudflared') {
      tunnel.startLogin(store.getSettings().tunnelBin)
      return buildStatus()
    }
    if (action === 'setupNamedTunnel') {
      await runSerial(async () => {
        const current = store.getSettings()
        const result = await tunnel.setupNamed({
          binHint: current.tunnelBin,
          tunnelName: body.tunnelName,
          hostname: body.hostname,
        })
        await store.updateSettings({
          ...current,
          ...(body.endpointPath ? { endpointPath: body.endpointPath } : {}),
          tunnelMode: 'named',
          tunnelEnabled: true,
          tunnelName: result.tunnelId,
          publicUrl: result.publicUrl,
        })
        await ensureListening()
      })
      return buildStatus()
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
    guardExistingAgents()
    await runSerial(() => ensureListening())
  }

  async function dispose() {
    disposed = true
    if (typeof tunnel.dispose === 'function') tunnel.dispose()
    else tunnel.stop()
    for (const off of guardDisposers) {
      try { off() } catch {}
    }
    guardDisposers.clear()
    await runSerial(async () => {
      if (listener) {
        const current = listener
        listener = null
        await current.close().catch(() => {})
      }
      await store.settled()
    })
  }

  return { start, handleAction, buildStatus, dispose, store, guardMcpAgent }
}

export function apply(ctx) {
  const runtime = createDshMcpRuntime(ctx)
  void runtime.start()

  ctx.effect(() => {
    const offAgent = ctx.on?.('agent/created', ({ agent }) => runtime.guardMcpAgent(agent))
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
      offAgent?.()
      await Promise.all([disposeRoute(), runtime.dispose()])
    }
  }, 'dsh-mcp: local MCP server, session lock and owner route')
}
