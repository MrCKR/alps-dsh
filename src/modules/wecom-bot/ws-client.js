import { createDecipheriv, randomBytes } from 'node:crypto'
import { DEFAULT_WS_URL } from './contract.js'
import { NodeHttp1WebSocket } from './rfc6455-ws.js'

export const WsCmd = Object.freeze({
  SUBSCRIBE: 'aibot_subscribe',
  HEARTBEAT: 'ping',
  RESPONSE: 'aibot_respond_msg',
  RESPONSE_WELCOME: 'aibot_respond_welcome_msg',
  RESPONSE_UPDATE: 'aibot_respond_update_msg',
  SEND_MSG: 'aibot_send_msg',
  CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
})

export function generateReqId(prefix = 'req') {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`
}

/**
 * Decrypt WeCom Smart Bot AES-256-CBC encrypted media (32-byte PKCS#7 block padding, IV = key[0..16]).
 */
export function decryptWecomMedia(encryptedBuffer, aesKey) {
  const input = Buffer.isBuffer(encryptedBuffer) ? encryptedBuffer : Buffer.from(encryptedBuffer ?? [])
  if (!input.length) throw new Error('decryptWecomMedia: empty payload')
  if (typeof aesKey !== 'string' || !aesKey.trim()) return input

  const trimmed = aesKey.trim()
  const paddedBase64 = trimmed.length % 4 === 0 ? trimmed : trimmed.padEnd(trimmed.length + (4 - (trimmed.length % 4)), '=')
  const key = Buffer.from(paddedBase64, 'base64')
  if (key.length !== 32) {
    throw new Error(`decryptWecomMedia: invalid AES key length (${key.length}, expected 32)`)
  }
  const iv = key.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(input), decipher.final()])
  if (!decrypted.length) throw new Error('decryptWecomMedia: empty decrypted payload')

  const padLen = decrypted[decrypted.length - 1]
  if (padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`decryptWecomMedia: invalid PKCS#7 padding (${padLen})`)
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i++) {
    if (decrypted[i] !== padLen) {
      throw new Error('decryptWecomMedia: corrupted PKCS#7 padding bytes')
    }
  }
  return decrypted.subarray(0, decrypted.length - padLen)
}

export function detectImageMediaType(buffer) {
  if (!buffer || buffer.length < 12) return null
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif'
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

export function detectVideoExtension(buffer) {
  if (!buffer || buffer.length < 12) return null
  if (buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
    const brand = buffer.subarray(8, 12).toString('ascii')
    return brand === 'qt  ' ? '.mov' : '.mp4'
  }
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return '.webm'
  }
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x41 && buffer[9] === 0x56 && buffer[10] === 0x49 && buffer[11] === 0x20
  ) {
    return '.avi'
  }
  return null
}

function parseContentDispositionFilename(header) {
  if (typeof header !== 'string' || !header) return ''
  const utf8Match = header.match(/filename\*=UTF-8''([^;\s]+)/i)
  if (utf8Match) {
    try { return decodeURIComponent(utf8Match[1]) } catch {}
  }
  const plainMatch = header.match(/filename="?([^";\r\n]+)"?/i)
  if (plainMatch) {
    try { return decodeURIComponent(plainMatch[1].trim()) } catch { return plainMatch[1].trim() }
  }
  return ''
}

export async function downloadAndDecryptMedia(url, aesKey, {
  fetchImpl = globalThis.fetch,
  maxBytes = 64 * 1024 * 1024,
  timeoutMs = 45000,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable in this runtime')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Media download timed out')), timeoutMs)
  try {
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`Media download failed (HTTP ${response.status})`)
    const contentLength = Number(response.headers?.get?.('content-length') || 0)
    if (contentLength > maxBytes) throw new Error(`Media exceeds limit (${contentLength} > ${maxBytes} bytes)`)
    const arrayBuffer = await response.arrayBuffer()
    if (arrayBuffer.byteLength > maxBytes) throw new Error(`Media exceeds limit (${arrayBuffer.byteLength} > ${maxBytes} bytes)`)
    const raw = Buffer.from(arrayBuffer)
    const buffer = aesKey ? decryptWecomMedia(raw, aesKey) : raw
    const filename = parseContentDispositionFilename(response.headers?.get?.('content-disposition') || '')
    return {
      buffer,
      filename,
      mediaType: detectImageMediaType(buffer),
      videoExt: detectVideoExtension(buffer),
    }
  } finally {
    clearTimeout(timer)
  }
}

