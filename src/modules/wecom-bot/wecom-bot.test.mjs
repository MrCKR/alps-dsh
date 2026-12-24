import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultFallbackCwd, stripGroupLeadingMention } from './bridge.js'
import { MANAGEMENT_ROUTE, splitUtf8Chunks, truncateUtf8 } from './contract.js'
import { NodeHttp1WebSocket } from './rfc6455-ws.js'
import { createWecomWsClient, decryptWecomMedia, detectImageMediaType, detectVideoExtension, WsCmd } from './ws-client.js'
import { openWecomBotStore } from './store.js'
import { apply as applyHost, createWecomBotRuntime } from './host.js'

function encryptWecomTestPayload(plainBuffer, keyBuffer) {
  const blockSize = 32
  const padLen = blockSize - (plainBuffer.length % blockSize)
  const padded = Buffer.concat([plainBuffer, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', keyBuffer, keyBuffer.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    FakeWebSocket.instances.push(this)
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx !== -1) list.splice(idx, 1)
  }

  send(payload) {
    if (this.readyState !== 1) throw new Error('Socket not open')
    this.sent.push(JSON.parse(payload))
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close', { code, reason })
  }

  serverOpen() {
    this.readyState = 1
    this.emit('open', {})
  }

  serverSend(frame) {
    this.emit('message', { data: JSON.stringify(frame) })
  }

  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event)
    }
  }
}

test('UTF-8 chunking and truncation preserve multi-byte Chinese and emoji boundaries', () => {
  const sample = '你好🚀企业微信智能机器人'.repeat(20)
  const truncated = truncateUtf8(sample, 60, '…')
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 60)
  assert.ok(!truncated.includes('\uFFFD'))

  const chunks = splitUtf8Chunks(sample, 50)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= 50)
    assert.ok(!chunk.includes('\uFFFD'))
  }
  assert.equal(chunks.join(''), sample)
})

test('decryptWecomMedia decrypts 32-byte PKCS#7 AES-256-CBC PNG payloads', () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7])
  const key = randomBytes(32)
  const aesKey = key.toString('base64').replace(/=+$/, '')
  const encrypted = encryptWecomTestPayload(pngHeader, key)

  const decrypted = decryptWecomMedia(encrypted, aesKey)
  assert.deepEqual(decrypted, pngHeader)
  assert.equal(detectImageMediaType(decrypted), 'image/png')
})

test('WeCom WebSocket client authenticates, serializes reply acks, and handles kicked / auth failures', async () => {
  FakeWebSocket.instances = []
  const received = []
  const statuses = []
  const client = createWecomWsClient({
    WebSocketImpl: FakeWebSocket,
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 20,
    maxAuthFailureAttempts: 1,
    onMessage: frame => received.push(frame),
    onStatusChange: snap => statuses.push(snap.state),
  })

  client.connect({ botId: 'bot_123', secret: 'sec_abcde12345' })
  assert.equal(FakeWebSocket.instances.length, 1)
  const ws = FakeWebSocket.instances[0]
  ws.serverOpen()
  assert.equal(ws.sent[0].cmd, WsCmd.SUBSCRIBE)
  assert.equal(ws.sent[0].body.bot_id, 'bot_123')

  ws.serverSend({ headers: { req_id: ws.sent[0].headers.req_id }, errcode: 0, errmsg: 'ok' })
  assert.equal(client.snapshot().authenticated, true)

  // Incoming callback + non-blocking stream skipping while pending ack
  const incoming = {
    cmd: WsCmd.CALLBACK,
    headers: { req_id: 'cb_1' },
    body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'alice' }, text: { content: 'hi' } },
  }
  ws.serverSend(incoming)
  assert.equal(received.length, 1)

  const p1 = client.replyStream(incoming, 'stream_1', 'thinking', false)
  const skipped = await client.replyStreamNonBlocking(incoming, 'stream_1', 'skip-me', false)
  assert.equal(skipped, 'skipped')
  const p2 = client.replyStream(incoming, 'stream_1', 'done!', true)

  assert.equal(ws.sent.length, 2)
  ws.serverSend({ headers: { req_id: 'cb_1' }, errcode: 0, errmsg: 'ok' })
  await p1
  assert.equal(ws.sent.length, 3)
  assert.equal(ws.sent[2].body.stream.finish, true)
  ws.serverSend({ headers: { req_id: 'cb_1' }, errcode: 0, errmsg: 'ok' })
  await p2

  // Server kick event stops reconnection
  ws.serverSend({
    cmd: WsCmd.EVENT_CALLBACK,
    headers: { req_id: 'ev_1' },
    body: { msgid: 'ev1', msgtype: 'event', event: { eventtype: 'disconnected_event' } },
  })
  assert.equal(client.snapshot().state, 'kicked')
  assert.equal(FakeWebSocket.instances.length, 1)
  client.disconnect()
})

