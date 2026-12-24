import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000

export function encodeClientFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer ?? '')
  const mask = randomBytes(4)
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3]
  }
  return Buffer.concat([header, mask, masked])
}

/**
 * Pure Node HTTP/1.1 RFC 6455 WebSocket client.
 *
 * Node 24 / Electron's built-in undici `globalThis.WebSocket` fails handshake (code 1006)
 * against Tencent's `Wwebsvr` (`wss://openws.work.weixin.qq.com`). Forcing HTTP/1.1
 * (`ALPNProtocols: ['http/1.1']`, `agent: false`) over `node:https` / `node:http` connects reliably.
 */
export class NodeHttp1WebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  constructor(url, options = {}) {
    this.url = String(url)
    this.readyState = NodeHttp1WebSocket.CONNECTING
    this._listeners = new Map()
    this._req = null
    this._socket = null
    this._rxBuffer = Buffer.alloc(0)
    this._fragments = []
    this._fragmentBytes = 0
    this._closeEmitted = false
    this._maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD
    this._handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this._connect(options)
  }

  addEventListener(type, listener) {
    if (typeof listener !== 'function') return
    let list = this._listeners.get(type)
    if (!list) {
      list = []
      this._listeners.set(type, list)
    }
    list.push(listener)
  }

  removeEventListener(type, listener) {
    const list = this._listeners.get(type)
    if (!list) return
    const idx = list.indexOf(listener)
    if (idx !== -1) list.splice(idx, 1)
  }

  _emit(type, event) {
    const list = this._listeners.get(type)
    if (!list || !list.length) return
    for (const fn of [...list]) {
      try { fn(event) } catch {}
    }
  }

  _emitCloseOnce(code = 1006, reason = '', wasClean = false) {
    if (this._closeEmitted) return
    this._closeEmitted = true
    this.readyState = NodeHttp1WebSocket.CLOSED
    this._rxBuffer = Buffer.alloc(0)
    this._fragments = []
    this._fragmentBytes = 0
    this._emit('close', { code, reason, wasClean })
  }

  _fail(message, code = 1006) {
    const error = message instanceof Error ? message : new Error(String(message || 'WebSocket connection failed'))
    this._emit('error', { error, message: error.message })
    this._destroyTransport()
    this._emitCloseOnce(code, error.message, false)
  }

  _destroyTransport() {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer)
      this._handshakeTimer = null
    }
    const req = this._req
    this._req = null
    if (req) {
      try { req.destroy() } catch {}
    }
    const sock = this._socket
    this._socket = null
    if (sock) {
      try { sock.destroy() } catch {}
    }
  }

  _connect(options) {
    let parsed
    try {
      parsed = new URL(this.url)
    } catch (err) {
      queueMicrotask(() => this._fail(err))
      return
    }
    const isSecure = parsed.protocol === 'wss:'
    if (!isSecure && parsed.protocol !== 'ws:') {
      queueMicrotask(() => this._fail(`Unsupported WebSocket protocol: ${parsed.protocol}`))
      return
    }

    const transport = isSecure ? https : http
    const port = parsed.port ? Number(parsed.port) : (isSecure ? 443 : 80)
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`
    const secKey = randomBytes(16).toString('base64')
    const expectedAccept = createHash('sha1').update(secKey + WS_GUID).digest('base64')

    const req = transport.request({
      hostname: parsed.hostname,
      port,
      path,
      method: 'GET',
      agent: false,
      ...(isSecure ? { servername: parsed.hostname, ALPNProtocols: ['http/1.1'] } : {}),
      headers: {
        Host: parsed.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': secKey,
        'Sec-WebSocket-Version': '13',
        ...(options.headers || {}),
      },
    })
    this._req = req

    this._handshakeTimer = setTimeout(() => {
      this._handshakeTimer = null
      if (this.readyState === NodeHttp1WebSocket.CONNECTING) {
        this._fail(`WebSocket 握手超时 (${this._handshakeTimeoutMs}ms)`)
      }
    }, this._handshakeTimeoutMs)
    this._handshakeTimer.unref?.()

    req.on('response', res => {
      res.resume()
      this._fail(`WebSocket 握手被拒绝 (HTTP ${res.statusCode})`)
    })

    req.on('error', err => {
      if (this.readyState === NodeHttp1WebSocket.CLOSED) return
      this._fail(err)
    })

    req.on('upgrade', (res, socket, head) => {
      if (this._handshakeTimer) {
        clearTimeout(this._handshakeTimer)
        this._handshakeTimer = null
      }
      this._req = null
      if (this.readyState !== NodeHttp1WebSocket.CONNECTING) {
        try { socket.destroy() } catch {}
        return
      }
      const accept = String(res.headers['sec-websocket-accept'] || '').trim()
      if (accept !== expectedAccept) {
        try { socket.destroy() } catch {}
        this._fail('WebSocket Sec-WebSocket-Accept 校验失败', 1002)
        return
      }

      this._socket = socket
      socket.setNoDelay?.(true)
      socket.setKeepAlive?.(true, 30000)
      this.readyState = NodeHttp1WebSocket.OPEN
      this._emit('open', {})

      socket.on('data', chunk => this._onSocketData(chunk))
      socket.on('error', err => {
        if (this.readyState === NodeHttp1WebSocket.CLOSED) return
        this._fail(err)
      })
      socket.on('close', () => {
        this._socket = null
        this._emitCloseOnce(1006, '', false)
      })
      socket.on('end', () => {
        try { socket.destroy() } catch {}
      })

      if (head && head.length > 0) {
        this._onSocketData(head)
      }
    })

    req.end()
  }

  _onSocketData(chunk) {
    if (!chunk || !chunk.length || this.readyState === NodeHttp1WebSocket.CLOSED) return
    this._rxBuffer = this._rxBuffer.length === 0 ? chunk : Buffer.concat([this._rxBuffer, chunk])

    while (this._rxBuffer.length >= 2 && this.readyState !== NodeHttp1WebSocket.CLOSED) {
      const b0 = this._rxBuffer[0]
      const b1 = this._rxBuffer[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      if (rsv !== 0) {
        this._fail('WebSocket 收到不支持的扩展帧 (RSV != 0)', 1002)
        return
      }
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f
      let offset = 2
      let payloadLen = len7

      if (len7 === 126) {
        if (this._rxBuffer.length < 4) return
        payloadLen = this._rxBuffer.readUInt16BE(2)
        offset = 4
      } else if (len7 === 127) {
        if (this._rxBuffer.length < 10) return
        const bigLen = this._rxBuffer.readBigUInt64BE(2)
        if (bigLen > BigInt(this._maxPayloadBytes)) {
          this._fail('WebSocket 单帧数据超出大小限制', 1009)
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > this._maxPayloadBytes) {
        this._fail('WebSocket 单帧数据超出大小限制', 1009)
        return
      }

      const maskLen = masked ? 4 : 0
      const frameLen = offset + maskLen + payloadLen
      if (this._rxBuffer.length < frameLen) return

      const payload = Buffer.from(this._rxBuffer.subarray(offset + maskLen, frameLen))
      if (masked) {
        const mask = this._rxBuffer.subarray(offset, offset + 4)
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3]
        }
      }

      this._rxBuffer = frameLen === this._rxBuffer.length
        ? Buffer.alloc(0)
        : Buffer.from(this._rxBuffer.subarray(frameLen))

      if (opcode === 0x9) {
        // Ping -> masked Pong
        if (this.readyState === NodeHttp1WebSocket.OPEN && this._socket) {
          try {
            this._socket.write(encodeClientFrame(0xA, payload.subarray(0, 125)))
          } catch {}
        }
        continue
      }

      if (opcode === 0xA) {
        // Pong
        continue
      }

      if (opcode === 0x8) {
        // Close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        if (this.readyState === NodeHttp1WebSocket.OPEN && this._socket) {
          this.readyState = NodeHttp1WebSocket.CLOSING
          const replyPayload = Buffer.allocUnsafe(2)
          replyPayload.writeUInt16BE(code >= 1000 && code < 5000 ? code : 1000, 0)
          try { this._socket.write(encodeClientFrame(0x8, replyPayload)) } catch {}
        }
        this._destroyTransport()
        this._emitCloseOnce(code, reason, true)
        return
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._fragments = []
          this._fragmentBytes = 0
          this._emit('message', { data: payload.toString('utf8') })
        } else {
          this._fragments = [payload]
          this._fragmentBytes = payload.length
        }
        continue
      }

      if (opcode === 0x0) {
        this._fragmentBytes += payload.length
        if (this._fragmentBytes > this._maxPayloadBytes) {
          this._fail('WebSocket 分片消息超出大小限制', 1009)
          return
        }
        this._fragments.push(payload)
        if (fin) {
          const full = Buffer.concat(this._fragments).toString('utf8')
          this._fragments = []
          this._fragmentBytes = 0
          this._emit('message', { data: full })
        }
        continue
      }

      this._fail(`WebSocket 未知帧类型 (opcode=${opcode})`, 1002)
      return
    }
  }

  send(data) {
    if (this.readyState !== NodeHttp1WebSocket.OPEN || !this._socket) {
      throw new Error('WebSocket is not open')
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    this._socket.write(encodeClientFrame(0x1, buf))
  }

  close(code = 1000, reason = '') {
    if (this.readyState === NodeHttp1WebSocket.CLOSED) return
    if (this.readyState === NodeHttp1WebSocket.OPEN && this._socket) {
      this.readyState = NodeHttp1WebSocket.CLOSING
      const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf8')
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
      payload.writeUInt16BE(code, 0)
      reasonBuf.copy(payload, 2)
      try { this._socket.write(encodeClientFrame(0x8, payload)) } catch {}
    }
    this._destroyTransport()
    this._emitCloseOnce(code, String(reason), true)
  }

  terminate() {
    if (this.readyState === NodeHttp1WebSocket.CLOSED) return
    this._destroyTransport()
    this._emitCloseOnce(1006, 'terminated', false)
  }
}
