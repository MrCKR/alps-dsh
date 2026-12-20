import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitUtf8Chunks, truncateUtf8 } from './contract.js'
import { createWecomWsClient, decryptWecomMedia, detectImageMediaType, WsCmd } from './ws-client.js'
import { openWecomBotStore } from './store.js'
import { createWecomBotRuntime } from './host.js'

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
    const first = store.checkSenderAccess('alice')
    assert.equal(first.allowed, true)
    assert.equal(first.autoBoundOwner, true)
    assert.equal(store.getSettings().ownerUserId, 'alice')

    // Random colleague denied, allowlisted colleague permitted
    assert.equal(store.checkSenderAccess('mallory').allowed, false)
    assert.equal(store.checkSenderAccess('bob').allowed, true)

    await store.settled()
    const reloaded = openWecomBotStore(dir)
    assert.equal(reloaded.getSettings().ownerUserId, 'alice')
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