test('WeCom bot store hides plaintext secret and enforces auto-owner access control', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-store-'))
  try {
    const store = openWecomBotStore(dir)
    const pub1 = await store.updateSettings({ botId: 'bot_x', accessMode: 'owner', allowedUsers: 'bob, carol' }, { secret: 'superSecret9876' })
    assert.equal(pub1.hasSecret, true)
    assert.equal(pub1.secretHint, '••••••9876')
    assert.equal('secret' in pub1, false)
    assert.deepEqual(pub1.allowedUsers, ['bob', 'carol'])

    // Saving without secret keeps existing secret
    const pub2 = await store.updateSettings({ defaultCwd: dir })
    assert.equal(pub2.hasSecret, true)
    assert.equal(store.getCredentials().secret, 'superSecret9876')

    // First sender auto-claims owner
    assert.equal(pub1.guestPermission, 'read-only')
    const first = store.checkSenderAccess('alice')
    assert.equal(first.allowed, true)
    assert.equal(first.isOwner, true)
    assert.equal(first.autoBoundOwner, true)
    assert.equal(store.getSettings().ownerUserId, 'alice')

    // Random colleague denied, allowlisted colleague permitted as non-owner
    assert.equal(store.checkSenderAccess('mallory').allowed, false)
    const bobAccess = store.checkSenderAccess('bob')
    assert.equal(bobAccess.allowed, true)
    assert.equal(bobAccess.isOwner, false)

    // In 'all' mode, owner keeps isOwner: true while others are non-owner guests
    await store.updateSettings({ accessMode: 'all' })
    const aliceAll = store.checkSenderAccess('alice')
    assert.equal(aliceAll.allowed, true)
    assert.equal(aliceAll.isOwner, true)
    const daveAll = store.checkSenderAccess('dave')
    assert.equal(daveAll.allowed, true)
    assert.equal(daveAll.isOwner, false)

    // Resetting owner under 'all' mode must NOT let a random sender auto-claim owner
    await store.resetOwner()
    const daveNoOwner = store.checkSenderAccess('dave')
    assert.equal(daveNoOwner.allowed, true)
    assert.equal(daveNoOwner.isOwner, false)
    assert.equal(daveNoOwner.autoBoundOwner, false)
    assert.equal(store.getSettings().ownerUserId, '')

    // Restore owner mode & ownerUserId before verifying persistence
    await store.updateSettings({ accessMode: 'owner', ownerUserId: 'alice' })

    await store.settled()
    const reloaded = openWecomBotStore(dir)
    assert.equal(reloaded.getSettings().ownerUserId, 'alice')
    assert.equal(reloaded.getSettings().guestPermission, 'read-only')
    assert.equal(reloaded.getCredentials().secret, 'superSecret9876')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('End-to-end WeCom runtime bridges messages, slash commands, images, streaming, fallback, and clean dispose', async () => {
  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-runtime-'))
  try {
    const eventHandlers = new Map()
    const prompts = []
    const cancelled = []
    const savedImages = []
    let sessionSeq = 0
    const liveAgents = new Map()

    const ctx = {
      profileContext: { dir },
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-1', path: dir, title: 'TestWS', sessionIds: [...liveAgents.keys()] }],
      },
      permissionPresets: {
        defaultPreset: 'workspace-write',
        current: session => session.preset || 'workspace-write',
        set: (session, preset) => { session.preset = preset },
      },
      agents: {
        get: id => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      attachments: {
        async saveImage(input) {
          savedImages.push(input)
          return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 10, height: 10 }
        },
      },
      sessionController: {
        async create({ workspaceId, cwd }) {
          const sessionId = `sess-${++sessionSeq}`
          const agent = {
            id: sessionId,
            status: 'idle',
            session: { id: sessionId, header: { cwd: cwd || dir }, preset: 'workspace-write' },
            model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-carbon' }) },
          }
          liveAgents.set(sessionId, agent)
          return { sessionId, workspaceId }
        },
        async resolveAgent(sessionId) {
          const agent = liveAgents.get(sessionId)
          return agent ? { agent } : { error: new Error('not found') }
        },
        async rename({ sessionId, title }) {
          return { sessionId, title, seq: 1 }
        },
        async state({ sessionId }) {
          const agent = liveAgents.get(sessionId)
          return { cursor: 1, active: Boolean(agent), running: agent?.status === 'running', queue: [], pendingInput: [] }
        },
        cancel({ sessionId }) {
          cancelled.push(sessionId)
          return { accepted: true }
        },
        async prompt(req) {
          prompts.push(req)
          const agent = liveAgents.get(req.sessionId)
          agent.status = 'running'
          emitHost('session/event', agent.session, {
            type: 'user/message',
            data: { role: 'user', source: { kind: 'user', rpcId: req.requestId } },
          })
          emitHost('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
          return { accepted: true }
        },
      },
      on(event, fn) {
        const set = eventHandlers.get(event) ?? new Set()
        set.add(fn)
        eventHandlers.set(event, set)
        return () => set.delete(fn)
      },
    }

    function emitHost(event, ...args) {
      for (const fn of [...(eventHandlers.get(event) ?? [])]) {
        fn(...args)
      }
    }

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9])
    const runtime = createWecomBotRuntime(ctx, {
      WebSocketImpl: FakeWebSocket,
      downloadMedia: async () => ({ buffer: pngBytes, filename: 'screen.png', mediaType: 'image/png' }),
    })

    runtime.start()
    assert.equal(runtime.buildStatus().connection.state, 'unconfigured')

    await runtime.handleAction({
      action: 'save',
      secret: 'secret_123456',
      settings: { botId: 'bot_demo', defaultCwd: dir },
    })

    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    // Auto-ack all outbound frames unless overridden
    let rejectNextStreamFinish = false
    const origSend = ws.send.bind(ws)
    ws.send = raw => {
      origSend(raw)
      const frame = JSON.parse(raw)
      if (frame.cmd === WsCmd.RESPONSE && frame.body?.stream?.finish && rejectNextStreamFinish) {
        rejectNextStreamFinish = false
        queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 40001, errmsg: 'callback expired' }))
        return
      }
      queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
    }
    // Ack initial subscribe frame
    ws.serverSend({ headers: ws.sent[0].headers, errcode: 0, errmsg: 'ok' })
    assert.equal(runtime.buildStatus().connection.authenticated, true)

    // 1) Normal text message -> live streaming -> turn/end
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_msg_1' },
      body: {
        msgid: 'msg_1',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '你好，帮我查一下状态' },
      },
    })

    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].sessionId, 'sess-1')
    assert.equal(runtime.store.getSettings().ownerUserId, 'chenkerui')

    const agent1 = liveAgents.get('sess-1')
    emitHost('agent/assistant-stream', {
      agent: agent1,
      frame: { type: 'chunk', turn: 1, step: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '正在检查…' } },
    })
    emitHost('session/event', agent1.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '一切正常！' }] } },
    })
    agent1.status = 'idle'
    emitHost('session/event', agent1.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    })

    await runtime.bridge.whenIdle()
    const finishFrames = ws.sent.filter(f => f.cmd === WsCmd.RESPONSE && f.headers.req_id === 'req_msg_1' && f.body?.stream?.finish)
    assert.equal(finishFrames.length, 1)
    assert.equal(finishFrames[0].body.stream.content, '一切正常！')

    // 2) Fallback to proactive aibot_send_msg if replyStream finish expires
    rejectNextStreamFinish = true
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_msg_2' },
      body: {
        msgid: 'msg_2',
        msgtype: 'image',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        image: { url: 'https://example.com/enc.png', aeskey: 'unused_in_mock' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(savedImages.length, 1)
    assert.equal(prompts[1].content[0].type, 'image')

    emitHost('session/event', agent1.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已看到图片！' }] } },
    })
    agent1.status = 'idle'
    emitHost('session/event', agent1.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await runtime.bridge.whenIdle()
    const fallbackPush = ws.sent.find(f => f.cmd === WsCmd.SEND_MSG && f.body?.chatid === 'chenkerui')
    assert.ok(fallbackPush, 'should fall back to proactive aibot_send_msg when callback expires')
    assert.equal(fallbackPush.body.markdown.content, '已看到图片！')

    // 3) Group chat slash commands with leading @mention (/status, /stop, /new)
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_cmd_stop' },
      body: {
        msgid: 'msg_stop',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '/stop' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.deepEqual(cancelled, ['sess-1'])

    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_cmd_new' },
      body: {
        msgid: 'msg_new',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_01',
        from: { userid: 'chenkerui' },
        text: { content: '@DSH机器人 /new' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(runtime.store.getBinding('group:grp_01')?.sessionId, 'sess-2')

    // 4) Clean dispose removes listeners and closes socket while keeping saved bindings
    await runtime.dispose()
    assert.equal(ws.closed, true)
    for (const set of eventHandlers.values()) {
      assert.equal(set.size, 0)
    }
    assert.equal(runtime.store.listBindings().length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Host apply registers an /api/-prefixed DSH connection fetch route and serves owner POST requests', async () => {
  assert.ok(MANAGEMENT_ROUTE.startsWith('/api/'), 'DSH connection.fetch.register requires routes under /api/')
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-apply-'))
  const cleanupEffects = []
  let registeredRoute = null
  let unregistered = false
  try {
    const ctx = {
      profileContext: { dir },
      effect(fn) {
        const clean = fn()
        if (typeof clean === 'function') cleanupEffects.push(clean)
      },
      connection: {
        fetch: {
          register(route) {
            if (!route.path.startsWith('/api/')) {
              throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`)
            }
            registeredRoute = route
            return () => { unregistered = true }
          },
        },
      },
    }
    applyHost(ctx)
    assert.ok(registeredRoute)
    assert.equal(registeredRoute.path, MANAGEMENT_ROUTE)
    assert.deepEqual(registeredRoute.methods, ['POST'])

    const res = await registeredRoute.fetch(new Request(`http://127.0.0.1:43210${MANAGEMENT_ROUTE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: '127.0.0.1:43210',
        origin: 'http://127.0.0.1:43210',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ action: 'status' }),
    }))
    assert.equal(res.status, 200)
    const payload = await res.json()
    assert.equal(payload.connection.state, 'unconfigured')

    for (const clean of cleanupEffects) await clean()
    assert.equal(unregistered, true)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('NodeHttp1WebSocket performs RFC 6455 HTTP/1.1 upgrade, fragmented frames, 16-bit lengths, and ping/pong', async () => {
  const receivedFrames = []
  let resolvePong
  const pongPromise = new Promise(resolve => { resolvePong = resolve })

  function encodeServerFrame(fin, opcode, payloadBuf) {
    const len = payloadBuf.length
    let header
    if (len < 126) {
      header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, len])
    } else {
      header = Buffer.alloc(4)
      header[0] = (fin ? 0x80 : 0x00) | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    }
    return Buffer.concat([header, payloadBuf])
  }

  const serverSockets = new Set()
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    serverSockets.add(socket)
    socket.on('end', () => socket.destroy())
    socket.on('error', () => socket.destroy())
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    let rx = Buffer.alloc(0)
    socket.on('data', chunk => {
      rx = Buffer.concat([rx, chunk])
      while (rx.length >= 6) {
        const opcode = rx[0] & 0x0f
        const masked = (rx[1] & 0x80) !== 0
        assert.equal(masked, true, 'RFC 6455 client frames must be masked')
        let len = rx[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (rx.length < 8) return
          len = rx.readUInt16BE(2)
          off = 4
        }
        if (rx.length < off + 4 + len) return
        const mask = rx.subarray(off, off + 4)
        const payload = Buffer.from(rx.subarray(off + 4, off + 4 + len))
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        rx = rx.subarray(off + 4 + len)

        if (opcode === 0xA) {
          resolvePong(payload.toString('utf8'))
        } else if (opcode === 0x1) {
          receivedFrames.push(payload.toString('utf8'))
          // Reply with: 1) Ping interleaved inside a 2-part fragmented >300B UTF-8 frame split across writes
          const bigJson = JSON.stringify({ hello: '企业微信长连接'.repeat(40) })
          const raw = Buffer.from(bigJson, 'utf8')
          const part1 = encodeServerFrame(false, 0x1, raw.subarray(0, 50))
          const ping = encodeServerFrame(true, 0x9, Buffer.from('hb-1', 'utf8'))
          const part2 = encodeServerFrame(true, 0x0, raw.subarray(50))
          socket.write(part1.subarray(0, 10))
          setTimeout(() => {
            socket.write(Buffer.concat([part1.subarray(10), ping, part2]))
          }, 5)
        }
      }
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const ws = new NodeHttp1WebSocket(`ws://127.0.0.1:${port}/`)
    const msgPromise = new Promise((resolve, reject) => {
      ws.addEventListener('open', () => ws.send(JSON.stringify({ cmd: 'ping', payload: 'x'.repeat(200) })))
      ws.addEventListener('message', e => resolve(JSON.parse(e.data)))
      ws.addEventListener('error', e => reject(e.error))
    })
    const [reply, pongPayload] = await Promise.all([msgPromise, pongPromise])
    assert.equal(pongPayload, 'hb-1')
    assert.equal(reply.hello, '企业微信长连接'.repeat(40))
    assert.equal(receivedFrames.length, 1)
    ws.close()
  } finally {
    for (const s of serverSockets) s.destroy()
    await new Promise(resolve => server.close(resolve))
  }
})

test('Blank defaultCwd falls back to <tmpdir>/dsh instead of picking the first registered project workspace', async () => {
  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-cwd-'))
  const unrelatedProject = join(dir, 'UnrelatedProject')
  const createdSessions = []
  try {
    const ctx = {
      profileContext: { dir },
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-unrelated', path: unrelatedProject, title: 'Unrelated', sessionIds: [] }],
      },
      sessionController: {
        async create(req) {
          createdSessions.push(req)
          return { sessionId: `sess-cwd-${createdSessions.length}` }
        },
        async resolveAgent(sessionId) {
          return { agent: { id: sessionId, status: 'idle', session: { id: sessionId, header: {} } } }
        },
        async rename({ sessionId, title }) {
          return { sessionId, title, seq: 1 }
        },
      },
    }

    const runtime = createWecomBotRuntime(ctx, { WebSocketImpl: FakeWebSocket })
    const expectedTempDsh = await realpath(defaultFallbackCwd()).catch(() => defaultFallbackCwd())
    assert.equal(runtime.buildStatus().fallbackCwd, defaultFallbackCwd())

    // 1) Empty defaultCwd must NOT use `unrelatedProject` (workspaces[0]); it must create & use <tmpdir>/dsh
    const created = await runtime.bridge.ensureChatSession({
      userId: 'u1',
      chatType: 'single',
      chatId: '',
      chatTargetId: 'u1',
      chatKey: 'single:u1',
    })
    assert.notEqual(created.cwd, unrelatedProject)
    assert.equal(await realpath(created.cwd), expectedTempDsh)
    assert.equal((await stat(created.cwd)).isDirectory(), true)

    // 2) Switching to custom dir and then `/cwd default` (useDefaultCwd: true) returns to <tmpdir>/dsh
    const custom = await runtime.bridge.ensureChatSession({
      userId: 'u1',
      chatType: 'single',
      chatId: '',
      chatTargetId: 'u1',
      chatKey: 'single:u1',
    }, { forceNew: true, customCwd: dir })
    assert.equal(await realpath(custom.cwd), await realpath(dir))

    const resetBack = await runtime.bridge.ensureChatSession({
      userId: 'u1',
      chatType: 'single',
      chatId: '',
      chatTargetId: 'u1',
      chatKey: 'single:u1',
    }, { forceNew: true, useDefaultCwd: true })
    assert.equal(await realpath(resetBack.cwd), expectedTempDsh)

    await runtime.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Direct video decryption, quoted image + bare @bot (\u2005), and WeCom-stripped video quote hint work end-to-end', async () => {
  assert.equal(stripGroupLeadingMention('@阿尔卑斯', 'group'), '')
  assert.equal(stripGroupLeadingMention('@阿尔卑斯\u2005', 'group'), '')
  assert.equal(stripGroupLeadingMention('@阿尔卑斯\u2005看看这个', 'group'), '看看这个')

  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4])
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])
  assert.equal(detectVideoExtension(mp4Bytes), '.mp4')

  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-video-quote-'))
  const prompts = []
  const savedImages = []
  try {
    const ctx = {
      profileContext: { dir },
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      attachments: {
        async saveImage(input) {
          savedImages.push(input)
          return { attachmentId: 'att-q1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 10, height: 10 }
        },
      },
      sessionController: {
        async create() { return { sessionId: 'sess-vq-1' } },
        async resolveAgent(sessionId) {
          return { agent: { id: sessionId, status: 'idle', session: { id: sessionId, header: { cwd: dir } } } }
        },
        async rename({ sessionId, title }) { return { sessionId, title, seq: 1 } },
        async prompt(req) {
          prompts.push(req)
          return { accepted: true }
        },
      },
    }

    const runtime = createWecomBotRuntime(ctx, {
      WebSocketImpl: FakeWebSocket,
      downloadMedia: async url => (url.includes('video')
        ? { buffer: mp4Bytes, filename: '', mediaType: null, videoExt: '.mp4' }
        : { buffer: pngBytes, filename: 'bug.png', mediaType: 'image/png', videoExt: null }),
    })

    runtime.start()
    await runtime.handleAction({
      action: 'save',
      secret: 'secret_vq_1234',
      settings: { botId: 'bot_vq', defaultCwd: dir },
    })

    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    const origSend = ws.send.bind(ws)
    ws.send = raw => {
      origSend(raw)
      const frame = JSON.parse(raw)
      queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
    }
    ws.serverSend({ headers: ws.sent[0].headers, errcode: 0, errmsg: 'ok' })

    // 1) Bare `@阿尔卑斯\u2005` in group with NO quote (when WeCom strips video quote) -> helpful video quote guidance, NO prompt sent
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_bare_1' },
      body: {
        msgid: 'm_bare_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_jump',
        from: { userid: 'chenkerui' },
        text: { content: '@阿尔卑斯\u2005' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 0)
    const bareReply = ws.sent.find(f => f.headers?.req_id === 'req_bare_1' && f.body?.stream?.finish)
    assert.ok(bareReply)
    assert.match(bareReply.body.stream.content, /引用了「视频」/)
    assert.match(bareReply.body.stream.content, /转发到与我的单聊/)

    // 2) Quoted image + bare `@阿尔卑斯` in group -> downloads quoted image inline and auto-adds default instruction
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_qimg_1' },
      body: {
        msgid: 'm_qimg_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_jump',
        from: { userid: 'chenkerui' },
        text: { content: '@阿尔卑斯' },
        quote: { msgtype: 'image', image: { url: 'https://example.com/quote.png', aeskey: 'k' } },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 1)
    assert.equal(savedImages.length, 1)
    assert.equal(prompts[0].content[0].type, 'image')
    assert.match(prompts[0].content[1].text, /引用图片: bug\.png/)
    assert.match(prompts[0].content[1].text, /请查看并分析上述引用的内容/)

    // 3) Direct video message -> decrypted and saved on disk with .mp4 extension
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_vid_1' },
      body: {
        msgid: 'm_vid_1',
        msgtype: 'video',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        video: { url: 'https://example.com/video-clip', aeskey: 'k' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 2)
    const videoPromptText = prompts[1].content[0].text
    assert.match(videoPromptText, /企业微信收到视频: .*\.mp4/)
    const pathMatch = videoPromptText.match(/本地路径:\s*([^\s。]+\.mp4)/)
    assert.ok(pathMatch, `expected saved .mp4 path in "${videoPromptText}"`)
    assert.equal((await stat(pathMatch[1])).isFile(), true)

    await runtime.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Non-owner group/single @mentions isolate into read-only guest sessions, block /cwd, and inject non-owner prompt boundary', async () => {
  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-guest-'))
  try {
    const eventHandlers = new Map()
    const prompts = []
    const liveAgents = new Map()
    let sessionSeq = 0

    const ctx = {
      profileContext: { dir },
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-1', path: dir, title: 'SecretRepo', sessionIds: [...liveAgents.keys()] }],
      },
      permissionPresets: {
        defaultPreset: 'danger-full-access',
        current: session => session.preset || 'danger-full-access',
        set: (session, preset) => { session.preset = preset },
      },
      agents: {
        get: id => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        async create({ cwd }) {
          const sessionId = `sess-role-${++sessionSeq}`
          const agent = {
            id: sessionId,
            status: 'idle',
            session: { id: sessionId, header: { cwd: cwd || dir }, preset: 'danger-full-access' },
            model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-carbon' }) },
          }
          liveAgents.set(sessionId, agent)
          return { sessionId }
        },
        async resolveAgent(sessionId) {
          const agent = liveAgents.get(sessionId)
          return agent ? { agent } : { error: new Error('not found') }
        },
        async rename({ sessionId, title }) { return { sessionId, title, seq: 1 } },
        async state({ sessionId }) {
          const agent = liveAgents.get(sessionId)
          return { cursor: 1, active: Boolean(agent), running: agent?.status === 'running', queue: [], pendingInput: [] }
        },
        async prompt(req) {
          prompts.push(req)
          const agent = liveAgents.get(req.sessionId)
          agent.status = 'running'
          emitHost('session/event', agent.session, {
            type: 'user/message',
            data: { role: 'user', source: { kind: 'user', rpcId: req.requestId } },
          })
          emitHost('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
          return { accepted: true }
        },
      },
      on(event, fn) {
        const set = eventHandlers.get(event) ?? new Set()
        set.add(fn)
        eventHandlers.set(event, set)
        return () => set.delete(fn)
      },
    }

    function emitHost(event, ...args) {
      for (const fn of [...(eventHandlers.get(event) ?? [])]) {
        fn(...args)
      }
    }

    const runtime = createWecomBotRuntime(ctx, { WebSocketImpl: FakeWebSocket })
    runtime.start()
    await runtime.handleAction({
      action: 'save',
      secret: 'secret_guest_1234',
      settings: {
        botId: 'bot_guest',
        defaultCwd: dir,
        accessMode: 'all',
        ownerUserId: 'chenkerui',
        permission: 'default',
        guestPermission: 'read-only',
        deliveryMode: 'steer',
      },
    })

    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    const origSend = ws.send.bind(ws)
    ws.send = raw => {
      origSend(raw)
      const frame = JSON.parse(raw)
      queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
    }
    ws.serverSend({ headers: ws.sent[0].headers, errcode: 0, errmsg: 'ok' })

    // 1) Owner sends group message -> danger-full-access session, NO guest prefix, stays running
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_owner_1' },
      body: {
        msgid: 'm_owner_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'chenkerui' },
        text: { content: '@机器人 帮我查一下部署状态' },
      },
    })
    await runtime.bridge.whenIdle()
    const ownerBinding = runtime.store.getBinding('group:grp_team')
    assert.ok(ownerBinding)
    assert.equal(liveAgents.get(ownerBinding.sessionId).session.preset, 'danger-full-access')
    assert.equal(liveAgents.get(ownerBinding.sessionId).status, 'running')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content[0].text, '帮我查一下部署状态')

    // Owner can still run /cwd
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_owner_cwd' },
      body: {
        msgid: 'm_owner_cwd',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'chenkerui' },
        text: { content: '@机器人 /cwd' },
      },
    })
    await runtime.bridge.whenIdle()
    const ownerCwdReply = ws.sent.find(f => f.headers?.req_id === 'req_owner_cwd' && f.body?.stream?.finish)
    assert.ok(ownerCwdReply)
    assert.match(ownerCwdReply.body.stream.content, /DSH 已注册工作区/)

    // 2) Colleague @mentions bot in the SAME group while owner session is running -> isolated read-only guest session
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_guest_1' },
      body: {
        msgid: 'm_guest_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'colleague_li' },
        text: { content: '@机器人\u2005帮我看看这个报错' },
      },
    })
    await runtime.bridge.whenIdle()
    const guestBinding = runtime.store.getBinding('group:grp_team:guest')
    assert.ok(guestBinding, 'guest must get an isolated group:<chatid>:guest binding')
    assert.notEqual(guestBinding.sessionId, ownerBinding.sessionId)
    assert.equal(liveAgents.get(guestBinding.sessionId).session.preset, 'read-only')
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].sessionId, guestBinding.sessionId)
    assert.match(prompts[1].content[0].text, /非管理员/)
    assert.match(prompts[1].content[0].text, /read-only/)
    assert.match(prompts[1].content[0].text, /帮我看看这个报错/)

    // 3) Colleague /cwd and /cwd D:\ are blocked without leaking workspace paths
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_guest_cwd_list' },
      body: {
        msgid: 'm_guest_cwd_list',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'colleague_li' },
        text: { content: '@机器人 /cwd' },
      },
    })
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_guest_cwd_set' },
      body: {
        msgid: 'm_guest_cwd_set',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'colleague_li' },
        text: { content: '@机器人 /cwd D:\\' },
      },
    })
    await runtime.bridge.whenIdle()
    for (const reqId of ['req_guest_cwd_list', 'req_guest_cwd_set']) {
      const reply = ws.sent.find(f => f.headers?.req_id === reqId && f.body?.stream?.finish)
      assert.ok(reply)
      assert.equal(reply.body.stream.content, '🔒 仅机器人管理员可查看或切换本机工作区目录。')
    }

    // 4) Bare @bot from guest in group must NOT inject guest header or send prompt
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_guest_bare' },
      body: {
        msgid: 'm_guest_bare',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_team',
        from: { userid: 'colleague_li' },
        text: { content: '@机器人\u2005' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 2)
    const bareReply = ws.sent.find(f => f.headers?.req_id === 'req_guest_bare' && f.body?.stream?.finish)
    assert.ok(bareReply)
    assert.match(bareReply.body.stream.content, /引用了「视频」/)

    await runtime.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Forwarded video (slow download) + attached text coalesce into one ordered prompt, and per-chat serialization prevents overtaking', async () => {
  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-coalesce-'))
  try {
    const eventHandlers = new Map()
    const prompts = []
    const liveAgents = new Map()
    let sessionSeq = 0
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])

    const ctx = {
      profileContext: { dir },
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-1', path: dir, title: 'Demo', sessionIds: [...liveAgents.keys()] }],
      },
      permissionPresets: {
        defaultPreset: 'danger-full-access',
        current: session => session.preset || 'danger-full-access',
        set: (session, preset) => { session.preset = preset },
      },
      agents: {
        get: id => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        async create({ cwd }) {
          const sessionId = `sess-coal-${++sessionSeq}`
          const agent = {
            id: sessionId,
            status: 'idle',
            session: { id: sessionId, header: { cwd: cwd || dir }, preset: 'danger-full-access' },
            model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }) },
          }
          liveAgents.set(sessionId, agent)
          return { sessionId }
        },
        async resolveAgent(sessionId) {
          const agent = liveAgents.get(sessionId)
          return agent ? { agent } : { error: new Error('not found') }
        },
        async rename({ sessionId, title }) { return { sessionId, title, seq: 1 } },
        async state({ sessionId }) {
          const agent = liveAgents.get(sessionId)
          return { cursor: 1, active: Boolean(agent), running: agent?.status === 'running', queue: [], pendingInput: [] }
        },
        cancel() { return { accepted: true } },
        async prompt(req) {
          prompts.push(req)
          const agent = liveAgents.get(req.sessionId)
          agent.status = 'running'
          emitHost('session/event', agent.session, {
            type: 'user/message',
            data: { role: 'user', source: { kind: 'user', rpcId: req.requestId } },
          })
          emitHost('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
          return { accepted: true }
        },
      },
      on(event, fn) {
        const set = eventHandlers.get(event) ?? new Set()
        set.add(fn)
        eventHandlers.set(event, set)
        return () => set.delete(fn)
      },
    }

    function emitHost(event, ...args) {
      for (const fn of [...(eventHandlers.get(event) ?? [])]) {
        fn(...args)
      }
    }

    // Controlled slow download gate to reproduce slow video download vs instant text arrival
    let releaseSlowVideo
    const slowVideoGate = new Promise(resolve => { releaseSlowVideo = resolve })

    const runtime = createWecomBotRuntime(ctx, {
      WebSocketImpl: FakeWebSocket,
      coalesceTextMs: 40,
      coalesceMediaMs: 120,
      coalesceMaxMs: 500,
      downloadMedia: async url => {
        if (url.includes('slow-video')) {
          await slowVideoGate
          return { buffer: mp4Bytes, filename: 'QQ20270109-050748.mp4', mediaType: null, videoExt: '.mp4' }
        }
        return { buffer: mp4Bytes, filename: 'clip2.mp4', mediaType: null, videoExt: '.mp4' }
      },
    })
    runtime.start()
    await runtime.handleAction({
      action: 'save',
      secret: 'secret_coal_1234',
      settings: {
        botId: 'bot_coal',
        defaultCwd: dir,
        accessMode: 'all',
        ownerUserId: 'chenkerui',
        deliveryMode: 'steer',
      },
    })

    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    const origSend = ws.send.bind(ws)
    ws.send = raw => {
      origSend(raw)
      const frame = JSON.parse(raw)
      queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
    }
    ws.serverSend({ headers: ws.sent[0].headers, errcode: 0, errmsg: 'ok' })

    // 1) Forwarded video (slow download) + attached note arriving 15ms later -> merged into ONE single prompt!
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_fwd_video' },
      body: {
        msgid: 'm_fwd_video',
        msgtype: 'video',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        video: { url: 'https://example.com/slow-video', aeskey: 'k' },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_fwd_text' },
      body: {
        msgid: 'm_fwd_text',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '发送给session-a86b652b-cb4f-423c-945f-d28d4f1da4fb' },
      },
    })

    // Wait longer than coalesceTextMs while video is STILL downloading: text MUST NOT overtake video!
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(prompts.length, 0, 'text must wait for slow video download in the same merged batch')

    // First bubble should already be closed with merged notice
    const mergedNotice = ws.sent.find(f => f.headers?.req_id === 'req_fwd_video' && f.body?.stream?.finish)
    assert.ok(mergedNotice)
    assert.match(mergedNotice.body.stream.content, /已与后续消息合并/)

    // Release slow video download -> exactly ONE prompt containing BOTH video path AND target session instruction
    releaseSlowVideo()
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 1, 'video + attached text must produce a single DSH prompt')
    const mergedPromptText = prompts[0].content[0].text
    assert.match(mergedPromptText, /QQ20270109-050748\.mp4/)
    assert.match(mergedPromptText, /发送给session-a86b652b-cb4f-423c-945f-d28d4f1da4fb/)
    assert.ok(
      mergedPromptText.indexOf('QQ20270109-050748.mp4') < mergedPromptText.indexOf('发送给session-a86b652b'),
      'merged prompt must preserve arrival order (video before attached text)',
    )

    // Complete turn -> final reply must land on the second (latest) bubble
    const ownerAgent = liveAgents.get(prompts[0].sessionId)
    emitHost('session/event', ownerAgent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已转发视频给目标会话！' }] } },
    })
    ownerAgent.status = 'idle'
    emitHost('session/event', ownerAgent.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await runtime.bridge.whenIdle()
    const finalReply = ws.sent.find(f => f.headers?.req_id === 'req_fwd_text' && f.body?.stream?.finish)
    assert.ok(finalReply)
    assert.equal(finalReply.body.stream.content, '已转发视频给目标会话！')

    // 2) Reversed WeCom callback order (attached text arrives 15ms before video) -> still merges into ONE prompt
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_rev_text' },
      body: {
        msgid: 'm_rev_text',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '先到的附言' },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_rev_video' },
      body: {
        msgid: 'm_rev_video',
        msgtype: 'video',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        video: { url: 'https://example.com/clip2', aeskey: 'k' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 2)
    assert.match(prompts[1].content[0].text, /先到的附言/)
    assert.match(prompts[1].content[0].text, /clip2\.mp4/)

    // Finish turn 2
    ownerAgent.status = 'idle'
    emitHost('session/event', ownerAgent.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await runtime.bridge.whenIdle()

    // 3) Group chat: two different guests within coalesce window stay separate; same guest burst gets ONE guest banner
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_g_bob_1' },
      body: {
        msgid: 'm_g_bob_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_burst',
        from: { userid: 'bob' },
        text: { content: '@机器人 第一句' },
      },
    })
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_g_bob_2' },
      body: {
        msgid: 'm_g_bob_2',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_burst',
        from: { userid: 'bob' },
        text: { content: '@机器人 第二句' },
      },
    })
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_g_carol_1' },
      body: {
        msgid: 'm_g_carol_1',
        msgtype: 'text',
        chattype: 'group',
        chatid: 'grp_burst',
        from: { userid: 'carol' },
        text: { content: '@机器人 卡罗尔的问题' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 4, 'bob burst merges into 1 prompt, carol stays separate')
    const bobPrompt = prompts.slice(2).find(p => p.content[0].text.includes('发送者: bob'))
    const carolPrompt = prompts.slice(2).find(p => p.content[0].text.includes('发送者: carol'))
    assert.ok(bobPrompt)
    assert.ok(carolPrompt)
    assert.match(bobPrompt.content[0].text, /第一句[\s\S]*第二句/)
    assert.equal((bobPrompt.content[0].text.match(/\[企业微信访客消息/g) || []).length, 1, 'guest banner must not be duplicated')
    assert.doesNotMatch(bobPrompt.content[0].text, /卡罗尔/)
    assert.match(carolPrompt.content[0].text, /卡罗尔的问题/)

    // 4) /stop cancels a pending unflushed batch before it reaches controller.prompt
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_cancel_vid' },
      body: {
        msgid: 'm_cancel_vid',
        msgtype: 'video',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        video: { url: 'https://example.com/clip2', aeskey: 'k' },
      },
    })
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_cancel_stop' },
      body: {
        msgid: 'm_cancel_stop',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '/stop' },
      },
    })
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 4, '/stop must cancel pending buffered message before prompting')
    const cancelledNotice = ws.sent.find(f => f.headers?.req_id === 'req_cancel_vid' && f.body?.stream?.finish)
    assert.ok(cancelledNotice)
    assert.match(cancelledNotice.body.stream.content, /已取消待发送消息/)

    await runtime.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Per-chat serialization keeps slow Batch 1 ahead of later Batch 2 after coalesce window expires', async () => {
  FakeWebSocket.instances = []
  const dir = await mkdtemp(join(tmpdir(), 'alps-wecom-serial-'))
  try {
    const eventHandlers = new Map()
    const prompts = []
    const liveAgents = new Map()
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])

    const ctx = {
      profileContext: { dir },
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      agents: {
        get: id => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        async create({ cwd }) {
          const sessionId = 'sess-serial-1'
          const agent = { id: sessionId, status: 'idle', session: { id: sessionId, header: { cwd: cwd || dir } } }
          liveAgents.set(sessionId, agent)
          return { sessionId }
        },
        async resolveAgent(sessionId) {
          const agent = liveAgents.get(sessionId)
          return agent ? { agent } : { error: new Error('not found') }
        },
        async rename({ sessionId, title }) { return { sessionId, title, seq: 1 } },
        async prompt(req) {
          prompts.push(req)
          const agent = liveAgents.get(req.sessionId)
          agent.status = 'running'
          emitHost('session/event', agent.session, {
            type: 'user/message',
            data: { role: 'user', source: { kind: 'user', rpcId: req.requestId } },
          })
          emitHost('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
          return { accepted: true }
        },
      },
      on(event, fn) {
        const set = eventHandlers.get(event) ?? new Set()
        set.add(fn)
        eventHandlers.set(event, set)
        return () => set.delete(fn)
      },
    }

    function emitHost(event, ...args) {
      for (const fn of [...(eventHandlers.get(event) ?? [])]) fn(...args)
    }

    let releaseFirstDownload
    const firstDownloadGate = new Promise(resolve => { releaseFirstDownload = resolve })

    const runtime = createWecomBotRuntime(ctx, {
      WebSocketImpl: FakeWebSocket,
      coalesceTextMs: 20,
      coalesceMediaMs: 30,
      coalesceMaxMs: 60,
      downloadMedia: async () => {
        await firstDownloadGate
        return { buffer: mp4Bytes, filename: 'huge.mp4', mediaType: null, videoExt: '.mp4' }
      },
    })
    runtime.start()
    await runtime.handleAction({
      action: 'save',
      secret: 'secret_serial_123',
      settings: { botId: 'bot_serial', defaultCwd: dir, ownerUserId: 'chenkerui', deliveryMode: 'steer' },
    })

    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    const origSend = ws.send.bind(ws)
    ws.send = raw => {
      origSend(raw)
      const frame = JSON.parse(raw)
      queueMicrotask(() => ws.serverSend({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
    }
    ws.serverSend({ headers: ws.sent[0].headers, errcode: 0, errmsg: 'ok' })

    // Batch 1 (video) flushes after 30ms, still blocked on download
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_b1' },
      body: {
        msgid: 'm_b1',
        msgtype: 'video',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        video: { url: 'https://example.com/huge', aeskey: 'k' },
      },
    })
    // Batch 2 (text) arrives after Batch 1 already flushed (60ms later)
    await new Promise(resolve => setTimeout(resolve, 60))
    ws.serverSend({
      cmd: WsCmd.CALLBACK,
      headers: { req_id: 'req_b2' },
      body: {
        msgid: 'm_b2',
        msgtype: 'text',
        chattype: 'single',
        from: { userid: 'chenkerui' },
        text: { content: '后发的一句话' },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(prompts.length, 0, 'Batch 2 must wait behind Batch 1 in per-chat queue')

    releaseFirstDownload()
    await runtime.bridge.whenIdle()
    assert.equal(prompts.length, 2)
    assert.match(prompts[0].content[0].text, /huge\.mp4/, 'Batch 1 video must still prompt first')
    assert.equal(prompts[1].content[0].text, '后发的一句话', 'Batch 2 text must prompt second')

    await runtime.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
