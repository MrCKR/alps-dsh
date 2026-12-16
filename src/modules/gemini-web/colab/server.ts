import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export type ColabServerOptions = {
  port: number
  key: string
  onHeartbeat(payload: Record<string, unknown>): Promise<{ id: string; status: string }>
}

const host = '127.0.0.1'

class Invalid extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return
  res.setTimeout(15000)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
  res.end(JSON.stringify(body))
}

function reject(res: ServerResponse, status: number, code: string, message: string) {
  reply(res, status, { error: { code, message } })
}

async function readJson(req: IncomingMessage, res: ServerResponse, limit = 64 * 1024) {
  const tooLarge = new Invalid('Heartbeat payload too large.', 413)
  if (Number(req.headers['content-length']) > limit) throw tooLarge
  if (req.headers.expect) res.writeContinue()
  const type = req.headers['content-type'] ?? ''
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding'] || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)) {
    throw new Invalid('Expected application/json.', 415)
  }
  let total = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length
    if (total > limit) throw tooLarge
    chunks.push(chunk)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
  } catch {
    throw new Invalid('Malformed JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Invalid('Expected a JSON object.')
  }
  return parsed as Record<string, unknown>
}

/**
 * Starts a loopback-only HTTP webhook server for Colab training telemetry heartbeats.
 */
export async function listenColab({ port, key, onHeartbeat }: ColabServerOptions): Promise<{ port: number; close(): Promise<void> }> {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof key !== 'string' || !/^[\w.-]{32,128}$/.test(key)) {
    throw Object.assign(new Error('Invalid local Colab server configuration.'), { code: 'INVALID' })
  }
  const expected = Buffer.from('Bearer ' + key)
  const active = new Set<AbortController>()
  let closing: Promise<void> | undefined

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const headers = req.headersDistinct
    if (headers.host?.length !== 1 || headers.host[0] !== `${host}:${req.socket.localPort}` || headers.origin || headers['sec-fetch-site']?.some(s => s !== 'none')) {
      return reject(res, 403, 'FORBIDDEN', 'Forbidden origin or host.')
    }
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (headers.authorization?.length !== 1 || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return reject(res, 401, 'AUTH', 'A valid local bearer key is required.')
    }
    if (req.method === 'GET' && req.url === '/v1/colab/health') {
      return reply(res, 200, { ok: true })
    }
    if (req.method !== 'POST' || req.url !== '/v1/colab/heartbeat') {
      return reject(res, 404, 'NOT_FOUND', 'Unknown endpoint.')
    }
    if (closing || active.size >= 8) {
      return reject(res, 429, 'BUSY', 'Colab monitor busy.')
    }
    const controller = new AbortController()
    active.add(controller)
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const payload = await readJson(req, res)
      controller.signal.throwIfAborted()
      const result = await onHeartbeat(payload)
      reply(res, 200, { ok: true, ...result })
    } finally {
      res.off('close', abort)
      active.delete(controller)
    }
  }

  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 15000, connectionsCheckingInterval: 1000 })
  server.maxConnections = 16
  server.maxHeadersCount = 0
  server.maxRequestsPerSocket = 1
  server.setTimeout(15000)

  const dispatch = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch(err => {
      if (err instanceof Invalid) return reject(res, err.status, 'INVALID', err.message)
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'FAILED'
      reject(res, code === 'INVALID' ? 400 : 500, code, 'Failed to process Colab heartbeat.')
    })
  }
  server.on('request', dispatch)
  server.on('checkContinue', dispatch)
  server.listen(port, host)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Missing loopback address.')
  }
  return {
    port: address.port,
    close() {
      return closing ??= new Promise<void>(resolve => {
        server.close(() => resolve())
        for (const controller of active) controller.abort()
        server.closeAllConnections()
      })
    },
  }
}
