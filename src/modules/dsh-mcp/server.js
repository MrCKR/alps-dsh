import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { MAX_REQUEST_BYTES, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './contract.js'
import { handleOAuthRequest, resolvePublicOrigin } from './oauth.js'
import { callExposedTool, listExposedTools } from './tools.js'

const MAX_SESSIONS = 128

function readBody(req, limit = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.byteLength
      if (total > limit) {
        req.destroy()
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version')
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate')
}

export async function listenDshMcp({ ctx, store, port }) {
  const mcpSessions = new Map() // sessionId -> { clientId, protocolVersion, createdAt }
  const inFlight = new Set()

  async function dispatchRpc(message, { auth, sessionId, signal }) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { response: jsonRpcError(message?.id, -32600, 'Invalid JSON-RPC request') }
    }
    const { id, method, params } = message
    const isNotification = id === undefined

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION
      const nextSessionId = randomUUID()
      mcpSessions.set(nextSessionId, { clientId: auth.clientId, protocolVersion: negotiated, createdAt: Date.now() })
      if (mcpSessions.size > MAX_SESSIONS) {
        const oldest = mcpSessions.keys().next().value
        mcpSessions.delete(oldest)
      }
      return {
        sessionId: nextSessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'alps-dsh-mcp', version: '1.0.0' },
            instructions: 'Connected to local DeepSeek Harness (DSH). For long-running work, prefer dsh_send_message and later inspect progress with dsh_read_session.',
          },
        },
      }
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return { response: null }
    }

    if (method === 'ping') {
      return { response: isNotification ? null : { jsonrpc: '2.0', id, result: {} } }
    }

    if (sessionId && !mcpSessions.has(sessionId)) {
      // Allow stateless clients or re-initialized clients gracefully while tracking known sessions.
      mcpSessions.set(sessionId, { clientId: auth.clientId, protocolVersion: PROTOCOL_VERSION, createdAt: Date.now() })
    }

    if (method === 'tools/list') {
      const tools = await listExposedTools(ctx, store.getSettings())
      return { response: { jsonrpc: '2.0', id, result: { tools } } }
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name ?? '').trim()
      if (!toolName) {
        return { response: jsonRpcError(id, -32602, 'Missing tool name') }
      }
      const outcome = await callExposedTool(ctx, store, toolName, params?.arguments ?? {}, signal)
      return { response: { jsonrpc: '2.0', id, result: outcome } }
    }

    if (method === 'resources/list') {
      return { response: { jsonrpc: '2.0', id, result: { resources: [] } } }
    }

    if (method === 'prompts/list') {
      return { response: { jsonrpc: '2.0', id, result: { prompts: [] } } }
    }

    return { response: isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`) }
  }

  const server = createServer(async (req, res) => {
    setCorsHeaders(req, res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || `127.0.0.1:${port}`}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, server: 'alps-dsh-mcp' })
      return
    }

    try {
      const handledOAuth = await handleOAuthRequest({ req, res, url, readBody, store })
      if (handledOAuth) return
    } catch (error) {
      sendJson(res, error?.status || 500, { error: 'server_error', error_description: 'OAuth handler failed.' })
      return
    }

    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not Found' })
      return
    }

    // Enforce Bearer token auth on /mcp with RFC 9728 WWW-Authenticate discovery hint.
    const authHeader = String(req.headers.authorization ?? '')
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const auth = store.verifyAccessToken(bearer)
    if (!auth) {
      const origin = resolvePublicOrigin(req, store.getSettings())
      sendJson(res, 401, { error: 'unauthorized', error_description: 'Valid Bearer token required.' }, {
        'WWW-Authenticate': `Bearer realm="alps-dsh-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      })
      return
    }

    if (req.method === 'DELETE') {
      const sessionId = String(req.headers['mcp-session-id'] ?? '')
      if (sessionId) mcpSessions.delete(sessionId)
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' })
      res.end()
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' })
      res.end()
      return
    }

    let raw
    try {
      raw = await readBody(req, MAX_REQUEST_BYTES)
    } catch (error) {
      sendJson(res, error?.status || 400, jsonRpcError(null, -32700, 'Failed to read request body'))
      return
    }

    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error'))
      return
    }

    const controller = new AbortController()
    inFlight.add(controller)
    const onClose = () => { if (!res.writableEnded) controller.abort() }
    res.once('close', onClose)

    try {
      const incomingSessionId = String(req.headers['mcp-session-id'] ?? '')
      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          sendJson(res, 400, jsonRpcError(null, -32600, 'Empty batch'))
          return
        }
        const responses = []
        let createdSessionId = ''
        for (const item of payload) {
          const out = await dispatchRpc(item, { auth, sessionId: incomingSessionId, signal: controller.signal })
          if (out.sessionId) createdSessionId = out.sessionId
          if (out.response) responses.push(out.response)
        }
        const headers = createdSessionId ? { 'Mcp-Session-Id': createdSessionId } : {}
        if (responses.length === 0) {
          res.writeHead(202, headers)
          res.end()
          return
        }
        sendJson(res, 200, responses, headers)
        return
      }

      const out = await dispatchRpc(payload, { auth, sessionId: incomingSessionId, signal: controller.signal })
      const headers = out.sessionId ? { 'Mcp-Session-Id': out.sessionId } : {}
      if (!out.response) {
        res.writeHead(202, headers)
        res.end()
        return
      }
      sendJson(res, 200, out.response, headers)
    } catch (error) {
      sendJson(res, 500, jsonRpcError(payload?.id, -32603, error instanceof Error ? error.message : 'Internal error'))
    } finally {
      res.removeListener('close', onClose)
      inFlight.delete(controller)
    }
  })

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port

  return {
    port: actualPort,
    async close() {
      for (const ctrl of inFlight) ctrl.abort()
      inFlight.clear()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}
