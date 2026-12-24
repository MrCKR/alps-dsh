import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MODULES } from '../../shared/modules.js'
import { createModuleManager } from '../../platform/module-manager.js'
import { EVENTS_ROUTE, MANAGEMENT_ROUTE, REMOTE_ACTIONS, REMOTE_BUTTON_IDS, STT_MODES, formatDshCorrectionRoute, migrateSettings, normalizeSettings, parseAiCorrectionRoute, sanitizeSettingsForClient } from './contract.js'
import { createGestureTracker, decodeAtvvAdpcm, rawKeySignature, resolveButtonId } from './hid-map.js'
import { buildAsrCorrectionPrompt, cleanSenseVoiceText, correctWithOpenAiHttp, createSlidingTranscriber, encodePcm16Wav, preprocessSpeechPcm16, resolveChatCompletionsUrl, sanitizeCorrectedTranscript } from './sensevoice.js'
import { openTvRemoteStore } from './store.js'
import { apply as applyHost, createTvRemoteRuntime } from './host.js'
import { createRemoteActionController, fileUrlToResourceAddress, joinDraft } from './client/actions.js'
import { createVoiceController } from './client/voice.js'
import { CALLOUT_GROUPS, summarizeCallout } from './client/callout-model.js'
import { zh, en } from './client/locales.js'

test('tvRemote is registered in MODULES with defaultEnabled false and toggles cleanly', async () => {
  const def = MODULES.find(m => m.id === 'tvRemote')
  assert.ok(def, 'tvRemote definition must exist')
  assert.equal(def.runtime, 'both')
  assert.equal(def.configKey, 'tvRemoteEnabled')
  assert.equal(def.defaultEnabled, false)

  let snapshot = { status: 'ready', value: { tvRemoteEnabled: false } }
  const listeners = new Set()
  const form = {
    getSnapshot: () => snapshot,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const events = []
  const manager = createModuleManager({
    logger: { error: err => { throw err } },
    plugin: p => {
      events.push(`mount:${p.name}`)
      return { dispose: () => events.push(`stop:${p.name}`) }
    },
  }, form, [{ ...def, plugin: { name: 'host/tvRemote' } }])
  await manager.whenSettled()
  assert.deepEqual(events, [])
  snapshot = { status: 'ready', value: { tvRemoteEnabled: true } }
  for (const fn of listeners) fn()
  await manager.whenSettled()
  assert.deepEqual(events, ['mount:host/tvRemote'])
  snapshot = { status: 'ready', value: { tvRemoteEnabled: false } }
  for (const fn of listeners) fn()
  await manager.whenSettled()
  assert.deepEqual(events, ['mount:host/tvRemote', 'stop:host/tvRemote'])
  await manager.dispose()
})

test('HID/VKey/ATVV resolution, learnedKeys override, dedupe, gestures, and background gating', () => {
  assert.equal(rawKeySignature({ source: 'hid-col02', page: 0x000C, usage: 0x0221 }), 'hid:0x000C:0x0221')
  assert.equal(rawKeySignature({ source: 'raw-hid', page: 0x000C, usage: 0x0042 }), 'hid:0x000C:0x0042')
  assert.equal(rawKeySignature({ source: 'bth-etw', page: 0x000C, usage: 0x0040 }), 'hid:0x000C:0x0040')
  assert.equal(rawKeySignature({ source: 'raw-kbd', vkey: 0x26 }), 'vk:0x26')
  assert.equal(rawKeySignature({ source: 'atvv', atvv: 'search' }), 'atvv:search')

  assert.equal(resolveButtonId({ source: 'hid-col02', page: 0x000C, usage: 0x0224 }), 'back')
  assert.equal(resolveButtonId({ source: 'bth-etw', page: 0x000C, usage: 0x0040 }), 'home')
  assert.equal(resolveButtonId({ source: 'bth-etw', page: 0x000C, usage: 0x0060 }), 'input')
  assert.equal(resolveButtonId({ source: 'hid-col02', page: 0x0009, usage: 0x0001 }), 'youtube')
  assert.equal(resolveButtonId({ source: 'hid-col02', page: 0x0009, usage: 0x0002 }), 'netflix')
  assert.equal(resolveButtonId({ source: 'raw-kbd', vkey: 0x0D }), 'select')
  assert.equal(resolveButtonId({ source: 'raw-kbd', vkey: 0x08 }), 'back')
  assert.equal(resolveButtonId({ source: 'raw-kbd', vkey: 0x24 }), 'home')
  assert.equal(resolveButtonId({ source: 'raw-kbd', vkey: 0x5D }), 'input')
  assert.equal(resolveButtonId({ source: 'atvv', atvv: 'search' }), 'voice')
  assert.equal(resolveButtonId({ source: 'hid-col02', page: 0x0009, usage: 0x0002 }, { 'hid:0x0009:0x0002': 'input' }), 'input')

  const timers = new Map()
  let nextTimerId = 1
  const actions = []
  const settings = normalizeSettings({ longPressMs: 400, bindings: {
    dpad_up: { long: 'none', double: 'none' },
    netflix: { short: 'rightbar.toggle', long: 'rightbar.fullscreen' },
  } })
  let clock = 1000
  const tracker = createGestureTracker({
    getSettings: () => settings,
    onAction: p => actions.push(p),
    setTimer: (fn, ms) => {
      const id = nextTimerId++
      timers.set(id, { fn, due: clock + ms })
      return id
    },
    clearTimer: id => timers.delete(id),
    now: () => clock,
  })
  const advance = ms => {
    clock += ms
    for (const [id, t] of [...timers.entries()]) {
      if (t.due <= clock) {
        timers.delete(id)
        t.fn()
      }
    }
  }

  // Dedupe cross-collection duplicate down within 45ms
  tracker.handleKey({ source: 'raw-kbd', edge: 'down', vkey: 0x26, dshForeground: true, ts: 1000 })
  tracker.handleKey({ source: 'raw-hid', edge: 'down', page: 0x000C, usage: 0x0042, dshForeground: true, ts: 1040 })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].action, 'context.up')
  tracker.handleKey({ source: 'raw-kbd', edge: 'up', vkey: 0x26, dshForeground: true, ts: 1080 })

  // Short vs long press on Netflix
  actions.length = 0
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0002, dshForeground: true, ts: 2000 })
  assert.equal(actions.length, 0)
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0002, dshForeground: true, ts: 2150 })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].action, 'rightbar.toggle')
  assert.equal(actions[0].phase, 'short')

  actions.length = 0
  clock = 3000
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0002, dshForeground: true, ts: 3000 })
  advance(450)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].action, 'rightbar.fullscreen')
  assert.equal(actions[0].phase, 'long')
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0002, dshForeground: true, ts: 3500 })
  assert.equal(actions.length, 1)

  // Hold mode for voice key in background triggers summonIfBackground
  actions.length = 0
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x0221, dshForeground: false, ts: 4000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x0221, dshForeground: false, ts: 4600 })
  assert.deepEqual(actions.map(a => [a.action, a.phase, a.summonIfBackground]), [
    ['voice.ptt', 'holdStart', true],
    ['voice.ptt', 'holdEnd', true],
  ])

  // Background non-allowed button is ignored
  actions.length = 0
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0001, dshForeground: false, ts: 5000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0001, dshForeground: false, ts: 5100 })
  assert.equal(actions.length, 0)

  tracker.dispose()
  assert.equal(timers.size, 0)
})

test('decodeAtvvAdpcm decodes headered 16kHz and 8kHz upsampled frames and continuation packets', () => {
  const state16 = { predictor: 0, stepIndex: 0, codecId: 0x02, lastSample: 0, packetIndex: 0 }
  const frame16 = new Uint8Array([0x00, 0x01, 0x02, 0x00, 0x10, 0x04, 0x12, 0x89])
  const pcm16 = decodeAtvvAdpcm(frame16, state16)
  assert.equal(pcm16.length, 4)
  assert.ok(pcm16 instanceof Int16Array)
  const cont = decodeAtvvAdpcm(new Uint8Array(20).fill(0x22), state16)
  assert.equal(cont.length, 40)

  const state8 = { predictor: 0, stepIndex: 0, codecId: 0x01, lastSample: 0, packetIndex: 0 }
  const pcm8 = decodeAtvvAdpcm(new Uint8Array([0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x33, 0x44]), state8)
  assert.equal(pcm8.length, 8)

  // ATVV v1.0 unchunked 247-byte frames across two consecutive frames with streamId 0x07
  const v1State = { predictor: 0, stepIndex: 0, codecId: 0x02, explicitCodec: true, streamTag: 0x07, lastSample: 0, packetIndex: 0 }
  const v1Full0 = new Uint8Array(247)
  v1Full0[0] = 0x00; v1Full0[1] = 0x00; v1Full0[2] = 0x07; v1Full0[3] = 0x00; v1Full0[4] = 0x20; v1Full0[5] = 0x05
  v1Full0.fill(0x21, 6)
  assert.equal(decodeAtvvAdpcm(v1Full0, v1State).length, (247 - 6) * 2)
  const v1Full1 = new Uint8Array(247)
  v1Full1[0] = 0x00; v1Full1[1] = 0x01; v1Full1[2] = 0x07; v1Full1[3] = 0x00; v1Full1[4] = 0x30; v1Full1[5] = 0x04
  v1Full1.fill(0x13, 6)
  assert.equal(decodeAtvvAdpcm(v1Full1, v1State).length, (247 - 6) * 2)

  // ATVV v1.0 pure headerless raw ADPCM (244B packets where bytes[0..1] are non-zero speech nibbles and bytes[5] <= 88)
  const rawState = { predictor: 0, stepIndex: 0, codecId: 0x02, explicitCodec: true, streamTag: 0x07, lastSample: 0, packetIndex: 0 }
  const rawPkt0 = new Uint8Array(244).fill(0x12)
  rawPkt0[0] = 0x34; rawPkt0[1] = 0x21; rawPkt0[5] = 0x12
  assert.equal(decodeAtvvAdpcm(rawPkt0, rawState).length, 244 * 2)
  assert.equal(rawState.hasInlineHeader, undefined)
  const rawPkt1 = new Uint8Array(244).fill(0x11)
  rawPkt1[0] = 0x34; rawPkt1[1] = 0x21; rawPkt1[5] = 0x12
  const rawPcm1 = decodeAtvvAdpcm(rawPkt1, rawState)
  assert.equal(rawPcm1.length, 244 * 2)
  assert.ok(Math.abs(rawPcm1[0]) < 1000, 'headerless packet must not clobber predictor from bytes[3..4]')

  // ATVV v1.0 chunked MTU-23 sequence (20B headered + 7B tail + next headered frame [00,01,07,...])
  const cState = { predictor: 0, stepIndex: 0, codecId: 0x02, explicitCodec: true, lastSample: 0, packetIndex: 0 }
  const chunk0 = new Uint8Array(20)
  chunk0[0] = 0x00; chunk0[1] = 0x00; chunk0[2] = 0x07; chunk0[5] = 0x04
  assert.equal(decodeAtvvAdpcm(chunk0, cState).length, 14 * 2)
  assert.equal(decodeAtvvAdpcm(new Uint8Array(7).fill(0x11), cState).length, 7 * 2)
  const nextFrame = new Uint8Array(20)
  nextFrame[0] = 0x00; nextFrame[1] = 0x01; nextFrame[2] = 0x07; nextFrame[5] = 0x03
  assert.equal(decodeAtvvAdpcm(nextFrame, cState).length, 14 * 2)
})

test('createSlidingTranscriber runs non-overlapping partials, freezes prefix on silence, and finishes cleanly', async () => {
  const partials = []
  let activeCalls = 0
  let maxConcurrent = 0
  let tickFn = null
  const resolvers = []

  const sliding = createSlidingTranscriber({
    intervalMs: 250,
    minNewSamples: 1000,
    minSegmentSamples: 4000,
    silenceCommitSamples: 2000,
    silenceRmsThreshold: 0.02,
    setIntervalFn: fn => { tickFn = fn; return 1 },
    clearIntervalFn: () => { tickFn = null },
    onPartial: text => partials.push(text),
    transcribePcm16: samples => new Promise(resolve => {
      activeCalls++
      maxConcurrent = Math.max(maxConcurrent, activeCalls)
      resolvers.push({
        samplesLen: samples.length,
        done: text => { activeCalls--; resolve(text) },
      })
    }),
  })

  const loud = new Int16Array(3000).fill(8000)
  const quiet = new Int16Array(2500).fill(0)
  sliding.pushPcm16(loud)
  tickFn()
  tickFn()
  assert.equal(resolvers.length, 1, 'must not overlap in-flight passes')
  resolvers.shift().done('你好')
  await new Promise(r => setImmediate(r))
  assert.deepEqual(partials, ['你好'])

  // Trigger silence commit
  sliding.pushPcm16(quiet)
  tickFn()
  assert.equal(resolvers.length, 1)
  resolvers.shift().done('你好世界。')
  await new Promise(r => setImmediate(r))

  // Push second utterance and finalize
  sliding.pushPcm16(new Int16Array(2000).fill(9000))
  const finalPromise = sliding.finish()
  await new Promise(r => setImmediate(r))
  assert.equal(resolvers.length, 1)
  resolvers.shift().done('打开设置')
  const finalText = await finalPromise
  assert.equal(finalText, '你好世界。打开设置')
  assert.equal(maxConcurrent, 1)

  const wav = encodePcm16Wav(new Int16Array(160), 16000)
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF')
  assert.equal(wav.byteLength, 44 + 320)
})

test('Host store, routes security, voice hold-to-final SSE flow, and clean dispose', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const store = openTvRemoteStore(dir)
  await store.update({ releaseAction: 'draft', openaiAsrApiKey: 'secret-token' })
  const reloaded = openTvRemoteStore(dir)
  assert.equal(reloaded.getSettings().releaseAction, 'draft')
  assert.equal(reloaded.getSettings().openaiAsrApiKey, 'secret-token')

  const helperCalls = []
  let disposedCount = 0
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({
      start: async () => true,
      send: () => true,
      summon: () => helperCalls.push('summon'),
      startMic: src => helperCalls.push(`mic_start:${src}`),
      stopMic: () => helperCalls.push('mic_stop'),
      updateConfig: () => helperCalls.push('config'),
      dispose: async () => { disposedCount++ },
    }),
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'ready', percent: 100, resource: '', error: '' }),
      inspect: async () => true,
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async () => '打开源代码管理',
      dispose: async () => { disposedCount++ },
    }),
    slidingFactory: opts => ({
      pushPcm16: c => opts.onLevel?.(0.3),
      finish: async () => {
        opts.onPartial?.('打开源代码')
        return '打开源代码管理'
      },
      cancel: () => {},
    }),
  })

  await runtime.start()
  const ac = new AbortController()
  const sseRes = runtime.createEventStream(new Request(`http://127.0.0.1:3000${EVENTS_ROUTE}`, {
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    signal: ac.signal,
  }))
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  const frames = []
  const readLoop = (async () => {
    let buf = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split('\n\n')
      buf = parts.pop() || ''
      for (const p of parts) {
        if (p.startsWith('data: ')) frames.push(JSON.parse(p.slice(6)))
      }
    }
  })()

  runtime.handleDaemonEvent({ type: 'battery', percent: 88 })
  runtime.handleDaemonEvent({ type: 'key', source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x0221, dshForeground: false, ts: 100 })
  await new Promise(r => setTimeout(r, 20))
  runtime.handleDaemonEvent({ type: 'key', source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x0221, dshForeground: false, ts: 400 })
  await new Promise(r => setTimeout(r, 20))

  assert.ok(helperCalls.includes('summon'))
  assert.ok(helperCalls.includes('mic_start:auto'))
  assert.ok(helperCalls.includes('mic_stop'))
  assert.equal(runtime.buildStatus().device.battery, 88)
  assert.ok(frames.some(f => f.type === 'voice' && f.state === 'partial' && f.text === '打开源代码'))
  assert.ok(frames.some(f => f.type === 'voice' && f.state === 'final' && f.text === '打开源代码管理' && f.releaseAction === 'draft'))

  assert.throws(() => runtime.createEventStream(new Request(`http://evil.example${EVENTS_ROUTE}`, {
    headers: { host: 'evil.example' },
  })), { status: 403 })

  ac.abort()
  await runtime.dispose()
  await readLoop.catch(() => {})
  assert.equal(disposedCount, 2)

  // Verify applyHost registers and tears down both routes cleanly
  const routes = []
  let teardown = null
  applyHost({
    profileContext: { dir },
    connection: {
      fetch: {
        register: def => {
          routes.push(def.path)
          return () => { const i = routes.indexOf(def.path); if (i >= 0) routes.splice(i, 1) }
        },
      },
    },
    effect: fn => { teardown = fn() },
  })
  assert.deepEqual(routes.sort(), [EVENTS_ROUTE, MANAGEMENT_ROUTE].sort())
  await teardown()
  assert.deepEqual(routes, [])
})