function attachSocket(ws, handlers) {
  if (typeof ws.addEventListener === 'function') {
    const onOpen = () => handlers.open()
    const onMessage = async event => {
      try {
        let text = ''
        const data = event?.data
        if (typeof data === 'string') text = data
        else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) text = Buffer.from(data).toString('utf8')
        else if (data && typeof data.text === 'function') text = await data.text()
        else text = String(data ?? '')
        handlers.message(text)
      } catch (err) {
        handlers.error(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const onClose = event => handlers.close(event?.code ?? 1000, String(event?.reason ?? ''))
    const onError = event => handlers.error(event?.error instanceof Error ? event.error : new Error(event?.message || 'WebSocket error'))
    ws.addEventListener('open', onOpen)
    ws.addEventListener('message', onMessage)
    ws.addEventListener('close', onClose)
    ws.addEventListener('error', onError)
    return () => {
      try {
        ws.removeEventListener?.('open', onOpen)
        ws.removeEventListener?.('message', onMessage)
        ws.removeEventListener?.('close', onClose)
        ws.removeEventListener?.('error', onError)
      } catch {}
    }
  }
  const onOpen = () => handlers.open()
  const onMessage = data => handlers.message(Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? ''))
  const onClose = (code, reason) => handlers.close(code ?? 1000, Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? ''))
  const onError = err => handlers.error(err instanceof Error ? err : new Error(String(err)))
  ws.on('open', onOpen)
  ws.on('message', onMessage)
  ws.on('close', onClose)
  ws.on('error', onError)
  return () => {
    try { ws.removeAllListeners?.() } catch {}
  }
}

function closeSocket(ws) {
  if (!ws) return
  try {
    if (typeof ws.terminate === 'function') ws.terminate()
    else ws.close()
  } catch {}
}

