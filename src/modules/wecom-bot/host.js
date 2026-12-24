import { MANAGEMENT_ROUTE } from './contract.js'
import { createWecomBridge, defaultFallbackCwd, getService, listAvailableWorkspaces } from './bridge.js'
import { openWecomBotStore } from './store.js'
import { createWecomWsClient } from './ws-client.js'

export const name = 'my-dsh/wecom-bot'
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

export function createWecomBotRuntime(ctx, {
  WebSocketImpl,
  downloadMedia,
  coalesceTextMs,
  coalesceMediaMs,
  coalesceMaxMs,
} = {}) {
  const profileDir = getService(ctx, 'profileContext').dir
  const store = openWecomBotStore(profileDir)
  let disposed = false
  let serial = Promise.resolve()
  let bridge = null

  function runSerial(fn) {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }

  const wsClient = createWecomWsClient({
    ...(WebSocketImpl ? { WebSocketImpl } : {}),
    logger: ctx.logger,
    onMessage: frame => {
      if (!disposed && bridge) void bridge.handleIncomingMessage(frame)
    },
    onEvent: frame => {
      if (!disposed && bridge) void bridge.handleIncomingEvent(frame)
    },
    onStatusChange: snap => {
      if (snap.state === 'authenticated') {
        store.recordActivity('ws', '企业微信长连接已建立并认证成功')
      } else if (snap.state === 'kicked') {
        store.recordActivity('ws', snap.lastError || '长连接被新连接顶下线')
      } else if (snap.state === 'auth_failed') {
        store.recordActivity('error', snap.lastError || '企业微信机器人认证失败')
      }
    },
  })

  bridge = createWecomBridge({
    ctx,
    store,
    wsClient,
    ...(downloadMedia ? { downloadMedia } : {}),
    ...(typeof coalesceTextMs === 'number' ? { coalesceTextMs } : {}),
    ...(typeof coalesceMediaMs === 'number' ? { coalesceMediaMs } : {}),
    ...(typeof coalesceMaxMs === 'number' ? { coalesceMaxMs } : {}),
    logger: ctx.logger,
  })

  function syncConnection() {
    if (disposed) return
    const creds = store.getCredentials()
    if (!creds.botId || !creds.secret) {
      wsClient.disconnect('unconfigured')
      return
    }
    wsClient.connect(creds)
  }

  function buildStatus() {
    const workspaces = listAvailableWorkspaces(ctx)
    return {
      settings: store.getPublicSettings(),
      connection: wsClient.snapshot(),
      activeTurns: bridge.activeTurnCount(),
      bindings: store.listBindings().map(item => ({
        chatKey: item.chatKey,
        chatType: item.chatType,
        sessionId: item.sessionId,
        cwd: item.cwd,
        title: item.title,
        updatedAt: item.updatedAt,
        messageCount: item.messageCount,
      })),
      workspaces: workspaces.map(w => w.path),
      fallbackCwd: defaultFallbackCwd(),
      activity: store.getActivity(),
    }
  }

  async function handleAction(body) {
    const action = body?.action
    if (action === 'status') {
      return buildStatus()
    }
    if (action === 'save') {
      await runSerial(async () => {
        const prevCreds = store.getCredentials()
        await store.updateSettings(body.settings, {
          secret: body.secret,
          clearSecret: Boolean(body.clearSecret),
        })
        const nextCreds = store.getCredentials()
        const credsChanged = prevCreds.botId !== nextCreds.botId
          || prevCreds.secret !== nextCreds.secret
          || prevCreds.wsUrl !== nextCreds.wsUrl
        const snap = wsClient.snapshot()
        if (credsChanged || !snap.authenticated) {
          syncConnection()
        }
      })
      return buildStatus()
    }
    if (action === 'reconnect') {
      await runSerial(async () => {
        syncConnection()
      })
      return buildStatus()
    }
    if (action === 'disconnect') {
      await runSerial(async () => {
        wsClient.disconnect('stopped')
      })
      return buildStatus()
    }
    if (action === 'resetOwner') {
      await runSerial(() => store.resetOwner())
      return buildStatus()
    }
    if (action === 'unbindChat') {
      if (typeof body.chatKey === 'string' && body.chatKey) {
        await runSerial(() => store.removeBinding(body.chatKey))
      }
      return buildStatus()
    }
    if (action === 'clearBindings') {
      await runSerial(() => store.clearBindings())
      return buildStatus()
    }
    if (action === 'clearActivity') {
      store.clearActivity()
      return buildStatus()
    }
    throw new Error('Unknown action')
  }

  function start() {
    syncConnection()
  }

  async function dispose() {
    disposed = true
    wsClient.disconnect('stopped')
    await bridge.dispose()
    await runSerial(() => store.settled())
    await store.settled()
  }

  return {
    start,
    dispose,
    handleAction,
    buildStatus,
    store,
    wsClient,
    bridge,
  }
}

export function apply(ctx) {
  const runtime = createWecomBotRuntime(ctx)
  runtime.start()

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
  }, 'wecom-bot: WebSocket long-connection bridge and owner route')
}