test('Client action controller handles sliding voice send, rollback, session cycling and guarded archive', () => {
  assert.equal(joinDraft('', '你好'), '你好')
  assert.equal(joinDraft('前缀', '你好'), '前缀 你好')
  const mapped = fileUrlToResourceAddress('s1', 'file:///D:/workspace/alps-dsh/README.md#L42')
  assert.deepEqual(mapped, {
    address: 'dsh-resource://file/session/s1/D:/workspace/alps-dsh/README.md',
    params: { line: 42 },
  })

  const drafts = []
  let submits = 0
  const openedSessions = []
  const startedSessions = []
  const archivedSessions = []
  const doc = { querySelector: () => null, querySelectorAll: () => [] }
  const ctx = { uiWorkspace: {
    openSession: id => openedSessions.push(id), startSession: ws => startedSessions.push(ws),
    archiveSession: async (id, options) => { archivedSessions.push([id, options]) },
  } }
  const ctrl = createRemoteActionController({
    ctx,
    doc,
    win: null,
    scheduleSubmit: fn => fn(),
  })
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot: { draft: '基础' },
    inputActions: { setDraft: text => drafts.push(text), submit: () => { submits++ } },
    sessionsSnapshot: {
      byId: {
        s1: { id: 's1', title: 'S1', workspaceId: 'w1', updatedAt: 20 },
        s2: { id: 's2', title: 'S2', workspaceId: 'w1', updatedAt: 10 },
      },
    },
    workspacesSnapshot: { items: [{ id: 'w1', title: 'W1' }, { id: 'w2', title: 'W2' }] },
  })

  // Voice sliding live update -> final send
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'partial', text: '跑一下' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '跑一下测试', releaseAction: 'send' })
  assert.deepEqual(drafts, ['基础 跑一下', '基础 跑一下测试'])
  assert.equal(submits, 1)

  // Empty final restores baseDraft without submitting
  drafts.length = 0
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'partial', text: '杂音' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '   ', releaseAction: 'send' })
  assert.deepEqual(drafts, ['基础 杂音', '基础'])
  assert.equal(submits, 1)

  // Unmounting composer clears bridge so voice final shows toast instead of calling stale submit
  ctrl.clearBridge('s1')
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '设置页语音测试', releaseAction: 'send' })
  assert.equal(ctrl.getState().toast, '设置页语音测试')
  assert.equal(submits, 1)
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot: { draft: '基础' },
    inputActions: { setDraft: text => drafts.push(text), submit: () => { submits++ } },
  })

  ctrl.setBridge({ sessionId: 's1', sessionsSnapshot: { byId: {
    s1: { id: 's1', workspaceId: 'w1' }, s2: { id: 's2', workspaceId: 'w1' }, s3: { id: 's3', workspaceId: 'w2' },
  } }, workspacesSnapshot: { items: [{ workspaceId: 'w1' }, { workspaceId: 'w2' }] } })
  ctrl.runAction('session.next')
  ctrl.runAction('workspace.next')
  assert.deepEqual(openedSessions, ['s2', 's3'])
  ctrl.runAction('session.new')
  assert.deepEqual(startedSessions, ['w1'])
  ctrl.runAction('session.archive')
  assert.equal(ctrl.getState().overlayMode, 'archive')
  ctrl.runAction('context.confirm') // cancel is initially selected
  assert.deepEqual(archivedSessions, [])
  ctrl.runAction('session.archive')
  ctrl.runAction('context.right')
  ctrl.runAction('context.confirm')
  assert.deepEqual(archivedSessions, [['s1', undefined]])
  ctrl.dispose()
})

test('Host poll long-polling, dispose wakeup, client inject contract, workspaceId schema, and cwd-relative links', async t => {
  const clientSrc = await readFile(new URL('./client/index.js', import.meta.url), 'utf8')
  assert.ok(
    clientSrc.includes("export const inject = ['slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace', 'sidebarRight', 'remote', 'uiSession']"),
    'Client entry must inject all required DSH services',
  )

  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-poll-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({
      start: async () => true,
      send: () => true,
      summon: () => {},
      startMic: () => {},
      stopMic: () => {},
      updateConfig: () => {},
      dispose: async () => {},
    }),
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'ready', percent: 100, resource: '', error: '' }),
      inspect: async () => true,
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async () => '',
      dispose: async () => {},
    }),
  })
  await runtime.start()

  const init = await runtime.handleAction({ action: 'poll', sinceSeq: -1, waitMs: 0 })
  assert.equal(init.events[0]?.type, 'status-sync')

  const pendingPoll = runtime.handleAction({ action: 'poll', sinceSeq: init.seq, waitMs: 5000 })
  setTimeout(() => {
    runtime.handleDaemonEvent({
      type: 'key',
      source: 'raw-hid',
      edge: 'down',
      page: 0x000C,
      usage: 0x0044,
      dshForeground: true,
      ts: 1000,
    })
  }, 15)
  const woken = await pendingPoll
  assert.ok(woken.seq > init.seq)
  assert.ok(woken.events.some(e => e.type === 'action' && e.action === 'context.left'))
  assert.ok(woken.events.some(e => e.type === 'device' && e.device?.connected === true))
  assert.equal(runtime.buildStatus().recentRawKeys.length, 1)

  // Dispose must immediately wake a hanging poll waiter
  const hanging = runtime.handleAction({ action: 'poll', sinceSeq: woken.seq, waitMs: 20000 })
  const t0 = Date.now()
  await runtime.dispose()
  const afterDispose = await hanging
  assert.ok(Date.now() - t0 < 2000, 'dispose must wake pending pollers immediately')
  assert.deepEqual(afterDispose.events, [])

  // cwd-relative fileUrlToResourceAddress mapping
  assert.deepEqual(
    fileUrlToResourceAddress('s1', 'file:///D:/workspace/alps-dsh/src/a.js#L12', 'D:\\workspace\\alps-dsh'),
    { address: 'dsh-resource://file/session/s1/src/a.js', params: { line: 12 } },
  )
  assert.equal(
    fileUrlToResourceAddress('s1', 'file:///C:/other/outside.js#L3', 'D:\\workspace\\alps-dsh'),
    null,
  )

  // DSH workspaceId/sessionIds snapshot fallback via ctx.workspaces.list & ctx.sessions.list
  const openedSessions = []
  const startedSessions = []
  const ctx = {
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { id: 's1', title: 'S1', cwd: 'D:\\workspace\\alps-dsh', updatedAt: 20, retainedBy: { mainView: 1 } },
            s2: { id: 's2', title: 'S2', cwd: 'D:\\other', updatedAt: 10 },
          },
        }),
      },
    },
    workspaces: {
      list: {
        getSnapshot: () => ({
          items: [
            { workspaceId: 'ws-a', name: 'Workspace A', sessionIds: ['s1'] },
            { workspaceId: 'ws-b', name: 'Workspace B', sessionIds: ['s2'] },
          ],
          archivedSessionIds: [],
        }),
      },
    },
    uiWorkspace: {
      openSession: id => openedSessions.push(id),
      startSession: ws => startedSessions.push(ws),
    },
  }
  const ctrl = createRemoteActionController({ ctx, doc: null, win: null })
  ctrl.runAction('workspace.next')
  assert.deepEqual(openedSessions, ['s2'])
  ctrl.runAction('session.new')
  assert.deepEqual(startedSessions, ['ws-a'])
  ctrl.dispose()
})

test('raw-mouse, Generic Desktop System Control, diag counters, reconnect, and BLE custom packet learning', async t => {
  assert.equal(rawKeySignature({ source: 'raw-mouse', mouseButton: 1 }), 'mouse:btn1')
  assert.equal(resolveButtonId({ source: 'raw-mouse', mouseButton: 1 }), 'select')
  assert.equal(resolveButtonId({ source: 'raw-mouse', mouseButton: 2 }), 'back')
  assert.equal(resolveButtonId({ source: 'raw-hid', page: 0x0001, usage: 0x0081 }), 'power')

  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-ble-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let restarts = 0
  let restartOpts = null
  let triggerExit = null
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => [{ id: 'a'.repeat(64), address: '001122334455', name: 'Test Remote', revision: '011B', suffix: '4455', connected: true }],
    helperFactory: ({ onExit }) => {
      triggerExit = onExit
      return {
        start: async () => true,
        restart: async opts => { restarts++; restartOpts = opts },
        send: () => true,
        summon: () => {},
        startMic: () => {},
        stopMic: () => {},
        updateConfig: () => {},
        dispose: async () => {},
      }
    },
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'ready', percent: 100, resource: '', error: '' }),
      inspect: async () => true,
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async () => '',
      dispose: async () => {},
    }),
  })
  await runtime.store.update({ remoteId: 'a'.repeat(64) })
  await runtime.start()

  runtime.handleDaemonEvent({ type: 'diag-counters', totalRaw: 42, matchedRaw: 3 })
  assert.equal(runtime.buildStatus().diagCounters.totalRaw, 42)
  assert.equal(runtime.buildStatus().diagCounters.matchedRaw, 3)

  await runtime.handleAction({ action: 'reconnect' })
  assert.equal(restarts, 1)
  assert.equal(restartOpts, undefined, 'reconnect must not restart a system HID device')

  // Learn a proprietary BLE notification packet and confirm it triggers the bound action
  await runtime.handleAction({ action: 'armLearn', buttonId: 'mute' })
  runtime.handleDaemonEvent({ type: 'ble-notify', char: 'ae42', hex: 'AA-01', dshForeground: true, ts: 2000 })
  await new Promise(r => setTimeout(r, 60))
  assert.equal(runtime.buildStatus().settings.learnedKeys['ble:ae42:AA-01'], 'mute')
  assert.equal(runtime.buildStatus().diagCounters.blePackets, 1)

  await runtime.handleAction({
    action: 'saveSettings',
    settings: {
      bindings: {
        ...runtime.buildStatus().settings.bindings,
        mute: { mode: 'press', hold: 'none', short: 'rightbar.toggle', long: 'none', allowBackground: false, repeat: false },
      },
    },
  })
  const initPoll = await runtime.handleAction({ action: 'poll', sinceSeq: -1, waitMs: 0 })
  const waitPoll = runtime.handleAction({ action: 'poll', sinceSeq: initPoll.seq, waitMs: 3000 })
  runtime.handleDaemonEvent({ type: 'ble-notify', char: 'ae42', hex: 'AA-01', dshForeground: true, ts: 3000 })
  const res = await waitPoll
  assert.ok(res.events.some(e => e.type === 'action' && e.action === 'rightbar.toggle'))

  runtime.handleDaemonEvent({ type: 'status', channel: 'bth-etw', ok: true })
  assert.equal(runtime.buildStatus().device.channels.bthEtw, true)
  triggerExit?.()
  assert.equal(runtime.buildStatus().device.channels.bthEtw, false)

  await runtime.dispose()
})

test('pure silence is skipped without inference and startVoiceSession captures immediate 0ms audio', async t => {
  let transcribeCalls = 0
  let tickFn = null
  const silentSliding = createSlidingTranscriber({
    intervalMs: 200,
    minNewSamples: 1000,
    setIntervalFn: fn => { tickFn = fn; return 1 },
    clearIntervalFn: () => { tickFn = null },
    transcribePcm16: async () => { transcribeCalls++; return 'should-not-run' },
  })
  silentSliding.pushPcm16(new Int16Array(3200).fill(0))
  tickFn()
  const silentFinal = await silentSliding.finish()
  assert.equal(silentFinal, '')
  assert.equal(transcribeCalls, 0)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-sync-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let pushedSamples = 0
  let resolveInspect = null
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({
      start: async () => true,
      send: () => true,
      summon: () => {},
      startMic: () => {},
      stopMic: () => {},
      updateConfig: () => {},
      dispose: async () => {},
    }),
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'standby', percent: 100, resource: '', error: '' }),
      inspect: () => new Promise(r => { resolveInspect = r }),
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async () => '测试',
      dispose: async () => {},
    }),
    slidingFactory: () => ({
      get totalSamples() { return pushedSamples },
      pushPcm16: c => { pushedSamples += c.length },
      finish: async () => '测试',
      cancel: () => {},
    }),
  })
  await runtime.start()
  runtime.handleDaemonEvent({ type: 'atvv-ctl', hex: '04-03-02-07' })
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 100 })
  // Push audio immediately at 0ms while inspect() has NOT resolved yet
  const adpcm = Buffer.alloc(20, 0x22)
  adpcm[0] = 0x00; adpcm[1] = 0x00; adpcm[2] = 0x07; adpcm[5] = 0x04
  runtime.handleDaemonEvent({ type: 'audio', format: 'atvv-adpcm', b64: adpcm.toString('base64') })
  assert.ok(pushedSamples > 0, 'immediate audio packet before async inspect must be captured')
  resolveInspect(true)
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 500 })
  await new Promise(r => setTimeout(r, 20))
  await runtime.dispose()
})

test('cleanSenseVoiceText strips tags and silence hallucination while keeping real speech', () => {
  assert.equal(cleanSenseVoiceText('<|zh|><|NEUTRAL|><|Speech|><|withitn|>你好世界', 'auto'), '你好世界')
  assert.equal(cleanSenseVoiceText('<|en|><|EMO_UNKNOWN|>Hello world.', 'en'), 'Hello world.')
  assert.equal(cleanSenseVoiceText('<|ko|><|NOSPEECH|>그.', 'auto'), '')
  assert.equal(cleanSenseVoiceText('음.', 'zh'), '')
  assert.equal(cleanSenseVoiceText('그.', 'ko'), '그.')
  assert.equal(cleanSenseVoiceText('<|nospeech|>', 'auto'), '')
})

test('decodeAtvvAdpcm supports 0xF7 report prefix and 3-byte 247B frame headers', () => {
  const f7State = { predictor: 0, stepIndex: 0, codecId: 0x02, explicitCodec: true, lastSample: 0, packetIndex: 0 }
  const f7Pkt = new Uint8Array(21).fill(0x00)
  f7Pkt[0] = 0xF7
  assert.equal(decodeAtvvAdpcm(f7Pkt, f7State).length, 20 * 2)

  const h3State = { predictor: 0, stepIndex: 0, codecId: 0x02, explicitCodec: true, streamTag: 0x07, lastSample: 0, packetIndex: 0 }
  const h3Pkt = new Uint8Array(247).fill(0x99)
  h3Pkt[0] = 0x00
  h3Pkt[1] = 0x01
  h3Pkt[2] = 0x07
  assert.equal(decodeAtvvAdpcm(h3Pkt, h3State).length, 244 * 2)
})