export function createWecomWsClient({
  WebSocketImpl = NodeHttp1WebSocket,
  heartbeatIntervalMs = 30000,
  reconnectBaseDelayMs = 1000,
  reconnectMaxDelayMs = 30000,
  maxReconnectAttempts = -1,
  maxAuthFailureAttempts = 3,
  replyAckTimeoutMs = 5000,
  maxReplyQueueSize = 200,
  logger,
  onMessage,
  onEvent,
  onStatusChange,
} = {}) {
  let ws = null
  let detachSocket = null
  let heartbeatTimer = null
  let reconnectTimer = null
  let manualClose = true
  let lastCloseWasAuthFailure = false
  let missedPongCount = 0
  let reconnectAttempts = 0
  let authFailureAttempts = 0
  let pendingAckSeq = 0
  let botId = ''
  let secret = ''
  let wsUrl = DEFAULT_WS_URL
  let state = 'unconfigured'
  let lastError = ''
  let connectedAt = null

  const replyQueues = new Map()
  const pendingAcks = new Map()

  function setStatus(nextState, errorMessage = lastError) {
    const changed = state !== nextState || lastError !== errorMessage
    state = nextState
    lastError = errorMessage
    if (changed) onStatusChange?.(snapshot())
  }

  function snapshot() {
    return {
      state,
      connected: Boolean(ws && ws.readyState === 1),
      authenticated: state === 'authenticated',
      lastError,
      connectedAt,
      reconnectAttempts,
      wsUrl,
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeatTimer = setInterval(() => {
      if (missedPongCount >= 2) {
        logger?.warn?.('[wecom-bot] Heartbeat timed out, reconnecting WebSocket')
        stopHeartbeat()
        const current = ws
        if (current) closeSocket(current)
        return
      }
      missedPongCount++
      try {
        sendRaw({ cmd: WsCmd.HEARTBEAT, headers: { req_id: generateReqId(WsCmd.HEARTBEAT) } })
      } catch (err) {
        logger?.warn?.(`[wecom-bot] Heartbeat send failed: ${err.message}`)
      }
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  function clearPendingReplies(reason) {
    const rejected = new Set()
    for (const [reqId, pending] of pendingAcks) {
      clearTimeout(pending.timer)
      rejected.add(pending.reject)
      pending.reject(new Error(`${reason} (req_id=${reqId})`))
    }
    pendingAcks.clear()
    for (const [reqId, queue] of replyQueues) {
      for (const item of queue) {
        if (!rejected.has(item.reject)) {
          item.reject(new Error(`${reason} (req_id=${reqId})`))
        }
      }
    }
    replyQueues.clear()
  }

  function sendRaw(frame) {
    if (!ws || ws.readyState !== 1) {
      throw new Error('企业微信长连接尚未就绪')
    }
    ws.send(JSON.stringify(frame))
  }

  function processReplyQueue(reqId) {
    if (pendingAcks.has(reqId)) return
    const queue = replyQueues.get(reqId)
    if (!queue || queue.length === 0) {
      replyQueues.delete(reqId)
      return
    }
    const head = queue[0]
    try {
      sendRaw(head.frame)
    } catch (err) {
      queue.shift()
      head.reject(err)
      queueMicrotask(() => processReplyQueue(reqId))
      return
    }
    const seq = ++pendingAckSeq
    const timer = setTimeout(() => {
      const cur = pendingAcks.get(reqId)
      if (!cur || cur.seq !== seq) return
      pendingAcks.delete(reqId)
      queue.shift()
      head.reject(new Error(`WeCom reply ack timed out (${replyAckTimeoutMs}ms)`))
      processReplyQueue(reqId)
    }, replyAckTimeoutMs)
    timer.unref?.()
    pendingAcks.set(reqId, { resolve: head.resolve, reject: head.reject, timer, seq })
  }

  function handleReplyAck(reqId, frame) {
    const pending = pendingAcks.get(reqId)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingAcks.delete(reqId)
    const queue = replyQueues.get(reqId)
    if (queue) queue.shift()
    if (frame.errcode && frame.errcode !== 0) {
      const error = Object.assign(
        new Error(`WeCom reply error (${frame.errcode}): ${frame.errmsg || 'unknown'}`),
        { errcode: frame.errcode, errmsg: frame.errmsg },
      )
      pending.reject(error)
    } else {
      pending.resolve(frame)
    }
    processReplyQueue(reqId)
  }

  function scheduleReconnect() {
    if (manualClose) return
    if (lastCloseWasAuthFailure) {
      if (maxAuthFailureAttempts !== -1 && authFailureAttempts >= maxAuthFailureAttempts) {
        setStatus('auth_failed', lastError || '企业微信机器人认证连续失败，请检查 Bot ID 与 Secret。')
        return
      }
      authFailureAttempts++
      const delay = Math.min(reconnectBaseDelayMs * (2 ** (authFailureAttempts - 1)), reconnectMaxDelayMs)
      setStatus('reconnecting', lastError || `认证失败，将在 ${Math.round(delay / 1000)}s 后重试…`)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!manualClose) openConnection()
      }, delay)
      reconnectTimer.unref?.()
      return
    }
    if (maxReconnectAttempts !== -1 && reconnectAttempts >= maxReconnectAttempts) {
      setStatus('error', lastError || '企业微信长连接重连次数已达上限。')
      return
    }
    reconnectAttempts++
    const delay = Math.min(reconnectBaseDelayMs * (2 ** Math.min(reconnectAttempts - 1, 6)), reconnectMaxDelayMs)
    setStatus('reconnecting', lastError)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!manualClose) openConnection()
    }, delay)
    reconnectTimer.unref?.()
  }

  function handleFrame(frame) {
    if (!frame || typeof frame !== 'object') return
    const cmd = frame.cmd || ''
    const reqId = String(frame.headers?.req_id || '')

    if (cmd === WsCmd.CALLBACK) {
      onMessage?.(frame)
      return
    }
    if (cmd === WsCmd.EVENT_CALLBACK) {
      if (frame.body?.event?.eventtype === 'disconnected_event') {
        manualClose = true
        stopHeartbeat()
        clearPendingReplies('WeCom server disconnected old connection')
        connectedAt = null
        const old = ws
        detachSocket?.()
        detachSocket = null
        ws = null
        closeSocket(old)
        setStatus('kicked', '检测到同一机器人在其他位置建立了新长连接，当前连接已自动下线。')
        onEvent?.(frame)
        return
      }
      onEvent?.(frame)
      return
    }

    if (reqId.startsWith(WsCmd.SUBSCRIBE)) {
      if (frame.errcode !== 0) {
        lastCloseWasAuthFailure = true
        if (frame.errcode === 853000 && maxAuthFailureAttempts !== -1) {
          authFailureAttempts = maxAuthFailureAttempts
        }
        const msg = `认证失败 (${frame.errcode}): ${frame.errmsg || '请检查 Bot ID 与 Secret'}`
        setStatus('error', msg)
        const old = ws
        if (old) closeSocket(old)
        return
      }
      reconnectAttempts = 0
      authFailureAttempts = 0
      missedPongCount = 0
      connectedAt = Date.now()
      startHeartbeat()
      setStatus('authenticated', '')
      return
    }

    if (reqId.startsWith(WsCmd.HEARTBEAT)) {
      if (!frame.errcode || frame.errcode === 0) {
        missedPongCount = 0
      }
      return
    }

    if (pendingAcks.has(reqId)) {
      handleReplyAck(reqId, frame)
    }
  }

  function openConnection() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ws) {
      const old = ws
      detachSocket?.()
      detachSocket = null
      ws = null
      closeSocket(old)
    }
    if (!botId || !secret) {
      manualClose = true
      connectedAt = null
      setStatus('unconfigured', '')
      return
    }
    if (typeof WebSocketImpl !== 'function') {
      manualClose = true
      setStatus('error', '当前运行时不支持原生 WebSocket。')
      return
    }

    setStatus(reconnectAttempts > 0 || authFailureAttempts > 0 ? 'reconnecting' : 'connecting', lastError)
    let current
    try {
      current = new WebSocketImpl(wsUrl)
    } catch (err) {
      setStatus('error', err instanceof Error ? err.message : String(err))
      scheduleReconnect()
      return
    }
    ws = current
    detachSocket = attachSocket(current, {
      open() {
        if (ws !== current) return
        missedPongCount = 0
        lastCloseWasAuthFailure = false
        setStatus('authenticating', '')
        try {
          sendRaw({
            cmd: WsCmd.SUBSCRIBE,
            headers: { req_id: generateReqId(WsCmd.SUBSCRIBE) },
            body: { bot_id: botId, secret },
          })
        } catch (err) {
          setStatus('error', err instanceof Error ? err.message : String(err))
          closeSocket(current)
        }
      },
      message(rawText) {
        if (ws !== current) return
        const sanitized = String(rawText ?? '').replace(/[\x00-\x08\x0B-\x0D\x0E-\x1F]/g, '')
        if (!sanitized.trim()) return
        let parsed
        try {
          parsed = JSON.parse(sanitized)
        } catch {
          return
        }
        handleFrame(parsed)
      },
      close(code, reason) {
        if (ws !== current) return
        detachSocket?.()
        detachSocket = null
        ws = null
        connectedAt = null
        stopHeartbeat()
        clearPendingReplies(`WebSocket closed (${reason || code})`)
        if (manualClose) {
          if (state !== 'kicked' && state !== 'unconfigured') setStatus('stopped', '')
          return
        }
        if (!lastError) {
          lastError = reason ? `连接断开 (${code}: ${reason})` : `连接意外断开 (code ${code})`
        }
        scheduleReconnect()
      },
      error(err) {
        if (ws !== current) return
        const detail = (err instanceof Error ? (err.message || err.name) : String(err)) || 'WebSocket 连接异常'
        if (!lastError) {
          lastError = detail
          onStatusChange?.(snapshot())
        }
      },
    })
  }

  function configure({ botId: nextBotId, secret: nextSecret, wsUrl: nextWsUrl } = {}) {
    botId = typeof nextBotId === 'string' ? nextBotId.trim() : ''
    secret = typeof nextSecret === 'string' ? nextSecret.trim() : ''
    wsUrl = typeof nextWsUrl === 'string' && nextWsUrl.trim() ? nextWsUrl.trim() : DEFAULT_WS_URL
  }

  function connect(credentials) {
    if (credentials) configure(credentials)
    reconnectAttempts = 0
    authFailureAttempts = 0
    lastCloseWasAuthFailure = false
    lastError = ''
    if (!botId || !secret) {
      disconnect('unconfigured')
      return
    }
    manualClose = false
    openConnection()
  }

  function disconnect(targetState = 'stopped') {
    manualClose = true
    stopHeartbeat()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    clearPendingReplies('WebSocket manually closed')
    connectedAt = null
    const old = ws
    detachSocket?.()
    detachSocket = null
    ws = null
    closeSocket(old)
    setStatus(targetState, '')
  }

  function sendReply(reqId, body, cmd = WsCmd.RESPONSE) {
    if (!reqId) return Promise.reject(new Error('Missing WeCom callback req_id'))
    return new Promise((resolve, reject) => {
      let queue = replyQueues.get(reqId)
      if (!queue) {
        queue = []
        replyQueues.set(reqId, queue)
      }
      if (queue.length >= maxReplyQueueSize) {
        reject(new Error(`WeCom reply queue overflow for ${reqId}`))
        return
      }
      queue.push({ frame: { cmd, headers: { req_id: reqId }, body }, resolve, reject })
      processReplyQueue(reqId)
    })
  }

  function hasPendingAck(reqId) {
    return pendingAcks.has(reqId)
  }

  function replyStream(frame, streamId, content, finish = false) {
    const reqId = frame?.headers?.req_id || ''
    return sendReply(reqId, {
      msgtype: 'stream',
      stream: { id: streamId, finish: Boolean(finish), content: String(content ?? '') },
    }, WsCmd.RESPONSE)
  }

  function replyStreamNonBlocking(frame, streamId, content, finish = false) {
    const reqId = frame?.headers?.req_id || ''
    if (!finish && hasPendingAck(reqId)) return Promise.resolve('skipped')
    return replyStream(frame, streamId, content, finish)
  }

  function replyWelcome(frame, text) {
    const reqId = frame?.headers?.req_id || ''
    return sendReply(reqId, {
      msgtype: 'text',
      text: { content: String(text ?? '') },
    }, WsCmd.RESPONSE_WELCOME)
  }

  function sendMarkdown(chatid, content) {
    if (!chatid) return Promise.reject(new Error('Missing WeCom target chatid'))
    return sendReply(generateReqId(WsCmd.SEND_MSG), {
      chatid,
      msgtype: 'markdown',
      markdown: { content: String(content ?? '') },
    }, WsCmd.SEND_MSG)
  }

  return {
    configure,
    connect,
    disconnect,
    snapshot,
    sendReply,
    hasPendingAck,
    replyStream,
    replyStreamNonBlocking,
    replyWelcome,
    sendMarkdown,
  }
}
