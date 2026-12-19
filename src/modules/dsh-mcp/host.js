import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { CORE_NATIVE_TOOL_SET, MANAGEMENT_ROUTE } from './contract.js'
import { listenDshMcp } from './server.js'
import { openDshMcpStore } from './store.js'
import { discoverAllNativeTools, getService, getWorkspaces } from './tools.js'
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
  const store = openDshMcpStore(getService(ctx, 'profileContext').dir)
  const guardedAgents = new WeakSet()
  const nativeRootAgents = new WeakSet()
  const pendingRootMounts = new WeakMap()
  const guardDisposers = new Set()
  const scopeDisposers = new Set()
  let standaloneScope = null
  let standaloneKey
  let standaloneToolCtx = null
  let standalonePromise = null
  let listener = null
  let listenError = ''
  let disposed = false
  let serial = Promise.resolve()

  function runSerial(fn) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }

  // Global Cordis waterfall listener for `agent/pre-step` (same pattern as DSH ArchivedSessionGate).
  // Never call `ctx.waterfall('agent/pre-step', ...)`, which *emits* the waterfall instead of subscribing!
  if (typeof ctx.on === 'function') {
    const offGlobalPreStep = ctx.on('agent/pre-step', (payload, next) =>
      store.isMcpSession(payload?.agent?.id)
        ? Promise.resolve({ kind: 'reject' })
        : (typeof next === 'function' ? next() : undefined))
    if (typeof offGlobalPreStep === 'function') guardDisposers.add(offGlobalPreStep)
  }

  async function ensureStandaloneToolScope() {
    if (disposed || standaloneScope) return standaloneKey
    if (standalonePromise) return standalonePromise
    const toolsService = getService(ctx, 'tools')
    if (typeof ctx.plugin !== 'function' || typeof toolsService?.setRoot !== 'function') return undefined
    standalonePromise = (async () => {
      const key = {}
      const minted = createScope(ctx, key)
      try {
        await minted.ctx.fiber.await()
        if (disposed) {
          await minted.dispose().catch(() => {})
          return undefined
        }
        await getService(ctx, 'agentPresets')?.mount?.(minted.ctx).catch(() => {})
        const scopedTools = getService(minted.ctx, 'tools')
        if (!scopedTools?.setRoot) {
          await minted.dispose().catch(() => {})
          return undefined
        }
        scopedTools.setRoot(new NativeToolRegistry())
        minted.ctx.inject?.(['tools'], injected => {
          standaloneToolCtx = injected
        })
        standaloneScope = minted
        standaloneKey = key
        return standaloneKey
      } catch {
        await minted.dispose().catch(() => {})
        return undefined
      }
    })().finally(() => {
      standalonePromise = null
    })
    return standalonePromise
  }

  // Permanently block human/local LLM turns on any MCP-marked session,
  // grant owner tool preset, and mount DSH NativeToolRegistry on its Agent scope.
  async function guardMcpAgent(agent) {
    if (!agent || !store.isMcpSession(agent.id) || disposed) return
    if (typeof ctx.on !== 'function' && !guardedAgents.has(agent) && typeof agent.ctx?.on === 'function') {
      guardedAgents.add(agent)
      try {
        const disposeGuard = agent.ctx.on('agent/pre-step', (_payload, _next) =>
          Promise.resolve({ kind: 'reject' }))
        if (typeof disposeGuard === 'function') guardDisposers.add(disposeGuard)
      } catch {
        // Ignore if agent scope is already disposed.
      }
    }
    const permissions = getService(ctx, 'permissionPresets')
    if (permissions?.set && agent.session && permissions.current?.(agent.session) !== 'danger-full-access') {
      try { permissions.set(agent.session, 'danger-full-access') } catch {}
    }
    const toolsService = getService(ctx, 'tools')
    if (!nativeRootAgents.has(agent) && typeof ctx.plugin === 'function' && typeof toolsService?.setRoot === 'function' && agent.ctx) {
      let pending = pendingRootMounts.get(agent)
      if (!pending) {
        const agentKey = scopeOf(agent.ctx)
        if (agentKey !== undefined) {
          pending = (async () => {
            const minted = createScope(ctx, agentKey)
            try {
              await minted.ctx.fiber.await()
              if (disposed) {
                await minted.dispose().catch(() => {})
                return
              }
              getService(minted.ctx, 'tools')?.setRoot(new NativeToolRegistry())
              nativeRootAgents.add(agent)
              scopeDisposers.add(() => minted.dispose())
            } catch {
              await minted.dispose().catch(() => {})
            }
          })().finally(() => pendingRootMounts.delete(agent))
          pendingRootMounts.set(agent, pending)
        }
      }
      await pending
    }
  }

  async function guardExistingAgents() {
    const agents = getService(ctx, 'agents')
    if (agents?.list) {
      await Promise.all(agents.list().map(agent => guardMcpAgent(agent)))
    }
  }

  async function ensureListening() {
    if (disposed) return
    await ensureStandaloneToolScope()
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
        getToolScope: () => standaloneKey,
        getToolContext: () => standaloneToolCtx ?? ctx,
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
    await ensureStandaloneToolScope()
    const settings = store.getSettings()
    const tunnelSnap = tunnel.snapshot()
    const effectiveOrigin = settings.tunnelMode === 'quick'
      ? (tunnelSnap.quickUrl || '')
      : (settings.publicUrl || `http://127.0.0.1:${listener?.port ?? settings.port}`)
    const workspaces = await getWorkspaces(ctx)
    const allNative = await discoverAllNativeTools(ctx, store, standaloneKey)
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
    await guardExistingAgents()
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
    const scopes = [...scopeDisposers]
    scopeDisposers.clear()
    if (standaloneScope) {
      const currentScope = standaloneScope
      standaloneScope = null
      standaloneKey = undefined
      standaloneToolCtx = null
      scopes.push(() => currentScope.dispose())
    }
    await Promise.allSettled(scopes.map(fn => fn()))
    await runSerial(async () => {
      if (listener) {
        const current = listener
        listener = null
        await current.close().catch(() => {})
      }
      await store.settled()
    })
  }

  return {
    start,
    handleAction,
    buildStatus,
    dispose,
    store,
    guardMcpAgent,
    guardExistingAgents,
    ensureStandaloneToolScope,
    getToolScope: () => standaloneKey,
    getToolContext: () => standaloneToolCtx ?? ctx,
  }
}

export function apply(ctx) {
  const runtime = createDshMcpRuntime(ctx)
  void runtime.start()

  // `tools` and `agents` may mount after `dsh-mcp` during Host boot; wire them reactively without blocking startup.
  ctx.inject?.(['tools'], () => { void runtime.ensureStandaloneToolScope() })
  ctx.inject?.(['agents'], () => { void runtime.guardExistingAgents() })

  ctx.effect(() => {
    const offAgent = ctx.on?.('agent/created', ({ agent }) => { void runtime.guardMcpAgent(agent) })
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