test('host buffers pre-roll ATVV audio, applies AUDIO_SYNC, and overrides late system-mic fallback', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-preroll-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const helperCalls = []
  const pushedChunks = []
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({
      start: async () => true,
      send: () => true,
      summon: () => {},
      startMic: src => helperCalls.push(`mic_start:${src}`),
      stopMic: () => helperCalls.push('mic_stop'),
      stopWaveIn: () => helperCalls.push('wave_stop'),
      updateConfig: () => {},
      dispose: async () => {},
    }),
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'ready', percent: 100, resource: '', error: '' }),
      inspect: async () => true,
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async () => '预卷测试',
      dispose: async () => {},
    }),
    slidingFactory: () => ({
      get totalSamples() { return pushedChunks.reduce((n, c) => n + c.length, 0) },
      pushPcm16: c => pushedChunks.push(c),
      finish: async () => '预卷测试',
      cancel: () => {},
    }),
  })
  await runtime.start()

  // 1) Pre-roll ATVV packet + 0x0A AUDIO_SYNC arrive BEFORE key down
  runtime.handleDaemonEvent({ type: 'atvv-ctl', hex: '0A-00-00-00-04-00-10' })
  const zeroAdpcm = Buffer.alloc(20, 0x00)
  zeroAdpcm[0] = 0x02 // avoid matching 6-byte inline header [00,00,00,...]
  runtime.handleDaemonEvent({ type: 'audio', format: 'atvv-adpcm', b64: zeroAdpcm.toString('base64') })
  assert.equal(pushedChunks.length, 0)

  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 100 })
  assert.equal(pushedChunks.length, 1, 'pre-roll packet must drain on session start')
  assert.ok(pushedChunks[0][0] > 1000, 'AUDIO_SYNC predictor=1024 must seed ADPCM decoder')

  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 360 })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(runtime.buildStatus().lastVoice?.atvvPackets, 1)
  assert.equal(runtime.buildStatus().lastVoice?.mic, 'remote-atvv')

  // 2) Auto mode falls back to system-mic after 650ms, then switches back when late ATVV arrives
  helperCalls.length = 0
  pushedChunks.length = 0
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 720 })
  assert.deepEqual(helperCalls, ['mic_start:auto'])
  await new Promise(r => setTimeout(r, 720))
  assert.ok(helperCalls.includes('mic_start:system-mic'), 'must request system-mic fallback after 650ms')
  runtime.handleDaemonEvent({ type: 'audio', format: 'atvv-adpcm', b64: Buffer.alloc(20, 0x11).toString('base64') })
  assert.ok(helperCalls.includes('wave_stop'), 'late ATVV packet must stop WaveIn fallback')
  assert.equal(pushedChunks.length, 1)
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 1520 })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(runtime.buildStatus().lastVoice?.mic, 'remote-atvv')
  await runtime.dispose()
})

test('settings handles its own voice preview without chat HUD, toast, draft edits or send', () => {
  const drafts = []
  let submits = 0
  const doc = {
    querySelector: sel => sel === '.tvr-settings' ? {} : null,
    querySelectorAll: () => [],
  }
  const ctrl = createRemoteActionController({
    ctx: { locale: { t: key => ({ 'tvRemote.hud.noAudio': 'NO_AUDIO', 'tvRemote.hud.noSpeech': 'NO_SPEECH' }[key] || key) } },
    doc,
    win: null,
    scheduleSubmit: fn => fn(),
  })
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot: { draft: '原草稿' },
    inputActions: { setDraft: text => drafts.push(text), submit: () => { submits++ } },
  })
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'partial', text: '临时文字' })
  assert.equal(ctrl.getState().voice.state, 'idle')
  assert.equal(ctrl.getState().remoteActive, false)
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '识别结果', releaseAction: 'send', audioPackets: 5 })
  assert.deepEqual(drafts, [])
  assert.equal(submits, 0)
  assert.equal(ctrl.getState().toast, '')

  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '', releaseAction: 'send', audioPackets: 0 })
  assert.equal(ctrl.getState().toast, '')
  assert.deepEqual(drafts, [])
  assert.equal(submits, 0)
  ctrl.dispose()
})

test('normal button supports short, long, and double-click disambiguation', () => {
  const timers = new Map()
  let nextId = 1
  let clock = 1000
  const actions = []
  const settings = normalizeSettings({
    longPressMs: 400,
    doubleClickMs: 300,
    bindings: {
      youtube: { mode: 'press', hold: 'none', short: 'session.picker', long: 'app.summon', double: 'session.new', allowBackground: false, repeat: false },
    },
  })
  const tracker = createGestureTracker({
    getSettings: () => settings,
    onAction: p => actions.push([p.buttonId, p.action, p.phase]),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
    now: () => clock,
  })
  const advance = ms => {
    clock += ms
    for (const [id, t] of [...timers.entries()]) {
      if (t.due <= clock) { timers.delete(id); t.fn() }
    }
  }

  // Single tap fires short only after doubleClickMs expires
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 1000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 1080 })
  assert.deepEqual(actions, [])
  advance(350)
  assert.deepEqual(actions, [['youtube', 'session.picker', 'short']])

  // Double tap cancels pending short and fires only double
  actions.length = 0
  clock = 2000
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 2000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 2080 })
  advance(120)
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 2200 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 2260 })
  advance(400)
  assert.deepEqual(actions, [['youtube', 'session.new', 'double']])

  // Hold >= longPressMs fires only long
  actions.length = 0
  clock = 3000
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 3000 })
  advance(450)
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x0009, usage: 0x0001, dshForeground: true, ts: 3500 })
  advance(400)
  assert.deepEqual(actions, [['youtube', 'app.summon', 'long']])
  tracker.dispose()
  assert.equal(timers.size, 0)
})

test('selectable voiceButtonId routes voice hold/cancel/doubleTap and releases previous voice key', () => {
  const actions = []
  const settings = normalizeSettings({
    voiceButtonId: 'mute',
    doubleClickMs: 320,
    bindings: {
      voice: { mode: 'press', hold: 'none', short: 'hud.palette', long: 'none', double: 'none', allowBackground: true, repeat: false },
      mute: { mode: 'hold', hold: 'voice.ptt', short: 'none', long: 'none', double: 'none', allowBackground: false, repeat: false },
    },
  })
  const tracker = createGestureTracker({
    getSettings: () => settings,
    onAction: p => actions.push([p.buttonId, p.action, p.phase]),
  })

  // Old voice button now behaves as normal button
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 1000 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 1350 })
  assert.deepEqual(actions, [['voice', 'hud.palette', 'short']])

  // New voice button ('mute'): hold >= 190ms -> holdStart/holdEnd
  actions.length = 0
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 2000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 2300 })
  assert.deepEqual(actions, [
    ['mute', 'voice.ptt', 'holdStart'],
    ['mute', 'voice.ptt', 'holdEnd'],
  ])

  // New voice button double-tap: tap 1 cancels hold, tap 2 emits voice.doubleTap
  actions.length = 0
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 3000 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 3090 })
  tracker.handleKey({ source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 3250 })
  tracker.handleKey({ source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x00E2, dshForeground: true, ts: 3320 })
  assert.deepEqual(actions, [
    ['mute', 'voice.ptt', 'holdStart'],
    ['mute', 'voice.ptt', 'holdCancel'],
    ['mute', 'voice.doubleTap', 'double'],
  ])
  tracker.dispose()
})

test('voice mode1 inserts segments without sending until doubleTap; mode2 delays send and doubleTap keeps draft', () => {
  const timers = new Map()
  let nextId = 1
  let clock = 0
  const advance = ms => {
    clock += ms
    for (const [id, t] of [...timers.entries()]) {
      if (t.due <= clock) { timers.delete(id); t.fn() }
    }
  }
  let draft = ''
  let submits = 0
  const doc = { querySelector: () => null, querySelectorAll: () => [] }
  const ctrl = createRemoteActionController({
    ctx: { locale: { t: k => k } },
    doc,
    win: null,
    scheduleSubmit: fn => fn(),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot: { get draft() { return draft } },
    inputActions: {
      setDraft: text => { draft = text },
      submit: () => { submits += 1 },
    },
  })

  // Mode 1 (default): hold 1 -> insert only; hold 2 -> append only; doubleTap -> submit
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '第一段', releaseAction: 'draft', voiceMode: 'mode1', audioPackets: 10 })
  assert.equal(draft, '第一段')
  assert.equal(submits, 0)
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '第二段', releaseAction: 'draft', voiceMode: 'mode1', audioPackets: 10 })
  assert.equal(draft, '第一段 第二段')
  assert.equal(submits, 0)
  ctrl.handleServerEvent({ type: 'action', action: 'voice.doubleTap', voiceMode: 'mode1' })
  assert.equal(submits, 1)

  // Mode 2: hold 1 -> arms 420ms send; double-tap right after release cancels send and keeps draft
  draft = ''
  submits = 0
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '先别发', releaseAction: 'mode2-delay', voiceMode: 'mode2', sendDelayMs: 420, audioPackets: 10 })
  assert.equal(draft, '先别发')
  assert.equal(submits, 0)
  advance(100)
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'cancelled' })
  advance(120)
  ctrl.handleServerEvent({ type: 'action', action: 'voice.doubleTap', voiceMode: 'mode2' })
  advance(600)
  assert.equal(submits, 0)
  assert.equal(draft, '先别发')

  // Mode 2 continuation hold -> appends and sends after 420ms
  ctrl.handleServerEvent({ type: 'voice', state: 'recording' })
  ctrl.handleServerEvent({ type: 'voice', state: 'final', text: '现在发', releaseAction: 'mode2-delay', voiceMode: 'mode2', sendDelayMs: 420, audioPackets: 10 })
  assert.equal(draft, '先别发 现在发')
  assert.equal(submits, 0)
  advance(430)
  assert.equal(submits, 1)
  ctrl.dispose()
})

test('011B ATVV latched double-click and slow first tap cancel recording and submit clean draft', async t => {
  const timers = new Map()
  let nextId = 1
  let clock = 1000
  const advance = ms => {
    clock += ms
    for (const [id, item] of [...timers.entries()]) {
      if (item.due <= clock) { timers.delete(id); item.fn() }
    }
  }
  const actions = []
  const settings = normalizeSettings({ longPressMs: 450, doubleClickMs: 320 })
  const tracker = createGestureTracker({
    getSettings: () => settings,
    onAction: p => actions.push([p.buttonId, p.action, p.phase, p.firstPressId ?? null]),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
    now: () => clock,
  })
  // Latched ATVV: down1, second down2 while still held (371ms later), then trailing up
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 1000 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 1371 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 1372 })
  assert.deepEqual(actions, [
    ['voice', 'voice.ptt', 'holdStart', null],
    ['voice', 'voice.ptt', 'holdCancel', null],
    ['voice', 'voice.doubleTap', 'double', 1],
  ])
  // Slow first tap (280ms, >=190ms and <450ms) followed by tap2 within 320ms
  actions.length = 0
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 2000 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 2280 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 2430 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 2500 })
  assert.deepEqual(actions, [
    ['voice', 'voice.ptt', 'holdStart', null],
    ['voice', 'voice.ptt', 'holdEnd', null],
    ['voice', 'voice.doubleTap', 'double', 3],
  ])
  // Long hold (>=450ms) commits and does not hijack a later fresh click
  actions.length = 0
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 3000 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 3500 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 3650 })
  tracker.handleKey({ source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 4200 })
  assert.deepEqual(actions, [
    ['voice', 'voice.ptt', 'holdStart', null],
    ['voice', 'voice.ptt', 'holdEnd', null],
    ['voice', 'voice.ptt', 'holdStart', null],
    ['voice', 'voice.ptt', 'holdEnd', null],
  ])
  tracker.dispose()

  // Host + controller end-to-end: slow tap1 (280ms) rolls back late ASR and submits clean draft
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tv-remote-dtap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let finishCalls = 0
  let resolveSlowFinish
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ start: async () => true, send: () => true, summon: () => {}, startMic: () => {}, stopMic: () => {}, updateConfig: () => {}, dispose: async () => {} }),
    senseVoiceFactory: () => ({ getState: () => ({ phase: 'ready', percent: 100 }), inspect: async () => true, prepare: async () => true, cancelPrepare: () => {}, ensureWorker: async () => ({}), transcribePcm16: async () => '', dispose: async () => {} }),
    slidingFactory: () => ({
      totalSamples: 0,
      pushPcm16: () => {},
      finish: () => {
        finishCalls += 1
        return new Promise(r => { resolveSlowFinish = r })
      },
      cancel: () => {},
    }),
  })
  await runtime.start()
  const doc = { querySelector: () => null, querySelectorAll: () => [], hidden: false, hasFocus: () => true }
  let draft = '保留内容'
  let submits = 0
  const ctrl = createRemoteActionController({ ctx: {}, doc, win: null, scheduleSubmit: fn => fn() })
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot: { get draft() { return draft }, draftRev: 0, phase: 'plain' },
    inputActions: {
      captureInsertion: () => ({ start: draft.length, end: draft.length, draftRev: 0 }),
      insertText: (text, span) => { draft = draft.slice(0, span.start) + text + draft.slice(span.end); return true },
      submit: () => { submits += 1 },
    },
  })
  let seq = 0
  const flush = async () => {
    const res = await runtime.handleAction({ action: 'poll', sinceSeq: seq, waitMs: 0 })
    seq = res.seq
    for (const ev of res.events) ctrl.handleServerEvent(ev)
  }
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 1000 })
  await flush()
  assert.equal(ctrl.getState().voice.state, 'idle', 'quick tap must not flash recording HUD immediately')
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 1280 })
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'down', dshForeground: true, ts: 1420 })
  runtime.handleDaemonEvent({ type: 'key', source: 'atvv', atvv: 'search', edge: 'up', dshForeground: true, ts: 1490 })
  await flush()
  assert.equal(finishCalls, 1)
  assert.equal(submits, 1)
  assert.equal(draft, '保留内容')
  resolveSlowFinish('误触噪音')
  await new Promise(r => setImmediate(r))
  await flush()
  assert.equal(draft, '保留内容')
  ctrl.dispose()
  await runtime.dispose()
})

test('back short deletes char/emoji/selection/chip; back long clears draft; mute stops running or clears idle draft', async () => {
  const timers = new Map()
  let nextId = 1
  let clock = 0
  const advance = ms => {
    clock += ms
    for (const [id, item] of [...timers.entries()]) {
      if (item.due <= clock) { timers.delete(id); item.fn() }
    }
  }
  const doc = { querySelector: () => null, querySelectorAll: () => [], hidden: false, hasFocus: () => true }
  let expanded = true
  let running = false
  let cancels = 0
  const ctrl = createRemoteActionController({
    ctx: {
      locale: { t: k => k },
      sidebarRight: { isExpanded: () => expanded, isFullscreen: () => false, toggleExpanded: () => { expanded = !expanded } },
      sessions: {
        binding: id => id === 's1'
          ? { session: { getSnapshot: () => ({ running }), cancel: async () => { cancels += 1; return { ok: true } } } }
          : null,
      },
    },
    doc,
    win: null,
    scheduleSubmit: fn => fn(),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
  })
  // Lexical editor simulation: detectText uses \uFFFC per chip; clipboardText expands @file.js
  let editor = '\uFFFC hi👋'
  let rev = 0
  let sel = { start: editor.length, end: editor.length }
  const inputSnapshot = {
    get draft() { return editor.replace('\uFFFC', '@file.js') },
    get occurrences() { return editor.includes('\uFFFC') ? [{ offset: 0, length: 8 }] : [] },
    get draftRev() { return rev },
    phase: 'plain',
  }
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot,
    inputActions: {
      captureInsertion: () => ({ ...sel, draftRev: rev }),
      insertText: (text, span) => {
        if (span.draftRev !== rev) return false
        editor = editor.slice(0, span.start) + text + editor.slice(span.end)
        rev += 1
        sel = { start: span.start + text.length, end: span.start + text.length }
        return true
      },
      submit: () => {},
    },
  })
  // Sampled event must never delete composer draft
  assert.equal(ctrl.runAction('context.back', { sampled: true, physical: false }), true)
  assert.equal(editor, '\uFFFC hi👋')

  // Short back deletes emoji surrogate pair as one unit without collapsing rightbar
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(editor, '\uFFFC hi')
  assert.equal(expanded, true)
  assert.equal(ctrl.getState().remoteActive, true)

  // Non-collapsed selection deletes exact selected range
  sel = { start: 2, end: 4 }
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(editor, '\uFFFC ')
  assert.equal(ctrl.getState().remoteActive, true)

  // Long press back (Option 2A) clears the entire remaining composer draft including @ chip in one shot
  editor = '\uFFFC abc'
  sel = { start: 2, end: 2 } // mid-text caret still clears whole draft
  assert.equal(ctrl.runAction('context.read', { physical: true, phase: 'long', pressId: 9, buttonId: 'back' }), true)
  assert.equal(editor, '')
  assert.equal(ctrl.runAction('context.read', { physical: true, phase: 'longEnd', pressId: 9, buttonId: 'back' }), true)
  advance(300)
  assert.equal(editor, '')

  // Short back can also delete atomic chip individually, and empty draft exits remote when rightbar closed
  editor = '\uFFFC '
  sel = { start: editor.length, end: editor.length }
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(editor, '\uFFFC')
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(editor, '')
  expanded = false
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(ctrl.getState().remoteActive, false)

  // Short mute cancels running turn while leaving draft intact
  editor = '保留草稿'
  sel = { start: editor.length, end: editor.length }
  running = true
  assert.equal(ctrl.runAction('agent.cancel', { physical: true, phase: 'short' }), true)
  await Promise.resolve()
  assert.equal(cancels, 1)
  assert.equal(editor, '保留草稿')

  // Short mute clears draft and active voice when session is idle
  running = false
  ctrl.handleServerEvent({ type: 'voice', voiceId: 11, state: 'recording', voiceMode: 'mode1' })
  assert.equal(ctrl.runAction('agent.cancel', { physical: true, phase: 'short' }), true)
  assert.equal(cancels, 1)
  assert.equal(editor, '')
  assert.equal(ctrl.getState().voice.state, 'idle')

  // Armed mode2 pendingSend is cancelled by first short back without deleting extra text
  editor = '待发送'
  sel = { start: editor.length, end: editor.length }
  ctrl.handleServerEvent({ type: 'voice', voiceId: 10, state: 'recording', voiceMode: 'mode2' })
  ctrl.handleServerEvent({ type: 'voice', voiceId: 10, state: 'finalizing', voiceMode: 'mode2', sendDelayMs: 420 })
  ctrl.handleServerEvent({ type: 'voice', voiceId: 10, state: 'final', text: '词', voiceMode: 'mode2', releaseAction: 'mode2-delay', sendDelayMs: 420 })
  assert.equal(ctrl.getState().pendingSend, true)
  assert.equal(editor, '待发送 词')
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(ctrl.getState().pendingSend, false)
  assert.equal(editor, '待发送 词')
  assert.equal(ctrl.runAction('context.back', { physical: true, phase: 'short' }), true)
  assert.equal(editor, '待发送 ')
  advance(500)
  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('3-zone macro focus, DSH busyEnter submit sync, /rewind popup and modal trap, and v1->v2 migration', async () => {
  const timers = new Map()
  let nextId = 1
  let clock = 0
  const advance = ms => {
    clock += ms
    for (const [id, item] of [...timers.entries()]) {
      if (item.due <= clock) { timers.delete(id); item.fn() }
    }
  }
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.className = attrs.class || ''
      this.textContent = attrs.text || ''
      this.disabled = Boolean(attrs.disabled)
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.clicks = 0
      this.events = []
      this.scrollTop = 0
      this.clientWidth = rect.width
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    setAttribute(k, v) { this.attrs[k] = String(v) }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        let s = raw.trim()
        if (!s) return false
        const notMatch = s.match(/:not\(\[([^\]=]+)="([^"]+)"\]\)/)
        if (notMatch) {
          if (this.attrs[notMatch[1]] === notMatch[2]) return false
          s = s.replace(notMatch[0], '')
        }
        if (s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[2] !== undefined && this.attrs[m[1]] !== m[2]) return false
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    click() { this.clicks += 1; this.onClick?.() }
    focus() {}
    dispatchEvent(evt) { this.events.push(evt); this.onEvent?.(evt); return true }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const scrollLeft = sidebar.add('div', { 'data-sidebar-scrollport': '' }, { left: 0, top: 40, width: 260, height: 700 })
  const wsRow = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w1', 'aria-expanded': 'true' }, { left: 10, top: 80, width: 240, height: 32 })
  wsRow.onClick = () => wsRow.setAttribute('aria-expanded', wsRow.getAttribute('aria-expanded') === 'true' ? 'false' : 'true')
  const sessActive = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'session:s1', 'aria-selected': 'true' }, { left: 10, top: 120, width: 240, height: 32 })
  const sessOther = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'session:s2', 'aria-selected': 'false' }, { left: 10, top: 160, width: 240, height: 32 })
  const openedSessions = []
  sessOther.onClick = () => openedSessions.push('s2')

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 800 })
  const scroller = mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  scroller.scrollHeight = 1500
  scroller.scrollTop = 600
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  const composerCard = seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })
  const overlayAnchor = composerCard.add('div', { 'data-composer-overlay': '' }, { left: 280, top: 440, width: 640, height: 120 })
  composerCard.add('div', { contenteditable: 'true' }, { left: 296, top: 586, width: 600, height: 60 })
  const modelBtn = composerCard.add('button', {}, { left: 480, top: 676, width: 90, height: 32 })

  const rightbar = frame.add('div', { 'data-rightbar-col': '' }, { left: 960, top: 0, width: 320, height: 800 })
  const pane = rightbar.add('div', { 'data-dockkit-pane': '' }, { left: 960, top: 0, width: 320, height: 40 })
  const rightTab1 = pane.add('button', { 'data-dockkit-tab': 'tab1', 'aria-selected': 'true' }, { left: 970, top: 6, width: 90, height: 28 })
  const rightTab2 = pane.add('button', { 'data-dockkit-tab': 'tab2', 'aria-selected': 'false' }, { left: 1070, top: 6, width: 90, height: 28 })
  const rightBody = rightbar.add('div', { 'data-sidebar-right-tab': 'tab1' }, { left: 960, top: 40, width: 320, height: 760 })
  rightBody.scrollHeight = 1200
  rightBody.scrollTop = 200

  let draft = ''
  let rev = 0
  let running = true
  let busyEnter = 'steer'
  let activeRightTab = 'tab1'
  const shellSubmits = []
  const legacySubmits = []
  const inputSnapshot = { get draft() { return draft }, get draftRev() { return rev }, phase: 'plain' }

  // Mock commandUi popup for /rewind + confirmation modal
  let popupListeners = new Set()
  let popupState = { open: false, command: null, status: 'pending', options: [], active: 0, confirming: null }
  let rewindModal = null
  let confirmBtn = null
  let cancelBtn = null
  const emitPopup = next => {
    popupState = { ...popupState, ...next }
    for (const fn of popupListeners) fn()
  }
  const adjudicated = []
  const commandPopup = {
    state: {
      getSnapshot: () => popupState,
      subscribe: fn => { popupListeners.add(fn); return () => popupListeners.delete(fn) },
    },
    move(dir) {
      const len = popupState.options.length
      if (!len) return
      const active = (popupState.active + dir + len) % len
      emitPopup({ active })
      optionEls.forEach((el, i) => el.setAttribute('aria-selected', i === active ? 'true' : 'false'))
    },
    highlight(i) { emitPopup({ active: i }) },
    select() {
      emitPopup({ open: false, command: null })
      overlayAnchor.children = []
      rewindModal = body.add('div', { role: 'dialog', 'aria-modal': 'true' }, { left: 400, top: 200, width: 480, height: 240 })
      cancelBtn = rewindModal.add('button', { class: 'my-dsh-rewind-button', text: '取消' }, { left: 640, top: 380, width: 80, height: 32 })
      confirmBtn = rewindModal.add('button', { class: 'my-dsh-rewind-button my-dsh-rewind-button--primary', text: '确认撤回', disabled: true }, { left: 740, top: 380, width: 96, height: 32 })
      confirmBtn.onClick = () => {
        rewindModal.isConnected = confirmBtn.isConnected = cancelBtn.isConnected = false
        body.children = body.children.filter(c => c !== rewindModal)
        rewindModal = null
      }
    },
    dismiss() { emitPopup({ open: false, command: null }); overlayAnchor.children = [] },
  }
  let optionEls = []
  const openRewindPicker = () => {
    const lb = overlayAnchor.add('div', { role: 'listbox' }, { left: 290, top: 450, width: 400, height: 100 })
    optionEls = [
      lb.add('div', { role: 'option', 'aria-selected': 'true', text: 'msg 1' }, { left: 296, top: 456, width: 380, height: 36 }),
      lb.add('div', { role: 'option', 'aria-selected': 'false', text: 'msg 2' }, { left: 296, top: 496, width: 380, height: 36 }),
    ]
    emitPopup({ open: true, command: 'my-dsh-rewind-picker', status: 'ready', options: [{ id: '1' }, { id: '2' }], active: 0 })
  }

  const actx = {
    get: name => name === 'conversation'
      ? { input: { for: () => ({ submit: (mode, source) => shellSubmits.push([mode, source, draft]) }) } }
      : null,
  }
  const services = {
    configForms: { get: ns => ns === 'ui-conversation' ? { getSnapshot: () => ({ value: { busyEnter } }) } : null },
    commandUi: { popupFor: () => commandPopup },
    inputTriggers: {
      sessionOf: () => ({
        adjudicate: async line => {
          adjudicated.push(line)
          if (line === '/rewind') { openRewindPicker(); return 'handled' }
          return 'handled'
        },
      }),
    },
  }
  let moCallback = null
  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
    KeyboardEvent: class { constructor(type, init) { this.type = type; this.key = init.key } },
    MutationObserver: class {
      constructor(cb) { moCallback = cb }
      observe() {}
      disconnect() { moCallback = null }
    },
  }
  const ctrl = createRemoteActionController({
    ctx: {
      locale: { t: k => k },
      get: name => services[name] ?? null,
      sessions: {
        scope: id => id === 's1' ? actx : null,
        binding: id => id === 's1' ? { session: { getSnapshot: () => ({ running, subagent: null }) } } : null,
      },
      sidebarRight: {
        isExpanded: () => true,
        isFullscreen: () => false,
        active: () => ({ id: activeRightTab }),
        focus: id => {
          activeRightTab = id
          rightTab1.setAttribute('aria-selected', id === 'tab1' ? 'true' : 'false')
          rightTab2.setAttribute('aria-selected', id === 'tab2' ? 'true' : 'false')
        },
      },
    },
    doc, win, scheduleSubmit: fn => fn(),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({
    sessionId: 's1',
    inputSnapshot,
    inputActions: {
      captureInsertion: () => ({ start: draft.length, end: draft.length, draftRev: rev }),
      insertText: (text, span) => {
        draft = draft.slice(0, span.start) + text + draft.slice(span.end)
        rev += 1
        return true
      },
      submit: mode => legacySubmits.push(mode),
    },
  })

  // 1) Voice hold focuses composer; OK during finalizing follows DSH busyEnter ('steer')
  ctrl.handleServerEvent({ type: 'raw-key', key: { edge: 'down', buttonId: 'voice', pressId: 1, dshForeground: true, ts: 0 } })
  ctrl.handleServerEvent({ type: 'voice', voiceId: 1, pressId: 1, buttonId: 'voice', physical: true, state: 'recording', voiceMode: 'mode1' })
  assert.equal(ctrl.getState().focus?.el, composerCard)
  assert.equal(ctrl.getState().focus?.kind, 'composer')
  ctrl.handleServerEvent({ type: 'voice', voiceId: 1, pressId: 1, buttonId: 'voice', physical: true, state: 'finalizing', voiceMode: 'mode1' })
  assert.equal(ctrl.runAction('context.confirm', { physical: true, phase: 'short' }), true)
  assert.deepEqual(shellSubmits, [])
  ctrl.handleServerEvent({ type: 'voice', voiceId: 1, pressId: 1, buttonId: 'voice', physical: true, state: 'final', text: '插话发送', voiceMode: 'mode1', releaseAction: 'draft' })
  assert.deepEqual(shellSubmits, [['steer', 'enter', '插话发送']])
  assert.deepEqual(legacySubmits, [])

  // Double OK uses opposite mode ('queue' when busyEnter is 'steer'), and vice versa
  draft = '相反模式'; rev += 1
  assert.equal(ctrl.runAction('context.confirmDouble', { physical: true, phase: 'double' }), true)
  busyEnter = 'queue'
  assert.equal(ctrl.runAction('context.confirm', { physical: true, phase: 'short' }), true)
  assert.equal(ctrl.runAction('context.confirmDouble', { physical: true, phase: 'double' }), true)
  // Idle session always submits 'queue' even if busyEnter is 'steer'
  running = false
  busyEnter = 'steer'
  assert.equal(ctrl.runAction('context.confirm', { physical: true, phase: 'short' }), true)
  assert.deepEqual(shellSubmits.slice(1), [
    ['queue', 'enter', '相反模式'],
    ['queue', 'enter', '相反模式'],
    ['steer', 'enter', '相反模式'],
    ['queue', 'enter', '相反模式'],
  ])

  // 2) Center zone keeps focus pinned on composerCard and ↑/↓ pages chat scroller (no jump to modelBtn)
  assert.equal(ctrl.getState().focusZone, 'center')
  const beforeScroll = scroller.scrollTop
  assert.equal(ctrl.runAction('context.up'), true)
  assert.ok(scroller.scrollTop < beforeScroll)
  assert.equal(ctrl.getState().focus?.el, composerCard)
  assert.notEqual(ctrl.getState().focus?.el, modelBtn)
  const afterUp = scroller.scrollTop
  assert.equal(ctrl.runAction('context.down'), true)
  assert.ok(scroller.scrollTop > afterUp)
  assert.equal(ctrl.getState().focus?.el, composerCard)

  // 3) ← enters left zone: treeitems only, OK toggles workspace, OK on session opens and returns to center
  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, sessActive)
  assert.equal(ctrl.runAction('context.up'), true)
  assert.equal(ctrl.getState().focus?.el, wsRow)
  assert.equal(ctrl.runAction('context.confirm'), true)
  assert.equal(wsRow.getAttribute('aria-expanded'), 'false')
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focus?.el, sessActive)
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focus?.el, sessOther)
  assert.equal(ctrl.runAction('context.confirm'), true)
  assert.deepEqual(openedSessions, ['s2'])
  assert.equal(ctrl.getState().focusZone, 'center')
  assert.equal(ctrl.getState().focus?.el, composerCard)

  // 4) → enters rightbar: ↑/↓ scrolls rightbar, → cycles tab, ← from tab1 returns to center
  assert.equal(ctrl.runAction('context.right'), true)
  assert.equal(ctrl.getState().focusZone, 'rightbar')
  assert.equal(ctrl.getState().focus?.el, rightTab1)
  const rbBefore = rightBody.scrollTop
  assert.equal(ctrl.runAction('context.down'), true)
  assert.ok(rightBody.scrollTop > rbBefore)
  assert.equal(ctrl.runAction('context.right'), true)
  assert.equal(activeRightTab, 'tab2')
  assert.equal(ctrl.getState().focus?.el, rightTab2)
  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(activeRightTab, 'tab1')
  assert.equal(ctrl.getState().focusZone, 'rightbar')
  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(ctrl.getState().focusZone, 'center')
  assert.equal(ctrl.getState().focus?.el, composerCard)

  // 5) Long mute triggers /rewind -> commandUi popup -> ↓ moves option -> OK opens modal -> primary button enabled gets focus -> OK clicks it
  assert.equal(ctrl.runAction('session.rewind', { physical: true, phase: 'long' }), true)
  await Promise.resolve()
  assert.deepEqual(adjudicated, ['/rewind'])
  advance(40)
  assert.equal(ctrl.getState().focus?.el, optionEls[0])
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(popupState.active, 1)
  assert.equal(ctrl.getState().focus?.el, optionEls[1])
  assert.equal(ctrl.runAction('context.confirm'), true)
  advance(40)
  assert.equal(ctrl.getState().focus?.el, cancelBtn) // confirmBtn still disabled while preview loads
  confirmBtn.disabled = false
  moCallback?.()
  advance(40)
  assert.equal(ctrl.getState().focus?.el, confirmBtn) // promoted to primary button once enabled
  assert.equal(ctrl.runAction('context.confirm'), true)
  assert.equal(confirmBtn.clicks, 1)
  assert.equal(cancelBtn.clicks, 0)
  assert.equal(rewindModal, null)
  advance(40)
  assert.equal(ctrl.getState().focus?.el, composerCard)

  // 6) Verify migrateSettings upgrades unchanged v1/v2 defaults to v3 while keeping overrides
  const v1 = {
    navigationVersion: 1,
    bindings: {
      mute: { mode: 'press', hold: 'none', short: 'agent.cancel', long: 'none', double: 'none', allowBackground: false, repeat: false },
      netflix: { mode: 'press', hold: 'none', short: 'workspace.picker', long: 'session.picker', double: 'none', allowBackground: false, repeat: false },
      dpad_up: { mode: 'press', hold: 'none', short: 'context.up', long: 'context.scrollUp', double: 'context.prevAnchor', allowBackground: false, repeat: true },
      dpad_down: { mode: 'press', hold: 'none', short: 'context.down', long: 'context.scrollDown', double: 'context.nextAnchor', allowBackground: false, repeat: false },
      home: { mode: 'press', hold: 'none', short: 'hud.palette', long: 'app.summon', double: 'chat.scrollBottom', allowBackground: true, repeat: false },
      youtube: { mode: 'press', hold: 'none', short: 'chat.linkPrev', long: 'none', double: 'none', allowBackground: false, repeat: false },
    },
  }
  const v3FromV1 = migrateSettings(v1)
  assert.equal(v3FromV1.navigationVersion, 3)
  assert.equal(v3FromV1.bindings.mute.short, 'agent.cancel')
  assert.equal(v3FromV1.bindings.mute.long, 'session.rewind')
  assert.equal(v3FromV1.bindings.netflix.short, 'workspace.picker')
  assert.equal(v3FromV1.bindings.netflix.long, 'session.undo')
  assert.equal(v3FromV1.bindings.dpad_down.double, 'none')
  assert.equal(v3FromV1.bindings.home.double, 'none')
  assert.equal(v3FromV1.bindings.youtube.short, 'chat.linkPrev')

  const v2Stock = {
    navigationVersion: 2,
    bindings: {
      dpad_up: { mode: 'press', hold: 'none', short: 'context.up', long: 'context.scrollUp', double: 'context.prevAnchor', allowBackground: false, repeat: false },
      dpad_down: { mode: 'press', hold: 'none', short: 'context.down', long: 'context.scrollDown', double: 'context.nextAnchor', allowBackground: false, repeat: false },
      home: { mode: 'press', hold: 'none', short: 'hud.palette', long: 'app.summon', double: 'chat.scrollBottom', allowBackground: true, repeat: false },
      youtube: { mode: 'press', hold: 'none', short: 'chat.linkPrev', long: 'none', double: 'none', allowBackground: false, repeat: false },
    },
  }
  const v3FromV2 = migrateSettings(v2Stock)
  assert.equal(v3FromV2.navigationVersion, 3)
  assert.equal(v3FromV2.bindings.dpad_up.double, 'none')
  assert.equal(v3FromV2.bindings.dpad_down.double, 'none')
  assert.equal(v3FromV2.bindings.home.double, 'none')
  assert.equal(v3FromV2.bindings.youtube.short, 'chat.linkPrev')

  // 7) RemoteHud source contains no floating banner/pill/toast/session drawer
  const clientSrc = await readFile(new URL('./client/index.js', import.meta.url), 'utf8')
  const hudStart = clientSrc.indexOf('function RemoteHud(')
  const hudEnd = clientSrc.indexOf('export function TvRemoteSettings(')
  assert.ok(hudStart >= 0 && hudEnd > hudStart)
  const hudSrc = clientSrc.slice(hudStart, hudEnd)
  assert.doesNotMatch(hudSrc, /tvr-voice-banner|tvr-pill|tvr-toast|renderSessionNav/)
  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('rapid bth-402 dpad_down taps fire immediately with 0ms wait and stay clamped at off-viewport left sidebar bottom', () => {
  const timers = new Map()
  let nextId = 1
  let clock = 0
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    click() { this.onClick?.() }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const scrollLeft = sidebar.add('div', { 'data-sidebar-scrollport': '' }, { left: 0, top: 40, width: 260, height: 700 })
  scrollLeft.scrollHeight = 1100
  const ws1 = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w1', 'aria-expanded': 'true' }, { left: 10, top: 80, width: 240, height: 32 })
  const s1 = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'session:s1', 'aria-selected': 'true' }, { left: 10, top: 120, width: 240, height: 32 })
  const ws2 = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w2', 'aria-expanded': 'true' }, { left: 10, top: 360, width: 240, height: 32 })
  const s2 = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'session:s2', 'aria-selected': 'false' }, { left: 10, top: 420, width: 240, height: 32 })
  const overflowBtn = scrollLeft.add('button', { 'data-row-key': 'overflow:w2', 'aria-expanded': 'false' }, { left: 10, top: 720, width: 240, height: 28 })
  // Scrolled below window.innerHeight = 800
  const sessBottom = scrollLeft.add('div', { role: 'treeitem', 'data-row-key': 'session:s3', 'aria-selected': 'false' }, { left: 10, top: 960, width: 240, height: 32 })

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 800 })
  mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })

  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }
  const ctrl = createRemoteActionController({
    ctx: { locale: { t: k => k }, sidebarRight: { isExpanded: () => false, isFullscreen: () => false } },
    doc, win,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {} })

  const dispatched = []
  const tracker = createGestureTracker({
    getSettings: () => normalizeSettings({}),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, due: clock + ms }); return id },
    clearTimer: id => timers.delete(id),
    now: () => clock,
    onAction: act => {
      dispatched.push([act.action, act.phase])
      ctrl.runAction(act.action, { ...act, physical: true })
    },
  })

  // Enter left sidebar on active session s1
  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, s1)

  // 6 rapid bth-402 down clicks, including a < 45ms ETW batch flush pair at the end
  const pairs = [
    [100, 140], // s1 -> ws2
    [190, 230], // ws2 -> s2
    [280, 320], // s2 -> overflowBtn
    [360, 385], // overflowBtn -> sessBottom (off-viewport y=960)
    [400, 415], // < 45ms after previous down! must NOT be deduped or jump to ws2
    [425, 435], // still clamped at sessBottom
  ]
  for (const [downTs, upTs] of pairs) {
    clock = downTs
    tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x43, edge: 'down', dshForeground: true, ts: downTs })
    clock = upTs
    tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x43, edge: 'up', dshForeground: true, ts: upTs })
  }
  // All 6 fired immediately as short context.down with zero double-click merging or waiting
  assert.deepEqual(dispatched, Array(6).fill(['context.down', 'short']))
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, sessBottom)
  assert.notEqual(ctrl.getState().focus?.el, ws2)
  assert.notEqual(ctrl.getState().focus?.el, ws1)

  // Even explicit context.nextAnchor at bottom row clamps to sessBottom instead of jumping up to ws2
  assert.equal(ctrl.runAction('context.nextAnchor'), true)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, sessBottom)
  assert.ok(overflowBtn.isConnected)

  tracker.dispose()
  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('preprocessSpeechPcm16 removes DC offset, boosts quiet speech idempotently, prevents clipping, and ignores silence', () => {
  // 1) Empty input
  assert.equal(preprocessSpeechPcm16(new Int16Array(0)).length, 0)

  // 2) DC offset + quiet 400Hz tone
  const quietDc = new Int16Array(4800)
  for (let i = 0; i < quietDc.length; i++) {
    quietDc[i] = 4000 + Math.round(1800 * Math.sin((2 * Math.PI * 400 * i) / 16000))
  }
  const origCopy = new Int16Array(quietDc)
  const out = preprocessSpeechPcm16(quietDc)
  assert.deepEqual(quietDc, origCopy, 'must not mutate input')

  // DC offset removed (average of latter half near 0)
  let sum = 0
  let peak = 0
  for (let i = 1600; i < out.length; i++) {
    sum += out[i]
    peak = Math.max(peak, Math.abs(out[i]))
  }
  const mean = sum / (out.length - 1600)
  assert.ok(Math.abs(mean) < 120, `expected DC removed, got mean=${mean}`)
  assert.ok(peak >= 7000 && peak <= 8200, `expected quiet speech boosted cleanly by 4.2x cap, got peak=${peak}`)

  // Medium-quiet speech normalizes to ~0.72 peak and is idempotent on a second pass
  const mid = new Int16Array(3200)
  for (let i = 0; i < mid.length; i++) mid[i] = Math.round(8000 * Math.sin((2 * Math.PI * 400 * i) / 16000))
  const midOut = preprocessSpeechPcm16(mid)
  let midPeak = 0
  for (let i = 1000; i < midOut.length; i++) midPeak = Math.max(midPeak, Math.abs(midOut[i]))
  assert.ok(midPeak >= 21000 && midPeak <= 25000, `expected ~0.72 normalized peak, got ${midPeak}`)
  const second = preprocessSpeechPcm16(midOut)
  let secondPeak = 0
  for (let i = 1000; i < second.length; i++) secondPeak = Math.max(secondPeak, Math.abs(second[i]))
  assert.ok(Math.abs(secondPeak - midPeak) < 1000, `expected idempotent gain, got ${midPeak} -> ${secondPeak}`)

  // 3) Loud tone stays unclipped
  const loud = new Int16Array(1600)
  for (let i = 0; i < loud.length; i++) loud[i] = Math.round(28000 * Math.sin((2 * Math.PI * 400 * i) / 16000))
  const loudOut = preprocessSpeechPcm16(loud)
  for (let i = 0; i < loudOut.length; i++) assert.ok(Math.abs(loudOut[i]) <= 32112)

  // 4) Near-zero silence is NOT boosted
  const silence = new Int16Array(1600).fill(12)
  const silOut = preprocessSpeechPcm16(silence)
  let silPeak = 0
  for (let i = 0; i < silOut.length; i++) silPeak = Math.max(silPeak, Math.abs(silOut[i]))
  assert.ok(silPeak < 100, `expected silence unboosted, got peak=${silPeak}`)
})

test('createSlidingTranscriber default 12s window keeps mid-sentence pauses in one unbroken final pass', async () => {
  const calls = []
  let tickFn = null
  const sliding = createSlidingTranscriber({
    intervalMs: 320,
    setIntervalFn: fn => { tickFn = fn; return 1 },
    clearIntervalFn: () => { tickFn = null },
    transcribePcm16: async (samples, _lang, opts) => {
      calls.push({ len: samples.length, isFinal: Boolean(opts?.isFinal) })
      return opts?.isFinal ? '帮我检查一下登录接口' : '帮我检查'
    },
  })

  // 2.5s speech + 0.65s pause + 1.5s speech = 4.65s (previously chopped prematurely at 2.5s + 0.55s!)
  sliding.pushPcm16(new Int16Array(16000 * 2.5).fill(6000))
  tickFn()
  await new Promise(r => setImmediate(r))
  sliding.pushPcm16(new Int16Array(Math.round(16000 * 0.65)).fill(0))
  tickFn()
  await new Promise(r => setImmediate(r))
  sliding.pushPcm16(new Int16Array(Math.round(16000 * 1.5)).fill(6000))
  const finalText = await sliding.finish()

  assert.equal(finalText, '帮我检查一下登录接口')
  const finals = calls.filter(c => c.isFinal)
  assert.equal(finals.length, 1, 'should decode whole utterance in a single final pass')
  assert.equal(finals[0].len, Math.round(16000 * 4.65))
})

test('STT routing supports deepseek-cloud hybrid preview/fallback and sensevoice-fp32 precision switching', async t => {
  assert.ok(STT_MODES.includes('deepseek-cloud'))
  assert.ok(STT_MODES.includes('sensevoice-fp32'))
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tvr-stt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const calls = []
  let cloudShouldFail = false
  let precision = 'int8'
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    inspectCloud: async () => true,
    cloudTranscribe: async samples => {
      calls.push(['cloud', samples.length])
      if (cloudShouldFail) throw new Error('network down')
      return '云端高精度定稿'
    },
    helperFactory: () => ({ start: async () => true, send: () => true, summon: () => {}, startMic: () => {}, stopMic: () => {}, dispose: async () => {} }),
    senseVoiceFactory: () => ({
      getState: () => ({ phase: 'ready', precision, percent: 100, resource: '', error: '' }),
      inspect: async () => true,
      setPrecision: async p => { precision = p; calls.push(['precision', p]); return true },
      prepare: async () => true,
      cancelPrepare: () => {},
      ensureWorker: async () => ({}),
      transcribePcm16: async (_samples, _lang, opts) => {
        calls.push(['local', precision, Boolean(opts?.isFinal)])
        return opts?.isFinal ? '本地兜底定稿' : '本地实时预览'
      },
      dispose: async () => {},
    }),
  })

  await runtime.start()
  const initStatus = await runtime.handleAction({ action: 'status' })
  assert.equal(initStatus.stt.deepseekAvailable, true)

  // Switch to deepseek-cloud
  await runtime.handleAction({ action: 'saveSettings', settings: { sttMode: 'deepseek-cloud' } })
  const events = []
  const runUtterance = async tsBase => {
    runtime.handleDaemonEvent({ type: 'key', source: 'hid-col02', edge: 'down', page: 0x000C, usage: 0x0221, dshForeground: true, ts: tsBase })
    runtime.handleDaemonEvent({ type: 'audio', format: 'pcm16', b64: Buffer.from(new Int16Array(3200).fill(5000).buffer).toString('base64') })
    await new Promise(r => setTimeout(r, 380))
    runtime.handleDaemonEvent({ type: 'key', source: 'hid-col02', edge: 'up', page: 0x000C, usage: 0x0221, dshForeground: true, ts: tsBase + 380 })
    await new Promise(r => setTimeout(r, 40))
    const poll = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
    events.push(...poll.events)
  }

  // Note: micSource defaults to 'auto', so switch to 'system-mic' to feed pcm16 synchronously without 650ms ATVV wait
  await runtime.handleAction({ action: 'saveSettings', settings: { micSource: 'system-mic' } })
  await runUtterance(1000)
  assert.ok(calls.some(c => c[0] === 'local' && c[2] === false), 'deepseek-cloud should use local model for live partial')
  assert.ok(calls.some(c => c[0] === 'cloud'), 'deepseek-cloud should use cloud for final')
  assert.equal(runtime.buildStatus().lastVoice?.text, '云端高精度定稿')

  // Cloud failure gracefully falls back to local SenseVoice
  cloudShouldFail = true
  calls.length = 0
  await runUtterance(3000)
  assert.ok(calls.some(c => c[0] === 'cloud'))
  assert.ok(calls.some(c => c[0] === 'local' && c[2] === true))
  assert.equal(runtime.buildStatus().lastVoice?.text, '本地兜底定稿')

  // Switch to sensevoice-fp32 triggers setPrecision('fp32')
  calls.length = 0
  await runtime.handleAction({ action: 'saveSettings', settings: { sttMode: 'sensevoice-fp32' } })
  assert.equal(precision, 'fp32')
  assert.ok(calls.some(c => c[0] === 'precision' && c[1] === 'fp32'))

  await runtime.dispose()
})

test('vector remote callout diagram covers all 15 physical keys, updates summaries dynamically, and replaces legacy modal', async () => {
  const covered = CALLOUT_GROUPS.flatMap(g => g.buttons)
  assert.equal(covered.length, 15)
  assert.deepEqual([...new Set(covered)].sort(), [...REMOTE_BUTTON_IDS].sort())

  // Check zh / en parity for all new topbar, callout, short.* keys and every REMOTE_ACTIONS short label
  for (const act of REMOTE_ACTIONS) {
    assert.ok(zh[`tvRemote.short.${act}`], `missing zh short label for ${act}`)
    assert.ok(en[`tvRemote.short.${act}`], `missing en short label for ${act}`)
  }
  for (const key of Object.keys(zh).filter(k => /^tvRemote\.(topbar|callout|short)\./.test(k))) {
    assert.ok(en[key], `missing en key ${key}`)
    assert.deepEqual(en[key].match(/\{\w+\}/g), zh[key].match(/\{\w+\}/g), `placeholder mismatch for ${key}`)
  }

  const tZh = (key, vars) => (zh[key] || key).replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? '')
  const stock = normalizeSettings({})
  const dpadGroup = CALLOUT_GROUPS.find(g => g.id === 'dpad_ud')
  const volGroup = CALLOUT_GROUPS.find(g => g.id === 'vol_ud')
  const muteGroup = CALLOUT_GROUPS.find(g => g.id === 'mute')
  assert.equal(summarizeCallout(dpadGroup, stock, tZh), zh['tvRemote.callout.dpadUdDefault'])
  assert.equal(summarizeCallout(volGroup, stock, tZh), zh['tvRemote.callout.volUdDefault'])
  assert.match(summarizeCallout(muteGroup, stock, tZh), /停止\/清空.*长按撤回/)

  // Customizing bindings or moving voiceButtonId updates callout summaries immediately
  const custom = normalizeSettings({
    voiceButtonId: 'mute',
    bindings: {
      dpad_up: { ...stock.bindings.dpad_up, short: 'session.new' },
      mute: { mode: 'hold', hold: 'voice.ptt', short: 'none', long: 'none', double: 'none', allowBackground: false, repeat: false },
    },
  })
  assert.match(summarizeCallout(dpadGroup, custom, tZh), /↑ 新建对话/)
  assert.equal(summarizeCallout(muteGroup, custom, tZh), zh['tvRemote.callout.voiceSummary'])

  const clientSrc = await readFile(new URL('./client/index.js', import.meta.url), 'utf8')
  const diagramSrc = await readFile(new URL('./client/remote-diagram.js', import.meta.url), 'utf8')
  const settingsCss = await readFile(new URL('./client/settings.css', import.meta.url), 'utf8')
  const hudCss = await readFile(new URL('./client/hud.css', import.meta.url), 'utf8')
  assert.doesNotMatch(clientSrc, /function RemoteConfigModal|function PhysicalReceiver|tvr-mode-cards/)
  assert.match(clientSrc, /function RemoteDiagramModal/)
  assert.match(clientSrc, /tvRemote\.topbar\.openDiagram/)
  assert.match(clientSrc, /RemoteCalloutDiagram/)
  assert.match(diagramSrc, /tvr-remote-svg/)
  assert.match(diagramSrc, /tvr-leader-path/)
  assert.match(diagramSrc, /tvr-popover/)
  assert.doesNotMatch(settingsCss, /--dsw-alias-bg-overlay/)
  assert.doesNotMatch(hudCss, /--dsw-alias-bg-overlay/)
  assert.match(settingsCss, /\.tvr-diagram-modal-surface\s*\{[^}]*color-scheme:\s*dark/s)

  const iconCenters = [
    [148, 94],
    [120, 182], [120, 240], [120, 298], [120, 356],
    [176, 182], [176, 240], [176, 298], [176, 356],
  ]
  for (const g of CALLOUT_GROUPS) {
    const [ax, ay] = g.anchor
    for (const [cx, cy] of iconCenters) {
      assert.ok(Math.hypot(ax - cx, ay - cy) >= 17, `callout ${g.id} anchor [${ax},${ay}] overlaps icon center [${cx},${cy}]`)
    }
  }
  for (const side of ['left', 'right']) {
    const list = CALLOUT_GROUPS.filter(g => g.side === side)
    for (let i = 1; i < list.length; i++) {
      assert.ok(list[i].labelY > list[i - 1].labelY, `${side} labelY not strictly increasing at ${list[i].id}`)
      assert.ok(list[i].anchor[1] > list[i - 1].anchor[1], `${side} anchor[1] not strictly increasing at ${list[i].id}`)
    }
  }
})

test('two-tier sidebar scroll hand-off splits down/up deltas and returns top viewport cleanly', () => {
  const timers = new Map()
  let nextId = 1
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    click() { this.onClick?.() }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const outerPort = sidebar.add('div', { 'data-sidebar-scrollport': '' }, { left: 0, top: 0, width: 260, height: 600 })
  outerPort.scrollHeight = 760
  const listArea = outerPort.add('div', { 'data-sidebar-list-area': '' }, { left: 0, top: 160, width: 260, height: 600 })
  listArea.scrollHeight = 1100
  const sTop = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s0', 'aria-selected': 'false' }, { left: 10, top: 20, width: 240, height: 32 })
  const s1 = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s1', 'aria-selected': 'true' }, { left: 10, top: 220, width: 240, height: 32 })
  const sBottom = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s2', 'aria-selected': 'false' }, { left: 10, top: 860, width: 240, height: 32 })

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 800 })
  mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })

  // Even while listArea temporarily reports overflowY: hidden (DSH @container scroll-state), hand-off must still scroll both tiers
  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: el === listArea ? 'hidden' : 'auto' }),
  }
  const ctrl = createRemoteActionController({
    ctx: { locale: { t: k => k }, sidebarRight: { isExpanded: () => false, isFullscreen: () => false } },
    doc, win,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {} })

  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(ctrl.getState().focus?.el, s1)
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focus?.el, sBottom)
  // needed = (860 + 32) - 600 + 16 = 308 -> outerPort takes 160, listArea takes 148
  assert.equal(outerPort.scrollTop, 160)
  assert.equal(listArea.scrollTop, 148)

  // Step up twice: s2 -> s1 -> s0 (top=20, visTop=160 -> needed = 20 - 160 - 16 = -156)
  // listArea scrolls up 148 -> 0, remaining -8 scrolls outerPort 160 -> 152
  assert.equal(ctrl.runAction('context.up'), true)
  assert.equal(ctrl.runAction('context.up'), true)
  assert.equal(ctrl.getState().focus?.el, sTop)
  assert.equal(listArea.scrollTop, 0)
  assert.equal(outerPort.scrollTop, 152)

  // One more up press at top row restores outer viewport to 0
  assert.equal(ctrl.runAction('context.up'), true)
  assert.equal(outerPort.scrollTop, 0)

  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('workspace.next keeps remoteActive across bridge swap, expands collapsed workspace, and scrolls session into view', () => {
  const timers = new Map()
  let nextId = 1
  const flushTimers = () => {
    const entries = [...timers.entries()]
    timers.clear()
    for (const [, fn] of entries) fn()
  }
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    click() { this.onClick?.() }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const outerPort = sidebar.add('div', { 'data-sidebar-scrollport': '' }, { left: 0, top: 0, width: 260, height: 600 })
  const listArea = outerPort.add('div', { 'data-sidebar-list-area': '' }, { left: 0, top: 40, width: 260, height: 560 })
  listArea.scrollHeight = 1100
  listArea.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w1', 'aria-expanded': 'true' }, { left: 10, top: 48, width: 240, height: 32 })
  const s1Row = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s1', 'aria-selected': 'true' }, { left: 10, top: 82, width: 240, height: 32 })
  const ws2Row = listArea.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w2', 'aria-expanded': 'false' }, { left: 10, top: 680, width: 240, height: 32 })
  let ws2Clicks = 0
  let s3Row = null
  ws2Row.onClick = () => {
    ws2Clicks += 1
    ws2Row.attrs['aria-expanded'] = 'true'
    if (!s3Row) {
      s1Row.attrs['aria-selected'] = 'false'
      s3Row = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s3', 'aria-selected': 'true' }, { left: 10, top: 720, width: 240, height: 32 })
    }
  }

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 800 })
  mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })

  const opened = []
  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }
  const ctrl = createRemoteActionController({
    ctx: {
      locale: { t: k => k },
      sidebarRight: { isExpanded: () => false, isFullscreen: () => false },
      uiWorkspace: { openSession: id => opened.push(id) },
    },
    doc, win,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimer: id => timers.delete(id),
  })
  const sessionsSnapshot = {
    ids: ['s1', 's3'],
    byId: {
      s1: { id: 's1', workspaceId: 'w1', updatedAt: 20 },
      s3: { id: 's3', workspaceId: 'w2', updatedAt: 10 },
    },
  }
  const workspacesSnapshot = {
    items: [
      { workspaceId: 'w1', path: 'D:/ws/a', sessionIds: ['s1'] },
      { workspaceId: 'w2', path: 'D:/ws/b', sessionIds: ['s3'] },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })

  assert.equal(ctrl.runAction('workspace.next'), true)
  assert.deepEqual(opened, ['s3'])
  assert.equal(ctrl.getState().remoteActive, true)
  assert.equal(ws2Clicks, 1)
  assert.equal(ws2Row.getAttribute('aria-expanded'), 'true')

  // Simulate ComposerBridge unmount/mount swap during remote-initiated navigation
  ctrl.clearBridge('s1')
  ctrl.setBridge({ sessionId: 's3', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })
  assert.equal(ctrl.getState().remoteActive, true)

  flushTimers()
  assert.ok(s3Row, 'collapsed workspace should expand and reveal target session')
  assert.ok(listArea.scrollTop > 0, `expected listArea scrolled down to reveal s3, got ${listArea.scrollTop}`)

  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('volume switching follows exact left DOM visual order across workspaces, clamps at edges, and jumps focus ring', () => {
  const timers = new Map()
  let nextId = 1
  const flushTimers = () => {
    const entries = [...timers.entries()]
    timers.clear()
    for (const [, fn] of entries) fn()
  }
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    click() { this.onClick?.() }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const outerPort = sidebar.add('div', { 'data-sidebar-scrollport': '' }, { left: 0, top: 0, width: 260, height: 600 })
  const listArea = outerPort.add('div', { 'data-sidebar-list-area': '' }, { left: 0, top: 40, width: 260, height: 560 })
  listArea.scrollHeight = 1100
  listArea.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w1', 'aria-expanded': 'true' }, { left: 10, top: 48, width: 240, height: 32 })
  // Manual order places s_manual_top ABOVE s_manual_bottom despite older updatedAt
  const rowTop = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s_manual_top', 'aria-selected': 'true' }, { left: 10, top: 82, width: 240, height: 32 })
  const rowBottom = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s_manual_bottom', 'aria-selected': 'false' }, { left: 10, top: 118, width: 240, height: 32 })
  const ws2Row = listArea.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w2', 'aria-expanded': 'false' }, { left: 10, top: 680, width: 240, height: 32 })
  let rowWs2 = null
  ws2Row.onClick = () => {
    ws2Row.attrs['aria-expanded'] = 'true'
    if (!rowWs2) {
      rowWs2 = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s_ws2', 'aria-selected': 'false' }, { left: 10, top: 720, width: 240, height: 32 })
    }
  }

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's_manual_top' }, { left: 260, top: 0, width: 700, height: 800 })
  mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })

  const opened = []
  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }
  const sessionsSnapshot = {
    ids: ['s_manual_bottom', 's_manual_top', 's_ws2'],
    byId: {
      s_manual_top: { id: 's_manual_top', workspaceId: 'w1', updatedAt: 10 },
      s_manual_bottom: { id: 's_manual_bottom', workspaceId: 'w1', updatedAt: 999 },
      s_ws2: { id: 's_ws2', workspaceId: 'w2', updatedAt: 50 },
    },
  }
  const workspacesSnapshot = {
    items: [
      { workspaceId: 'w1', path: 'D:/ws/1', sessionIds: ['s_manual_bottom', 's_manual_top'] },
      { workspaceId: 'w2', path: 'D:/ws/2', sessionIds: ['s_ws2'] },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  const ctrl = createRemoteActionController({
    ctx: {
      locale: { t: k => k },
      sidebarRight: { isExpanded: () => false, isFullscreen: () => false },
      uiWorkspace: {
        openSession: id => {
          opened.push(id)
          ctrl.clearBridge(ctrl.getState()._sid)
          rowTop.attrs['aria-selected'] = id === 's_manual_top' ? 'true' : 'false'
          rowBottom.attrs['aria-selected'] = id === 's_manual_bottom' ? 'true' : 'false'
          if (rowWs2) rowWs2.attrs['aria-selected'] = id === 's_ws2' ? 'true' : 'false'
          ctrl.setBridge({ sessionId: id, inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })
        },
      },
    },
    doc, win,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({ sessionId: 's_manual_top', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })

  // 1) From center zone: session.next picks visual next row (s_manual_bottom) and jumps focus to left row
  assert.equal(ctrl.runAction('session.next'), true)
  flushTimers()
  assert.deepEqual(opened, ['s_manual_bottom'])
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowBottom)

  // 2) Next press crosses smoothly into collapsed workspace w2, expands it, scrolls listArea, and moves focus onto s_ws2
  assert.equal(ctrl.runAction('session.next'), true)
  flushTimers()
  assert.deepEqual(opened, ['s_manual_bottom', 's_ws2'])
  assert.ok(rowWs2)
  assert.equal(ws2Row.getAttribute('aria-expanded'), 'true')
  assert.ok(listArea.scrollTop > 0)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowWs2)

  // 3) At bottom row, session.next clamps cleanly instead of wrapping back to s_manual_top
  assert.equal(ctrl.runAction('session.next'), true)
  flushTimers()
  assert.deepEqual(opened, ['s_manual_bottom', 's_ws2'])
  assert.equal(ctrl.getState().focus?.el, rowWs2)

  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('AI homophone correction validates transcripts conservatively, emits polishing then final, and updates draft seamlessly', async t => {
  // Prompt carries built-in domain terms + custom glossary
  const prompt = buildAsrCorrectionPrompt('alps-dsh, 焦点框')
  assert.match(prompt, /会话/)
  assert.match(prompt, /超框/)
  assert.match(prompt, /alps-dsh, 焦点框/)

  // Valid homophone repairs pass
  assert.equal(sanitizeCorrectedTranscript('切换绘画', '切换会话'), '切换会话')
  assert.equal(sanitizeCorrectedTranscript('很明显超光了', '很明显超框了'), '很明显超框了')
  assert.equal(sanitizeCorrectedTranscript('微微那种饭样的感觉', '微微那种荡漾的感觉'), '微微那种荡漾的感觉')
  assert.equal(sanitizeCorrectedTranscript('打开 alps dsh', '<transcript>打开 alps-dsh</transcript>'), '打开 alps-dsh')

  // Unsafe outputs fall back to raw transcript
  assert.equal(sanitizeCorrectedTranscript('嗯然后我想问一下', '好的，我很乐意帮您解答这个问题！'), '嗯然后我想问一下')
  assert.equal(sanitizeCorrectedTranscript('切换绘画', '切换会话\n另外还可以试试'), '切换绘画')
  assert.equal(sanitizeCorrectedTranscript('切换绘画', '长长长长长长长长长长长长长长'), '切换绘画')
  assert.equal(sanitizeCorrectedTranscript('切换绘画', ''), '切换绘画')

  // Runtime emits polishing -> final, and voice controller replaces draft cleanly
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tvr-polish-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let shouldFail = false
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ updateConfig() {}, startMic() {}, stopMic() {}, dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({ phase: 'ready' }), inspect: async () => true, ensureWorker: async () => ({}), dispose() {} }),
    slidingFactory: () => ({
      totalSamples: 3200,
      pushPcm16() {},
      finish: async () => '帮我切换绘画看看是不是超光了',
      cancel() {},
    }),
    llmCorrect: async raw => {
      if (shouldFail) throw new Error('timeout')
      return raw.replace('绘画', '会话').replace('超光', '超框')
    },
  })
  await runtime.start()
  await runtime.handleAction({ action: 'saveSettings', settings: { aiCorrection: true, customGlossary: 'alps-dsh' } })

  const state = { voice: { state: 'idle', text: '', level: 0, error: '' }, pendingSend: false }
  const drafts = []
  let editorDraft = ''
  let rev = 0
  const bridge = {
    sessionId: 's1',
    inputSnapshot: { draft: '', draftRev: 0, phase: 'plain', occurrences: [], attachmentIds: [] },
    inputActions: {
      captureInsertion: () => ({ draftRev: rev }),
      insertText: (txt, span) => {
        editorDraft = editorDraft.slice(0, span.start) + txt + editorDraft.slice(span.end)
        rev += 1
        bridge.inputSnapshot = { ...bridge.inputSnapshot, draft: editorDraft, draftRev: rev }
        drafts.push(editorDraft)
        return true
      },
    },
  }
  const voice = createVoiceController({
    ctx: {},
    bridge,
    patch: next => Object.assign(state, next),
    getState: () => state,
    showToast() {},
    translate: (_k, fb) => fb,
    doc: { hidden: false, hasFocus: () => true, querySelector: () => null },
    win: { closed: false },
  })

  const runOne = async tsBase => {
    const before = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
    const startSeq = before.seq
    runtime.handleDaemonEvent({ type: 'key', source: 'atvv', edge: 'down', ts: tsBase, dshForeground: true })
    runtime.handleDaemonEvent({ type: 'key', source: 'atvv', edge: 'up', ts: tsBase + 600, dshForeground: true })
    await new Promise(r => setTimeout(r, 30))
    const poll = await runtime.handleAction({ action: 'poll', sinceSeq: startSeq, waitMs: 0 })
    const voiceEvents = poll.events.filter(e => e.type === 'voice')
    for (const ev of voiceEvents) voice.handle(ev)
    return voiceEvents
  }

  const okEvents = await runOne(1000)
  assert.deepEqual(okEvents.map(e => e.state), ['recording', 'finalizing', 'polishing', 'final'])
  assert.equal(okEvents[2].text, '帮我切换绘画看看是不是超光了')
  assert.equal(okEvents[3].text, '帮我切换会话看看是不是超框了')
  assert.deepEqual(drafts, ['帮我切换绘画看看是不是超光了', '帮我切换会话看看是不是超框了'])

  // Failure falls back seamlessly to raw transcript
  shouldFail = true
  editorDraft = ''
  bridge.inputSnapshot = { ...bridge.inputSnapshot, draft: '', draftRev: rev }
  drafts.length = 0
  const fbEvents = await runOne(3000)
  assert.equal(fbEvents.at(-1).state, 'final')
  assert.equal(fbEvents.at(-1).text, '帮我切换绘画看看是不是超光了')
  assert.equal(editorDraft, '帮我切换绘画看看是不是超光了')

  voice.dispose()
  await runtime.dispose()
})

test('hud.css uses soft blue rippling recording aura without red border', async () => {
  const hudCss = await readFile(new URL('./client/hud.css', import.meta.url), 'utf8')
  assert.match(hudCss, /@keyframes tvr-record-breathe/)
  assert.match(hudCss, /@keyframes tvr-record-ripple/)
  assert.match(hudCss, /rgba\(96,\s*165,\s*250/)
  assert.doesNotMatch(hudCss, /#ef4444/)
  assert.match(hudCss, /prefers-reduced-motion:\s*reduce/)
})

test('AI correction supports manual DSH model selection, secret-masked custom OpenAI endpoint, and safe fallback', async t => {
  // Route encoding & parsing (including colon-bearing model IDs)
  const colonId = formatDshCorrectionRoute('ollama', 'qwen2.5:7b')
  assert.equal(colonId, 'dsh:ollama:qwen2.5:7b')
  assert.deepEqual(parseAiCorrectionRoute(colonId), { kind: 'dsh', provider: 'ollama', model: 'qwen2.5:7b', id: colonId })
  assert.deepEqual(parseAiCorrectionRoute('openai-chat'), { kind: 'openai-chat', id: 'openai-chat' })
  assert.deepEqual(parseAiCorrectionRoute('auto'), { kind: 'auto', id: 'auto' })
  assert.deepEqual(parseAiCorrectionRoute('dsh:bad'), { kind: 'auto', id: 'auto' })
  assert.deepEqual(parseAiCorrectionRoute('dsh:bad provider:m'), { kind: 'auto', id: 'auto' })

  // Secret masking & persistence across partial updates
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tvr-llm-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = openTvRemoteStore(dir)
  await store.update({ aiCorrectionApiKey: 'sk-secret-123' })
  const masked = sanitizeSettingsForClient(store.getSettings())
  assert.equal(masked.hasAiCorrectionApiKey, true)
  assert.equal(masked.aiCorrectionApiKey, '********')
  await store.update({ aiCorrectionApiKey: '********', customGlossary: 'alps-dsh' })
  assert.equal(store.getSettings().aiCorrectionApiKey, 'sk-secret-123')
  assert.equal(store.getSettings().customGlossary, 'alps-dsh')

  // URL normalization & OpenAI-compatible chat completions corrector
  assert.equal(resolveChatCompletionsUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(resolveChatCompletionsUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(resolveChatCompletionsUrl('http://127.0.0.1:11434/api/chat'), 'http://127.0.0.1:11434/api/chat')
  assert.throws(() => resolveChatCompletionsUrl('file:///etc/passwd'))

  const seenFetch = []
  const repaired = await correctWithOpenAiHttp('切换绘画', {
    url: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    apiKey: 'sk-test',
    customGlossary: '会话',
    fetchImpl: async (url, init) => {
      seenFetch.push({ url, init })
      return new Response(JSON.stringify({
        choices: [{ message: { content: '切换会话' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(repaired, '切换会话')
  assert.equal(seenFetch[0].url, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(seenFetch[0].init.headers.authorization, 'Bearer sk-test')
  assert.equal(JSON.parse(seenFetch[0].init.body).model, 'deepseek-chat')

  // Runtime catalog, explicit DSH route dispatch, custom OpenAI route, and missing explicit model fallback
  const llmCalls = []
  const customCalls = []
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), 'alps-tvr-llm-rt-'))
  t.after(() => rm(runtimeDir, { recursive: true, force: true }))
  const runtime = createTvRemoteRuntime({
    profileContext: { dir: runtimeDir },
    modelController: {
      async catalog() {
        return {
          default: { provider: 'anthropic', model: 'claude-opus-4' },
          routableProviders: ['deepseek', 'anthropic'],
          groups: [
            { id: 'deepseek', label: 'DeepSeek', models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', label: 'Reasoner' }] },
            { id: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-opus-4', label: 'Claude Opus' }] },
            { id: 'disabled-p', label: 'Disabled', models: [{ id: 'hidden-model' }] },
          ],
        }
      },
    },
    llm: {
      async prepareCall(config) {
        llmCalls.push(config)
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: '帮我切换会话' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
  }, {
    startHardware: false,
    helperFactory: () => ({ updateConfig() {}, startMic() {}, stopMic() {}, dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({ phase: 'ready' }), inspect: async () => true, ensureWorker: async () => ({}), dispose() {} }),
    slidingFactory: () => ({
      totalSamples: 3200,
      pushPcm16() {},
      finish: async () => '帮我切换绘画',
      cancel() {},
    }),
    openAiCorrect: async (raw, opts) => {
      customCalls.push({ raw, opts })
      return '自定义纠错结果'
    },
  })

  await runtime.start()
  const status = await runtime.handleAction({ action: 'status' })
  assert.equal(status.llmCatalog.routes.length, 3)
  assert.equal(status.llmCatalog.autoRoute.id, 'dsh:deepseek:deepseek-chat')
  assert.equal(status.llmCatalog.autoRoute.label, 'DeepSeek / DeepSeek Chat')

  const runVoice = async tsBase => {
    const before = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
    runtime.handleDaemonEvent({ type: 'key', source: 'atvv', edge: 'down', ts: tsBase, dshForeground: true })
    runtime.handleDaemonEvent({ type: 'key', source: 'atvv', edge: 'up', ts: tsBase + 600, dshForeground: true })
    await new Promise(r => setTimeout(r, 30))
    const poll = await runtime.handleAction({ action: 'poll', sinceSeq: before.seq, waitMs: 0 })
    return poll.events.filter(e => e.type === 'voice')
  }

  // 1) Explicit DSH route overrides auto-picked deepseek-chat
  await runtime.handleAction({ action: 'saveSettings', settings: { aiCorrection: true, aiCorrectionRoute: 'dsh:anthropic:claude-opus-4' } })
  const dshEvents = await runVoice(1000)
  assert.equal(llmCalls.at(-1).provider, 'anthropic')
  assert.equal(llmCalls.at(-1).model, 'claude-opus-4')
  assert.equal(dshEvents.at(-1).text, '帮我切换会话')

  // 2) Custom OpenAI-compatible route dispatches to openAiCorrect
  await runtime.handleAction({
    action: 'saveSettings',
    settings: {
      aiCorrectionRoute: 'openai-chat',
      aiCorrectionUrl: 'https://example.com/v1/chat/completions',
      aiCorrectionModel: 'my-fast-model',
      aiCorrectionApiKey: 'sk-custom',
    },
  })
  const customEvents = await runVoice(3000)
  assert.equal(customCalls.length, 1)
  assert.equal(customCalls[0].opts.model, 'my-fast-model')
  assert.equal(customCalls[0].opts.apiKey, 'sk-custom')
  assert.equal(customEvents.at(-1).text, '自定义纠错结果')

  // 3) Unavailable explicit DSH model fails safe to raw ASR text without switching models
  const prevLlmCalls = llmCalls.length
  await runtime.handleAction({ action: 'saveSettings', settings: { aiCorrectionRoute: 'dsh:anthropic:removed-model' } })
  const missingEvents = await runVoice(5000)
  assert.equal(llmCalls.length, prevLlmCalls)
  assert.equal(missingEvents.at(-1).text, '帮我切换绘画')

  // refreshLlmModels action returns fresh catalog
  const refreshed = await runtime.handleAction({ action: 'refreshLlmModels' })
  assert.equal(refreshed.llmCatalog.routes.length, 3)

  await runtime.dispose()
})

test('applyHost boots cleanly on a strict Cordis-like Context proxy without pre-injected llm/modelController/deepseekAuth', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alps-tvr-strict-ctx-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const routes = new Map()
  const rootEffects = []
  const deferredInjects = []
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const base = {
    profileContext: { dir },
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec)
          return async () => { routes.delete(spec.path) }
        },
      },
    },
    effect(fn) {
      const dispose = fn()
      rootEffects.push(dispose)
      return dispose
    },
    inject(deps, cb) {
      deferredInjects.push({ deps, cb })
    },
    get() {
      return undefined
    },
  }
  const strictCtx = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'then') return undefined
      if (Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })

  applyHost(strictCtx)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(unhandled.length, 0)
  assert.ok(routes.has(MANAGEMENT_ROUTE))
  assert.equal(deferredInjects.length, 1)
  assert.deepEqual(deferredInjects[0].deps, ['llm', 'modelController'])

  const postStatus = async () => {
    const res = await routes.get(MANAGEMENT_ROUTE).fetch(new Request(`http://127.0.0.1:8080${MANAGEMENT_ROUTE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:8080',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ action: 'status' }),
    }))
    assert.equal(res.status, 200)
    return res.json()
  }

  // Before inject fires: status succeeds with empty catalog and no proxy error
  const before = await postStatus()
  assert.deepEqual(before.llmCatalog.routes, [])
  assert.equal(before.stt.deepseekAvailable, false)

  // Deferred inject fires: catalog populates automatically
  let disposeChild = null
  deferredInjects[0].cb({
    llm: { async prepareCall() { throw new Error('unused') } },
    modelController: {
      async catalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek'],
          groups: [{ id: 'deepseek', label: 'DeepSeek', models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }] }],
        }
      },
    },
    effect(fn) {
      disposeChild = fn()
      return disposeChild
    },
  })
  await new Promise(r => setTimeout(r, 20))
  const after = await postStatus()
  assert.equal(after.llmCatalog.routes.length, 1)
  assert.equal(after.llmCatalog.autoRoute.id, 'dsh:deepseek:deepseek-chat')

  // Child scope disposal clears catalog back to empty
  disposeChild?.()
  await new Promise(r => setTimeout(r, 20))
  const cleared = await postStatus()
  assert.deepEqual(cleared.llmCatalog.routes, [])

  for (const fn of rootEffects) await fn?.()
  assert.equal(unhandled.length, 0)
})

test('reading-area step, 60fps rAF smooth scroll, accelerating hold, reduced-motion fallback, and 250ms hold threshold', () => {
  class MockEl {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this._scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
      this.events = []
    }
    get scrollTop() { return this._scrollTop }
    set scrollTop(v) {
      const max = Math.max(0, (Number(this.scrollHeight) || 0) - (Number(this.clientHeight) || 0))
      this._scrollTop = Math.max(0, Math.min(max, v))
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new MockEl(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
    dispatchEvent(evt) { this.events.push(evt.type); return true }
  }

  let clock = 1000
  let reduced = false
  let rafId = 1
  const rafs = new Map()
  const flushRaf = (frames = 1, stepMs = 16) => {
    for (let i = 0; i < frames; i++) {
      clock += stepMs
      const batch = [...rafs.entries()]
      rafs.clear()
      for (const [, fn] of batch) fn(clock)
    }
  }

  const doc = new MockEl('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const mainConv = body.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 700 })
  const scroller = mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 700 })
  scroller.scrollHeight = 5000
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 500, width: 640, height: 180 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 510, width: 640, height: 150 })

  const win = {
    Element: MockEl,
    Event: class MockEvent { constructor(type) { this.type = type } },
    innerWidth: 1280,
    innerHeight: 800,
    performance: { now: () => clock },
    matchMedia: q => ({ matches: reduced && q.includes('prefers-reduced-motion') }),
    requestAnimationFrame: fn => { const id = rafId++; rafs.set(id, fn); return id },
    cancelAnimationFrame: id => rafs.delete(id),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }

  const ctrl = createRemoteActionController({
    ctx: { locale: { t: k => k }, sidebarRight: { isExpanded: () => false, isFullscreen: () => false } },
    doc, win,
  })
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {} })

  // 1) Reduced motion performs exact synchronous reading-area step: (500 * 0.36) = 180px
  reduced = true
  scroller.scrollTop = 1000
  assert.equal(ctrl.runAction('context.up'), true)
  assert.equal(scroller.scrollTop, 820)
  assert.ok(scroller.events.includes('beforematch'))
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(scroller.scrollTop, 1000)
  assert.equal(rafs.size, 0)

  // 2) Smooth mode: immediate frame-0 kick, multi-tap accumulation, instant direction reversal
  reduced = false
  scroller.scrollTop = 1000
  assert.equal(ctrl.runAction('context.up'), true)
  assert.ok(scroller.scrollTop < 1000 && scroller.scrollTop > 820)
  // Second tap before settling accumulates target to 1000 - 360 = 640
  assert.equal(ctrl.runAction('context.up'), true)
  flushRaf(40, 16)
  assert.equal(scroller.scrollTop, 640)

  // Reversing mid-glide starts immediately from current scrollTop
  assert.equal(ctrl.runAction('context.down'), true)
  flushRaf(2, 16)
  const midDown = scroller.scrollTop
  assert.ok(midDown > 640 && midDown < 820)
  assert.equal(ctrl.runAction('context.up'), true)
  assert.ok(scroller.scrollTop < midDown)
  flushRaf(40, 16)
  assert.ok(Math.abs(scroller.scrollTop - (midDown - 180)) < 0.5)

  // 3) Continuous hold glides via rAF, accelerates over time, and stops immediately on longEnd
  scroller.scrollTop = 4000
  assert.equal(ctrl.runAction('context.scrollUp', { pressId: 9, phase: 'long' }), true)
  assert.equal(scroller.scrollTop, 3986) // immediate 14px nudge
  const earlyStart = scroller.scrollTop
  flushRaf(4, 16)
  const earlyDelta = earlyStart - scroller.scrollTop
  flushRaf(85, 16)
  const lateStart = scroller.scrollTop
  flushRaf(4, 16)
  const lateDelta = lateStart - scroller.scrollTop
  assert.ok(lateDelta > earlyDelta, `expected accelerating glide (${lateDelta} > ${earlyDelta})`)
  assert.equal(ctrl.runAction('context.scrollUp', { pressId: 9, phase: 'longEnd' }), true)
  const stoppedTop = scroller.scrollTop
  flushRaf(10, 16)
  assert.equal(scroller.scrollTop, stoppedTop)

  // 4) Disposing clears active animation frame
  assert.equal(ctrl.runAction('context.down'), true)
  assert.ok(rafs.size > 0)
  ctrl.dispose()
  assert.equal(rafs.size, 0)

  // 5) Gesture tracker uses 250ms holdThreshold for non-sampled continuous scroll keys
  const timers = new Map()
  let tid = 1
  let gClock = 0
  const seen = []
  const tracker = createGestureTracker({
    getSettings: () => normalizeSettings({}),
    setTimer: (fn, ms) => { const id = tid++; timers.set(id, { fn, due: gClock + ms }); return id },
    clearTimer: id => timers.delete(id),
    now: () => gClock,
    onAction: act => seen.push(act),
  })
  const tickTo = target => {
    gClock = target
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.due <= gClock) { timers.delete(id); entry.fn() }
    }
  }
  tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x42, edge: 'down', dshForeground: true, ts: 0 })
  tickTo(249)
  assert.equal(seen.length, 0)
  tickTo(250)
  assert.deepEqual(seen.map(e => [e.action, e.phase, e.elapsedMs]), [['context.scrollUp', 'long', 250]])
  tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x42, edge: 'up', dshForeground: true, ts: 300 })
  assert.equal(seen.at(-1).phase, 'longEnd')
  // Press released before 250ms fires short tap cleanly without long
  seen.length = 0
  gClock = 400
  tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x42, edge: 'down', dshForeground: true, ts: 400 })
  tickTo(550)
  tracker.handleKey({ source: 'bth-402', page: 12, usage: 0x42, edge: 'up', dshForeground: true, ts: 550 })
  assert.deepEqual(seen.map(e => [e.action, e.phase]), [['context.up', 'short']])
  tracker.dispose()
})

test('volume-key session switch jumps focus ring to left row and immediately scrolls new chat on ↑ / ↓', () => {
  const timers = new Map()
  let nextId = 1
  const flushTimers = () => {
    for (let guard = 0; guard < 10 && timers.size > 0; guard++) {
      const batch = [...timers.values()]
      timers.clear()
      for (const fn of batch) fn()
    }
  }
  class El {
    constructor(tagName, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this.scrollTop = 0
      this.clientHeight = rect.height
      this.scrollHeight = rect.height
    }
    add(tag, attrs = {}, rect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new El(tag, attrs, rect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return { ...this.rect } }
  }

  const doc = new El('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const frame = body.add('div', {}, { left: 0, top: 0, width: 1280, height: 800 })
  const sidebar = frame.add('div', { 'data-sidebar-col': '' }, { left: 0, top: 0, width: 260, height: 800 })
  const listArea = sidebar.add('div', { 'data-sidebar-list-area': '' }, { left: 0, top: 40, width: 260, height: 300 })
  listArea.scrollHeight = 800
  listArea.add('div', { role: 'treeitem', 'data-row-key': 'workspace:w1', 'aria-expanded': 'true' }, { left: 10, top: 50, width: 240, height: 32 })
  const rowS1 = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s1', 'aria-selected': 'true' }, { left: 10, top: 86, width: 240, height: 32 })
  const rowS2 = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s2', 'aria-selected': 'false' }, { left: 10, top: 122, width: 240, height: 32 })
  const rowS3 = listArea.add('div', { role: 'treeitem', 'data-row-key': 'session:s3', 'aria-selected': 'false' }, { left: 10, top: 345, width: 240, height: 32 })

  const center = frame.add('div', { 'data-global-panel': '' }, { left: 260, top: 0, width: 700, height: 800 })
  const mainConv = center.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 800 })
  const scroller = mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 600 })
  scroller.scrollHeight = 2000
  scroller.scrollTop = 1000
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 560, width: 640, height: 180 })
  const composerCard = seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 570, width: 640, height: 150 })

  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }
  const sessionsSnapshot = { byId: { s1: { id: 's1', updatedAt: 10 }, s2: { id: 's2', updatedAt: 20 }, s3: { id: 's3', updatedAt: 30 } } }
  const workspacesSnapshot = { items: [{ workspaceId: 'w1', path: 'D:/ws/1', sessionIds: ['s1', 's2', 's3'] }], archivedSessionIds: [], pinnedSessionIds: [] }
  const opened = []
  let activeSid = 's1'
  const ctrl = createRemoteActionController({
    ctx: {
      locale: { t: k => k },
      sidebarRight: { isExpanded: () => false, isFullscreen: () => false },
      uiWorkspace: {
        openSession: id => {
          opened.push(id)
          activeSid = id
          ctrl.clearBridge()
          mainConv.attrs['data-conversation-session'] = id
          rowS1.attrs['aria-selected'] = id === 's1' ? 'true' : 'false'
          rowS2.attrs['aria-selected'] = id === 's2' ? 'true' : 'false'
          rowS3.attrs['aria-selected'] = id === 's3' ? 'true' : 'false'
          ctrl.setBridge({ sessionId: id, inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })
        },
      },
    },
    doc, win,
    setTimer: (fn) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimer: id => timers.delete(id),
  })
  ctrl.setBridge({ sessionId: activeSid, inputSnapshot: { draft: '', draftRev: 0, phase: 'plain' }, inputActions: {}, sessionsSnapshot, workspacesSnapshot })

  // Volume switch moves highlight to left row, then ↑/↓ directly transitions to center & scrolls chat
  assert.equal(ctrl.runAction('session.next'), true)
  flushTimers()
  assert.deepEqual(opened, ['s2'])
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowS2)

  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focusZone, 'center')
  assert.equal(ctrl.getState().focus?.el, composerCard)
  assert.ok(scroller.scrollTop > 1000)

  const afterDown = scroller.scrollTop
  assert.equal(ctrl.runAction('context.up'), true)
  assert.ok(scroller.scrollTop < afterDown)

  // Volume switch followed by ← keeps left list explicit so ↑/↓ moves across rows (with lookahead)
  assert.equal(ctrl.runAction('session.prev'), true)
  flushTimers()
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowS1)
  assert.equal(ctrl.runAction('context.left'), true)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowS1)
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().focus?.el, rowS2)
  assert.equal(ctrl.runAction('context.down'), true)
  assert.equal(ctrl.getState().focus?.el, rowS3)
  assert.ok(listArea.scrollTop > 0)

  ctrl.dispose()
  assert.equal(timers.size, 0)
})

test('Home and empty-draft double-OK toggle latest AI reply start ↔ bottom; prevAnchor/nextAnchor walk turns', () => {
  class ChatEl {
    constructor(tagName, attrs = {}, docRect = { left: 0, top: 0, width: 0, height: 0 }, parent = null) {
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.docRect = { left: docRect.left, top: docRect.top, width: docRect.width, height: docRect.height }
      this.parentElement = parent
      this.children = []
      this.isConnected = true
      this._scrollTop = 0
      this.clientHeight = docRect.height
      this.scrollHeight = docRect.height
    }
    get scrollTop() { return this._scrollTop }
    set scrollTop(v) {
      const max = Math.max(0, (Number(this.scrollHeight) || 0) - (Number(this.clientHeight) || 0))
      this._scrollTop = Math.max(0, Math.min(max, v))
    }
    add(tag, attrs = {}, docRect = { left: 0, top: 0, width: 0, height: 0 }) {
      const el = new ChatEl(tag, attrs, docRect, this)
      this.children.push(el)
      return el
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k) }
    contains(other) {
      let cur = other
      while (cur) { if (cur === this) return true; cur = cur.parentElement }
      return false
    }
    matches(selector) {
      return selector.split(',').some(raw => {
        const s = raw.trim()
        if (!s || s.startsWith('.')) return false
        const tagMatch = s.match(/^([a-z0-9]+|\*)/i)
        if (tagMatch && tagMatch[1] !== '*' && tagMatch[1].toUpperCase() !== this.tagName) return false
        for (const m of s.matchAll(/\[([\w-]+)(?:(\^?)="([^"]*)")?\]/g)) {
          if (!this.hasAttribute(m[1])) return false
          if (m[3] !== undefined) {
            const val = this.attrs[m[1]]
            if (m[2] === '^' ? !val.startsWith(m[3]) : val !== m[3]) return false
          }
        }
        return true
      })
    }
    closest(selector) {
      let cur = this
      while (cur) { if (cur.matches?.(selector)) return cur; cur = cur.parentElement }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(selector)) out.push(ch)
          walk(ch)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() {
      const scroller = this.closest('[data-conversation-scroll]')
      const shift = scroller && scroller !== this ? scroller.scrollTop : 0
      const top = this.docRect.top - shift
      return { left: this.docRect.left, top, width: this.docRect.width, height: this.docRect.height,
        right: this.docRect.left + this.docRect.width, bottom: top + this.docRect.height }
    }
  }

  const doc = new ChatEl('document', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.hidden = false
  doc.hasFocus = () => true
  const body = doc.add('body', {}, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body = body
  const mainConv = body.add('div', { 'data-conversation-content': '', 'data-conversation-variant': 'main', 'data-conversation-session': 's1' }, { left: 260, top: 0, width: 700, height: 500 })
  const scroller = mainConv.add('div', { 'data-conversation-scroll': '' }, { left: 260, top: 0, width: 700, height: 500 })
  scroller.scrollHeight = 2400
  scroller.scrollTop = 1900 // maxScroll
  const flow = scroller.add('div', { 'data-chat-flow': '' }, { left: 260, top: 0, width: 700, height: 2400 })
  // Turn 1: user at 20, reply at 100 (gap 80 <= 180 -> merged anchor 0)
  flow.add('div', { 'data-chat-flow-kind': 'user', 'data-chat-turn': '1' }, { left: 280, top: 20, width: 640, height: 60 })
  flow.add('div', { 'data-chat-flow-kind': 'assistant-step', 'data-chat-turn': '1' }, { left: 280, top: 100, width: 640, height: 700 })
  // Turn 2: user at 900, tall expanded turn-process at 980, reply at 1380 (gap 480 > 180 -> anchors 880 and 1360)
  flow.add('div', { 'data-chat-flow-kind': 'user', 'data-chat-turn': '2' }, { left: 280, top: 900, width: 640, height: 60 })
  flow.add('div', { 'data-chat-flow-kind': 'turn-process', 'data-chat-turn': '2' }, { left: 280, top: 980, width: 640, height: 380 })
  flow.add('div', { 'data-chat-flow-kind': 'assistant-step', 'data-chat-turn': '2' }, { left: 280, top: 1380, width: 640, height: 950 })
  const seat = mainConv.add('div', { 'data-composer-seat': '' }, { left: 280, top: 480, width: 640, height: 120 })
  seat.add('div', { 'data-composer-card': '' }, { left: 280, top: 490, width: 640, height: 100 })

  const win = {
    innerWidth: 1280, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto' }),
  }
  const submits = []
  let draft = ''
  const ctrl = createRemoteActionController({
    ctx: { locale: { t: k => k }, sidebarRight: { isExpanded: () => false, isFullscreen: () => false } },
    doc, win,
  })
  const inputActions = { submit: mode => { submits.push(mode); return { status: 'submitted' } } }
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft, draftRev: 1, phase: 'plain' }, inputActions })

  // Home toggles latest AI reply start (1360) <-> bottom (1900)
  assert.equal(ctrl.runAction('hud.palette'), true)
  assert.equal(scroller.scrollTop, 1360)
  assert.equal(ctrl.runAction('hud.palette'), true)
  assert.equal(scroller.scrollTop, 1900)

  // Empty-draft double-OK toggles the same way
  assert.equal(ctrl.runAction('context.confirmDouble', { physical: true, phase: 'double' }), true)
  assert.equal(scroller.scrollTop, 1360)
  assert.equal(ctrl.runAction('context.confirmDouble', { physical: true, phase: 'double' }), true)
  assert.equal(scroller.scrollTop, 1900)
  assert.deepEqual(submits, [])

  // Non-empty-draft double-OK still submits instead of jumping scroll
  draft = '继续说说'
  ctrl.setBridge({ sessionId: 's1', inputSnapshot: { draft, draftRev: 2, phase: 'plain' }, inputActions })
  assert.equal(ctrl.runAction('context.confirmDouble', { physical: true, phase: 'double' }), true)
  assert.deepEqual(submits, ['queue'])
  assert.equal(scroller.scrollTop, 1900)

  // prevAnchor / nextAnchor step turn-by-turn across 1900 <-> 1360 <-> 880 <-> 0
  assert.equal(ctrl.runAction('context.prevAnchor'), true)
  assert.equal(scroller.scrollTop, 1360)
  assert.equal(ctrl.runAction('context.prevAnchor'), true)
  assert.equal(scroller.scrollTop, 880)
  assert.equal(ctrl.runAction('context.prevAnchor'), true)
  assert.equal(scroller.scrollTop, 0)
  assert.equal(ctrl.runAction('context.nextAnchor'), true)
  assert.equal(scroller.scrollTop, 880)
  assert.equal(ctrl.runAction('context.nextAnchor'), true)
  assert.equal(scroller.scrollTop, 1360)
  assert.equal(ctrl.runAction('context.nextAnchor'), true)
  assert.equal(scroller.scrollTop, 1900)

  ctrl.dispose()
})
