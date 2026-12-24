import assert from 'node:assert/strict'
import test from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { DEFAULT_BINDINGS, REMOTE_BUTTON_IDS, REMOTE_ACTIONS, migrateSettings, normalizeSettings } from './contract.js'
import { zh, en } from './client/locales.js'
import { createGestureTracker } from './hid-map.js'
import { createRemoteActionController } from './client/actions.js'
import { nextVoicePreview, renderVoicePreview } from './client/voice-preview.js'
import { createTvRemoteRuntime } from './host.js'
import { pairedInventory } from './paired.js'

function identity(address, connected = true) {
  return ['00001812', 'ab5e0001'].map(service => ({ service, address, connected, revision: '011B',
    name: 'Chromecast Remote', parent: `BTHLE\\DEV_${address}\\instance`, container: '22b7cf03-062b-11f1-8da5-00a0c91e6bf6' }))
}

const remoteA = pairedInventory(identity('000000000001'))[0]
const remoteB = pairedInventory(identity('000000000002', false))[0]

test('shared-radio vendor subscriptions, notifications and actual key presses are separate', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-vendor-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false, helperFactory: () => ({ dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  const send = runtime.handleDaemonEvent
  send({ type: 'device', connected: true })
  send({ type: 'vendor-state', channel: 'ae42', state: 'enabled' })
  send({ type: 'vendor-state', channel: 'bfc5', state: 'denied' })
  send({ type: 'vendor-state', channel: 'other', state: 'enabled' })
  const initial = runtime.buildStatus()
  assert.deepEqual(initial.device.vendorNotify, { ae42: 'enabled', bfc5: 'denied' })
  assert.equal(initial.diagCounters.ae42Packets, 0)
  send({ type: 'ble-notify', char: 'ae42', hex: '42-00' })
  send({ type: 'atvv-ctl', hex: '0B-01-00-02' })
  const after = runtime.buildStatus()
  assert.equal(after.diagCounters.ae42Packets, 1)
  assert.equal(after.diagCounters.bfc5Packets, 0)
  assert.equal(after.diagCounters.decodedKeys, 0)
  assert.ok(after.device.channels.atvv)
  send({ type: 'device', connected: false })
  send({ type: 'vendor-state', channel: 'bfc5', state: 'enabled' })
  assert.deepEqual(runtime.buildStatus().device.vendorNotify, {})
  assert.equal(initial.device.vendorNotify.ae42, 'enabled')
  const poll = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.ok(!poll.events.some(e => e.type === 'action' || e.type === 'raw-key'))
})

test('settings shows live text, input level and final source only for its own current preview', () => {
  let preview = null
  const update = (voiceId, state, fields) => {
    preview = nextVoicePreview(preview, { type: 'voice', voiceId, state, ...fields })
  }
  const render = locale => renderVoicePreview((tag, attrs, ...children) => ({ tag, attrs, children }),
    (key, values) => { assert.ok(locale[key], key); return locale[key].replace(/\{(\w+)\}/g, (_, k) => values[k]) }, preview)
  update(1, 'final', { text: 'older chat' })
  assert.equal(preview, null)
  update(2, 'recording'); update(2, 'level', { level: 0.75 }); update(2, 'partial', { text: '测试' })
  assert.equal(preview.level, 1)
  assert.match(JSON.stringify(render(zh)), /测试/)
  assert.equal(nextVoicePreview(preview, { type: 'voice', state: 'recording', voiceId: 3 }, false), null)
  update(2, 'finalizing'); update(3, 'recording'); update(2, 'final', { text: 'stale' })
  assert.equal(preview.state, 'recording')
  update(3, 'final', { text: '测试一下', mic: 'remote-atvv', audioPackets: 46 })
  assert.match(JSON.stringify(render(zh)), /遥控器麦克风 · 46 个音频包/)
  assert.match(JSON.stringify(render(en)), /测试一下/)
  update(3, 'partial', { text: 'late' })
  assert.equal(preview.text, '测试一下')
  preview = nextVoicePreview(preview, { type: 'input-reset' })
  assert.equal(preview, null)
  for (const state of ['cancelled', 'error', 'unprepared', 'final']) {
    update(4, 'recording'); update(4, state, { audioPackets: 0 })
    assert.doesNotMatch(JSON.stringify(render(zh)), /测试一下/)
  }
})

test('only a verified reconnect missing ATVV response renews the helper once; healthy reconnects and disposal cancel recovery', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-reconnect-'))
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 })
  let starts = 0
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => [{ ...remoteA }],
    helperFactory: () => ({ start: async () => true, restart: async (...args) => { assert.equal(args.length, 0); starts++; return true }, dispose() {} }),
    senseVoiceFactory: () => ({ inspect: async () => false, getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 2 }) })
  await runtime.handleAction({ action: 'selectRemote', id: remoteA.id })
  const send = runtime.handleDaemonEvent
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  const connect = () => send({ type: 'device', connected: true })
  const disconnect = () => send({ type: 'device', connected: false })
  const verify = () => send({ type: 'status', channel: 'atvv', ok: true })
  const respond = () => send({ type: 'atvv-ctl', hex: '0B-01-00-02-03-00-F7-01-00' })
  connect(); verify(); respond()
  assert.equal(runtime.buildStatus().device.channels.atvv, true)
  disconnect()
  send({ type: 'status', channel: 'hid-col02', ok: true })
  send({ type: 'key', source: 'atvv', edge: 'down', atvv: 'search', ts: Date.now() })
  respond()
  assert.equal(runtime.buildStatus().device.connected, false)
  assert.equal(runtime.buildStatus().recording, false)
  assert.equal(runtime.buildStatus().device.channels.atvv, false)
  connect(); send({ type: 'status', channel: 'remote-402', ok: true }); await tick(7000)
  assert.equal(starts, 0)
  verify(); await tick(3000); respond(); await tick(7000)
  assert.equal(starts, 0)
  disconnect(); connect(); verify(); send({ type: 'status', channel: 'remote-402', ok: false })
  assert.equal(runtime.buildStatus().device.channels.atvv, false)
  await tick(5999); assert.equal(starts, 0)
  await tick(1); assert.equal(starts, 1)
  assert.equal(runtime.buildStatus().device.connected, false)
  disconnect(); connect(); verify(); await tick(7000)
  assert.equal(starts, 1)
  await tick(61000); disconnect(); connect(); verify(); disconnect(); await tick(7000)
  assert.equal(starts, 1)
  connect(); verify(); await runtime.dispose(); await tick(7000)
  assert.equal(starts, 1)
})

test('initial ATVV ok:false arms fallback helper renewal and cancels if retry succeeds', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-atvv-init-retry-'))
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2000000 })
  let starts = 0
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => [{ ...remoteA }],
    helperFactory: () => ({ start: async () => true, restart: async () => { starts++; return true }, dispose() {} }),
    senseVoiceFactory: () => ({ inspect: async () => false, getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 2 }) })
  await runtime.handleAction({ action: 'selectRemote', id: remoteA.id })
  const send = runtime.handleDaemonEvent
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  send({ type: 'device', connected: true })
  send({ type: 'status', channel: 'atvv', ok: false })
  await tick(4000)
  assert.equal(starts, 0)
  send({ type: 'atvv-ctl', hex: '0B-01-00-02-03-00-F7-01-00' })
  await tick(3000)
  assert.equal(starts, 0)
  assert.equal(runtime.buildStatus().device.channels.atvv, true)

  send({ type: 'status', channel: 'atvv', ok: false })
  await tick(5999)
  assert.equal(starts, 0)
  await tick(1)
  assert.equal(starts, 1)
})

test('a delayed transcription or error from before sleep cannot populate a newly connected remote session', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-wake-audio-'))
  let finish, onPartial
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ startMic() {}, stopMic() {}, dispose() {} }),
    slidingFactory: opts => {
      onPartial = opts.onPartial
      return { finish: () => new Promise((resolve, reject) => { finish = { resolve, reject } }), cancel() {} }
    },
    senseVoiceFactory: () => ({ inspect: async () => true, ensureWorker: async () => {}, getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  const send = runtime.handleDaemonEvent
  const connect = connected => send({ type: 'device', connected })
  const utterance = ts => {
    send({ type: 'key', source: 'atvv', edge: 'down', ts, dshForeground: true })
    send({ type: 'key', source: 'atvv', edge: 'up', ts: ts + 800, dshForeground: true })
  }
  connect(true)
  for (const [i, result] of ['resolve', 'reject'].entries()) {
    utterance(1000 + i * 2000)
    connect(false); connect(true)
    onPartial('discard stale partial')
    finish[result]('discard stale final')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(runtime.buildStatus().lastVoice, null)
  }
  utterance(6000); finish.resolve('after wake')
  await new Promise(resolve => setImmediate(resolve))
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.deepEqual(events.filter(e => ['partial', 'error', 'final'].includes(e.state)).map(e => e.text), ['after wake'])
})

test('15 physical controls only; upgrade stock bindings once and keep user overrides', () => {
  assert.equal(REMOTE_BUTTON_IDS.length, 15)
  assert.deepEqual(Object.keys(DEFAULT_BINDINGS).sort(), [...REMOTE_BUTTON_IDS].sort())
  for (const action of REMOTE_ACTIONS) for (const locale of [zh, en]) assert.ok(locale[`tvRemote.act.${action}`], action)
  const youtube = { mode: 'press', hold: 'none', short: 'session.picker', long: 'session.new', allowBackground: false, repeat: false }
  const custom = { ...youtube, short: 'chat.linkPrev' }
  const legacy = { voiceButtonId: 'custom_1', bindings: { youtube, home: custom, custom_1: custom },
    language: 'zh', learnedKeys: { a: 'custom_1', b: 'home' } }
  const result = migrateSettings(legacy)
  assert.equal(result.voiceButtonId, 'voice')
  assert.equal(result.bindings.youtube.short, 'session.new')
  assert.equal(result.bindings.youtube.double, 'session.archive')
  assert.equal(result.bindings.home.short, 'chat.linkPrev')
  assert.equal(result.language, 'zh')
  assert.deepEqual(result.learnedKeys, { b: 'home' })
  assert.equal(migrateSettings({ ...legacy, navigationVersion: 1 }).bindings.youtube.short, 'session.picker')
  const reassigned = normalizeSettings({ ...result, voiceButtonId: 'mute' })
  assert.deepEqual(Object.keys(reassigned.bindings).filter(id => reassigned.bindings[id].mode === 'hold'), ['mute'])
})

test('long scroll has a matching stop; disconnect drops single clicks, voice and repeat timers', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seen = []
  const tracker = createGestureTracker({ getSettings: () => normalizeSettings({}), onAction: e => seen.push(e) })
  const key = (usage, edge, ts) => tracker.handleKey({ source: 'raw-hid', page: 12, usage, edge, ts })
  key(0x42, 'down', 1); t.mock.timers.tick(450); key(0x42, 'up', 500)
  assert.deepEqual(seen.map(e => [e.action, e.phase, e.pressId]), [['context.scrollUp', 'long', 1], ['context.scrollUp', 'longEnd', 1]])
  key(0x41, 'down', 600); key(0x41, 'up', 720); tracker.releaseAll()
  t.mock.timers.tick(400)
  assert.equal(seen.length, 2)
  key(0xe9, 'down', 1100); t.mock.timers.tick(450); t.mock.timers.tick(300)
  assert.deepEqual(seen.slice(2).map(e => e.phase), ['long', 'repeat'])
  tracker.releaseAll(); t.mock.timers.tick(1000)
  assert.equal(seen.length, 4)
  key(0x221, 'down', 3000); tracker.releaseAll()
  assert.equal(seen.at(-1).phase, 'holdCancel')
  tracker.dispose()
})

test('key and pointer activity leave remote focus without consuming local input or a delayed remote action', () => {
  const handlers = new Map(), opened = []
  const win = { addEventListener: (key, fn) => handlers.set(key, fn), removeEventListener: key => handlers.delete(key) }
  const ctrl = createRemoteActionController({ ctx: { uiWorkspace: { startSession: id => opened.push(id) } }, doc: null, win })
  const off = ctrl.installDomGuards()
  ctrl.setBridge({ sessionId: 'a' })
  for (const [i, type] of ['keydown', 'pointermove', 'wheel', 'pointerdown', 'blur'].entries()) {
    ctrl.runAction('hud.palette')
    ctrl.handleServerEvent({ type: 'raw-key', key: { edge: 'down', buttonId: 'youtube', pressId: i + 1 } })
    handlers.get(type)({ type, movementY: 2, preventDefault: () => assert.fail('swallowed local input') })
    ctrl.handleServerEvent({ type: 'raw-key', key: { edge: 'up', buttonId: 'youtube', pressId: i + 1 } })
    ctrl.handleServerEvent({ type: 'action', physical: true, buttonId: 'youtube', pressId: i + 1, action: 'session.new', phase: 'short' })
    assert.equal(ctrl.getState().remoteActive, false)
    assert.equal(ctrl.getState().overlayMode, null)
  }
  assert.deepEqual(opened, [])
  off(); ctrl.dispose(); assert.equal(handlers.size, 0)
})

test('host → poll → controller preserves physical gestures and voice ids; no synthetic approvals', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-gesture-'))
  const calls = []
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ updateConfig() {}, startMic() {}, stopMic() {}, dispose() {}, minimize: () => calls.push('minimize') }),
    slidingFactory: () => ({ finish: async () => '第一段', cancel() {} }),
    senseVoiceFactory: () => ({ inspect: async () => true, ensureWorker: async () => {}, getState: () => ({}), dispose() {} }),
  })
  const ctrl = createRemoteActionController({ ctx: {}, doc: null, win: null, scheduleSubmit: fn => fn() })
  t.after(async () => { ctrl.dispose(); await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  const input = { draft: '已有' }
  ctrl.setBridge({ sessionId: 'main', inputSnapshot: input, inputActions: {
    setDraft: value => { input.draft = value }, submit: () => calls.push(input.draft),
  } })
  let seq = 0
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve))
    const poll = await runtime.handleAction({ action: 'poll', sinceSeq: seq, waitMs: 0 })
    seq = poll.seq
    for (const event of poll.events) ctrl.handleServerEvent(event)
    return poll.events
  }
  const key = (edge, ts) => runtime.handleDaemonEvent({ type: 'key', source: 'atvv', edge, ts, dshForeground: true })
  key('down', 100); key('up', 900)
  const events = await flush()
  assert.equal(events.find(e => e.state === 'recording').voiceId, events.find(e => e.state === 'final').voiceId)
  assert.equal(input.draft, '已有 第一段')
  assert.deepEqual(calls, [])
  key('down', 1000); key('up', 1090); key('down', 1200); key('up', 1300)
  await flush()
  assert.deepEqual(calls, ['已有 第一段'])
  await assert.rejects(runtime.handleAction({ action: 'triggerAction', targetAction: 'approval.allow' }), /Unknown/)
  await runtime.handleAction({ action: 'armLearn', buttonId: 'home', defer: true })
  key('down', 1500); key('up', 1900)
  const capture = await flush()
  assert.ok(capture.some(e => e.type === 'learned' && e.deferred))
  assert.ok(!capture.some(e => e.type === 'voice' || e.type === 'action'))
  assert.deepEqual(runtime.buildStatus().settings.learnedKeys, {})
  for (const [edge, ts] of [['down', 2200], ['up', 2800]]) runtime.handleDaemonEvent({ type: 'key', source: 'hid-col02', edge, ts, page: 12, usage: 0x30 })
  assert.equal(calls.at(-1), 'minimize')
})

test('header-only diagnostics do not cause actions; a consumer snapshot can enter navigation without touching voice', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-snapshot-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ startMic: () => assert.fail('snapshot opened microphone'), stopMic() {}, dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  const ctrl = createRemoteActionController({ ctx: {}, doc: null, win: null })
  t.after(async () => { ctrl.dispose(); await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  ctrl.setBridge({ sessionId: 's' })
  runtime.handleDaemonEvent({ type: 'diag-counters', headerOnly: 8, snapshotReads: 0, snapshotIncomplete: 8 })
  const head = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.deepEqual(head.events.map(e => e.type), ['diag'])
  assert.equal(head.events[0].diagCounters.decodedKeys, 0)
  assert.equal(head.events[0].diagCounters.snapshotIncomplete, 8)
  assert.equal(head.events[0].diagCounters.snapshotReads, 0)
  assert.equal(head.events[0].diagCounters.matchedRaw, 0)
  const sample = (usage, ts, edge = 'down') => runtime.handleDaemonEvent({ type: 'key', source: 'hid-poll', edge, page: 12, usage, ts, dshForeground: true })
  sample(0x42, 15)
  runtime.handleDaemonEvent({ type: 'snapshot-cancel' })
  sample(0x221, 110); sample(0x221, 500, 'up')
  sample(0x44, 620); sample(0x44, 710, 'up')
  const poll = await runtime.handleAction({ action: 'poll', sinceSeq: head.seq, waitMs: 0 })
  assert.deepEqual(poll.events.filter(e => e.type === 'action').map(e => [e.action, e.physical]), [['context.left', false]])
  for (const e of poll.events) ctrl.handleServerEvent(e)
  assert.equal(ctrl.getState().focusZone, 'left')
  assert.equal(ctrl.getState().voice.state, 'idle')
})

test('physical button test counts complete same-source pairs only and blocks host shortcuts, learning, and chat actions', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tvr-physical-preview-'))
  const fail = () => assert.fail('preview ran a host shortcut')
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false, helperFactory: () => ({ startMic: fail, summon: fail, minimize: fail, dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = runtime.handleDaemonEvent
  const read = () => runtime.buildStatus()
  const owner = 'aaaaaaaa-0000-4000-b000-000000000001'
  const preview = (mode, id = owner) => runtime.handleAction({ action: 'buttonPreview', mode, owner: id })
  send({ type: 'device', connected: true })
  send({ type: 'status', channel: 'remote-402', ok: true })
  let ts = 100
  function key(usage, edge, stream = 402) {
    send({ type: 'key', source: 'bth-402', stream, page: 12, usage, edge, ts: ts += 100, dshForeground: true })
  }
  key(65, 'down'); key(65, 'up') // pending delayed OK must be cancelled on test entry
  const sinceSeq = (await runtime.handleAction({ action: 'poll', sinceSeq: -1 })).seq
  await preview('start')
  assert.ok(read().testing)
  const stranger = owner.replace(/1$/, '2')
  await assert.rejects(preview('start', stranger))
  await preview('end', stranger)
  await assert.rejects(runtime.handleAction({ action: 'armLearn', buttonId: 'select' }))
  key(65, 'up'); key(65, 'down'); key(65, 'up', 264)
  key(66, 'down'); send({ type: 'remote-402-cancel' }); key(66, 'up')
  assert.deepEqual(read().pairStatus.completed, [])
  assert.equal(read().pairStatus.held, null)
  for (const usage of [66,67,68,69,65,548,547,226,233,234,119,120,414,393,66]) {
    key(usage, 'down'); assert.ok(read().pairStatus.held); key(usage, 'up')
  }
  send({ type: 'key', source: 'atvv', edge: 'down', dshForeground: true, ts: ts += 100 })
  send({ type: 'key', source: 'raw-hid', edge: 'down', page: 12, usage: 0x19e, dshForeground: false, ts: ts += 100 })
  assert.deepEqual([...read().pairStatus.completed].sort(), REMOTE_BUTTON_IDS.filter(v => v !== 'voice').sort())
  assert.equal(read().pairStatus.last, 'dpad_up')
  t.mock.timers.tick(9000); await preview('keep'); t.mock.timers.tick(9000)
  assert.equal(read().testing, true)
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq, waitMs: 0 })
  assert.ok(!events.some(e => ['raw-key','action','voice','learned'].includes(e.type)))
  await preview('end')
  assert.equal(read().testing, false)
  assert.equal(read().pairStatus.completed.length, 14)
  key(68, 'down'); key(68, 'up')
  assert.equal(read().diagCounters.decodedKeys, 2)
  await preview('start'); t.mock.timers.tick(10001)
  assert.equal(read().testing, false)
  await assert.rejects(preview('keep'))
  key(66, 'down'); send({ type: 'device', connected: false }); key(66, 'up')
  assert.deepEqual(read().pairStatus.completed, [])
})

test('fresh pairing evidence ignores stale headers, report duplicates, and partial presses from another input source', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-hid-pairs-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false, helperFactory: () => ({ dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  const send = runtime.handleDaemonEvent
  const status = () => runtime.buildStatus().pairStatus
  const connect = () => {
    send({ type: 'device', connected: true })
    for (const channel of ['raw-input','hid-col02','remote-402']) send({ type: 'status', channel, ok: true })
  }
  connect()
  const counter = n => send({ type: 'diag-counters', remote402Short: n, headerOnly: n })
  counter(8); assert.equal(status().headersOnly, true)
  send({ type: 'device', connected: false }); connect(); counter(8)
  assert.equal(status().headersOnly, false)
  counter(9); assert.equal(status().headersOnly, true)
  await runtime.handleAction({ action: 'buttonPreview', mode: 'start', owner: '00000000-0000-4000-b000-000000000001' })
  counter(9); assert.equal(status().headersOnly, false)
  send({ type: 'status', channel: 'direct-input', ok: true })
  send({ type: 'diag-counters', directReady: 1, directAcquires: 1, directEvents: 0, directReads: 15,
    directHits: 2, directRejected: 0, directErrors: 0, headerOnly: 116, remote402Short: 116, snapshotIncomplete: 3 })
  assert.equal(status().headersOnly, true)
  assert.deepEqual(status().completed, [])
  assert.equal(runtime.buildStatus().diagCounters.directHits, 2)
  assert.equal(runtime.buildStatus().diagCounters.directEvents, 0)
  assert.equal(runtime.buildStatus().diagCounters.directReady, 1)
  const key = (source, edge) => send({type: 'key', page: 12, usage: 66, source, edge})
  key('hid-poll','down'); key('hid-poll','up'); assert.equal(status().last, null)
  assert.equal(status().stateOnly, true)
  assert.deepEqual(status().completed, [])
  key('hid-col02','down'); key('raw-hid','up'); assert.equal(status().last, null)
  key('hid-col02','up'); assert.deepEqual(status().completed, ['dpad_up'])
  assert.ok(!status().stateOnly)
  send({type:'status',channel:'remote-402',ok:false}); assert.equal(status().last, 'dpad_up')
  send({type:'status',channel:'hid-col02',ok:false}); assert.equal(status().last, null)
})

test('safe preview can start before the first Raw Input press and times out an orphaned down without committing it', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-raw-timeout-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false, helperFactory: () => ({ dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = runtime.handleDaemonEvent
  const preview = mode => runtime.handleAction({ action: 'buttonPreview', mode, owner: '00000000-0000-4000-b000-000000000003' })
  const key = (source, usage, edge) => send({ type: 'key', source, page: 12, usage, edge, dshForeground: true })
  send({ type: 'device', connected: true })
  send({ type: 'status', channel: 'raw-input', ok: true })
  await preview('start')
  key('raw-hid', 65, 'down')
  t.mock.timers.tick(7000); await preview('keep'); t.mock.timers.tick(3001)
  assert.equal(runtime.buildStatus().pairStatus.held, null)
  assert.equal(runtime.buildStatus().pairStatus.incomplete, true)
  key('raw-hid', 65, 'up')
  assert.deepEqual(runtime.buildStatus().pairStatus.completed, [])
  send({ type: 'status', channel: 'direct-input', ok: true })
  key('direct-input', 66, 'down'); key('direct-input', 66, 'up')
  assert.deepEqual(runtime.buildStatus().pairStatus.completed, ['dpad_up'])
  await preview('end')
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.ok(!events.some(e => ['action','voice','raw-key'].includes(e.type)))
})

test('DirectInput only takes over on valid input; mixed releases, loss and stale callbacks cannot fire actions', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-di-events-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true, discoverRemotes: async () => [{ ...remoteA }],
    helperFactory: () => ({ start: () => true, dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await runtime.handleAction({ action: 'selectRemote', id: remoteA.id })
  const { seq: sinceSeq } = await runtime.handleAction({ action: 'poll', sinceSeq: -1, waitMs: 0 })
  const event = runtime.handleDaemonEvent
  const status = () => runtime.buildStatus()
  const di = ok => event({ type: 'status', channel: 'direct-input', ok })
  let ts = 0
  const key = (usage, edge, source = 'direct-input', page = 12) => event({ type: 'key', page, usage, edge, source, ts: ts += 100, dshForeground: true })
  event({ type: 'device', connected: true })
  event({ type: 'status', channel: 'hid-col02', ok: true })
  key(68, 'down'); di(true)
  key(68, 'down', 'direct-input', 7); key(0x221, 'down'); key(65, 'up')
  assert.equal(status().diagCounters.decodedKeys, 0)
  assert.equal(status().pairStatus.stream, null)
  key(68, 'down'); key(68, 'up', 'hid-col02')
  assert.equal(status().pairStatus.held, 'dpad_left')
  key(68, 'up'); key(68, 'down', 'raw-hid'); key(68, 'up', 'raw-hid')
  assert.deepEqual(status().pairStatus.completed, ['dpad_left'])
  assert.equal(status().diagCounters.decodedKeys, 1)
  key(65, 'down'); di(false); key(65, 'up'); t.mock.timers.tick(1000)
  assert.deepEqual(status().pairStatus.completed, [])
  di(true); key(65, 'down'); key(65, 'up'); di(false); t.mock.timers.tick(1000)
  key(69, 'down', 'hid-col02'); key(69, 'up', 'hid-col02')
  di(true); key(69, 'down'); key(69, 'up')
  assert.equal(status().pairStatus.stream, 'hid-col02')
  event({ type: 'device', connected: false }); key(68, 'down'); key(68, 'up')
  assert.equal(status().device.connected, false)
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq, waitMs: 0 })
  assert.deepEqual(events.filter(e => e.type === 'action').map(e => e.action), ['context.left', 'context.right'])
  assert.equal(events.filter(e => e.type === 'direct-input-cancel').length, 1)
})

test('paired inventory requires HID and ATVV on the same address, container, revision and parent', () => {
  const a = identity('000000000001')
  const b = identity('000000000002', false)
  assert.deepEqual(pairedInventory([...a, ...b]), pairedInventory([...b, ...a]))
  assert.notEqual(remoteA.id, remoteB.id)
  assert.equal(remoteB.connected, false)
  assert.equal(pairedInventory([a[0], b[1]]).length, 0)
  assert.equal(pairedInventory([...a, a[0]]).length, 0)
  for (const diff of [{ parent: 'other' }, { revision: '0110' }, { container: '' }, { address: 'FFFFFFFFFFFF' }]) {
    assert.deepEqual(pairedInventory([a[0], { ...a[1], ...diff }]), [])
  }
})

test('a physical selection persists without addresses, ignores stale helpers and never falls back to another remote', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tvr-paired-'))
  let found = [remoteA, remoteB], fault = false
  const launched = [], closed = []
  const create = () => createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => {
      if (fault) throw new Error('private system details')
      return found.map(r => ({ ...r }))
    },
    helperFactory: args => ({ start() { launched.push(args); return true }, dispose() { closed.push(args.target.id); args.onExit() } }),
    senseVoiceFactory: () => ({ inspect: async () => false, getState: () => ({}), dispose() {} }),
  })
  let rt = create()
  t.after(async () => { await rt.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const select = id => rt.handleAction({ action: 'selectRemote', id })
  await rt.start()
  assert.equal(launched.length, 0)
  assert.equal(rt.buildStatus().pairedRemotes.length, 2)
  assert.ok(!JSON.stringify(rt.buildStatus()).includes(remoteA.address))
  await assert.rejects(select(remoteA.address), /no longer paired/)
  await assert.rejects(select('c'.repeat(64)), /no longer paired/)
  const first = select(remoteA.id)
  await assert.rejects(select(remoteB.id), /busy/)
  await first
  assert.equal(launched[0].target.id, remoteA.id)
  const a = launched[0].onEvent
  a({ type: 'device', connected: true, mac: remoteA.address }); a({ type: 'status', channel: 'remote-402', ok: true })
  a({ type: 'key', source: 'bth-402', stream: 402, edge: 'down', page: 12, usage: 66, ts: 10 })
  a({ type: 'key', source: 'bth-402', stream: 402, edge: 'up', page: 12, usage: 66, ts: 70 })
  assert.equal(rt.buildStatus().pairStatus.last, null, 'the production helper cannot accept legacy trace inputs')
  assert.equal(rt.buildStatus().device.channels.remote402, false)
  a({ type: 'status', channel: 'direct-input', ok: true })
  a({ type: 'key', source: 'direct-input', edge: 'down', page: 12, usage: 66, ts: 110 })
  a({ type: 'key', source: 'direct-input', edge: 'up', page: 12, usage: 66, ts: 170 })
  assert.equal(rt.buildStatus().pairStatus.last, 'dpad_up')
  await select(remoteB.id)
  assert.deepEqual(closed, [remoteA.id])
  a({ type: 'device', connected: true, mac: remoteA.address })
  a({ type: 'status', channel: 'direct-input', ok: true }); launched[0].onExit()
  assert.equal(rt.buildStatus().device.connected, false)
  assert.equal(rt.buildStatus().device.channels.directInput, false)
  assert.equal(rt.buildStatus().diagCounters.decodedKeys, 0)
  assert.deepEqual(rt.buildStatus().pairStatus.completed, [])
  assert.equal(rt.buildStatus().lastRawKey, null)
  await rt.handleAction({ action: 'saveSettings', settings: { remoteId: remoteA.id, acceptAnyBleRemote: true, language: 'zh' } })
  assert.equal(rt.buildStatus().settings.remoteId, remoteB.id)
  assert.equal(rt.buildStatus().settings.acceptAnyBleRemote, false)
  await rt.dispose(); rt = create(); await rt.start()
  assert.equal(launched.length, 3)
  assert.equal(launched.at(-1).target.id, remoteB.id)
  assert.equal(rt.buildStatus().settings.language, 'zh')
  found = [remoteA]
  await rt.handleAction({ action: 'refreshRemotes' })
  assert.equal(rt.buildStatus().settings.remoteId, remoteB.id)
  assert.equal(launched.length, 3)
  assert.equal(closed.length, 3)
  fault = true
  await assert.rejects(select(remoteA.id), /inventory unavailable/)
  assert.equal(rt.buildStatus().pairingError, true)
  await select('')
  assert.equal(rt.buildStatus().settings.remoteId, '')
  assert.equal(launched.length, 3)
})

test('clearing the selection stops the helper and does not let reconnect or settings reopen it', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tvr-unbound-'))
  let starts = 0, stops = 0, exit, canStart = true
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => [{ ...remoteA }],
    helperFactory: ({ onExit }) => {
      exit = onExit
      return { start() { starts++; return canStart }, restart() { assert.fail('unexpected restart') }, dispose() { stops++; onExit() } }
    },
    senseVoiceFactory: () => ({ inspect: async () => false, getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await runtime.start()
  const select = id => runtime.handleAction({ action: 'selectRemote', id })
  assert.equal(starts, 0)
  await select(remoteA.id)
  const send = runtime.handleDaemonEvent
  send({ type: 'device', connected: true }); send({ type: 'status', channel: 'remote-402', ok: true })
  const unbound = await select('')
  assert.equal(unbound.device.channels.remote402, false)
  send({ type: 'device', connected: true }); exit(); t.mock.timers.tick(12000)
  assert.equal((await runtime.handleAction({ action: 'reconnect' })).device.connected, false)
  assert.equal(starts, 1)
  await select(''); assert.equal(stops, 1)
  canStart = false; await assert.rejects(select(remoteA.id), /Receiver unavailable/)
  assert.equal(runtime.buildStatus().device.connected, false)
  canStart = true; await select(remoteA.id); await select(remoteA.id)
  assert.equal(starts, 3)
  send({ type: 'device', connected: true }); assert.equal(runtime.buildStatus().device.connected, true)
})

test('011B verified 402 direction sequence crosses the host bridge once per physical pair; no actions after disconnect', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-402-directions-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = runtime.handleDaemonEvent
  send({ type: 'device', connected: true })
  send({ type: 'status', channel: 'remote-402', ok: true })
  // Usage/order observed in the 2026-12-23 Windows console. Times synthetic.
  let ts = 100
  for (const usage of [0x42, 0x43, 0x44, 0x45]) {
    for (const edge of ['down', 'up']) {
      send({ type: 'key', source: 'bth-402', stream: 402, page: 12, usage, edge, ts, dshForeground: true })
      const delta = edge === 'down' ? 85 : 500
      t.mock.timers.tick(delta); ts += delta
    }
  }
  assert.deepEqual(runtime.buildStatus().pairStatus.completed, ['dpad_up', 'dpad_down', 'dpad_left', 'dpad_right'])
  send({ type: 'device', connected: false })
  assert.deepEqual(runtime.buildStatus().pairStatus.completed, [])
  send({ type: 'key', source: 'bth-402', stream: 402, page: 12, usage: 0x44, edge: 'down', ts, dshForeground: true })
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.equal(events.filter(e => e.type === 'raw-key').length, 8)
  const actions = events.filter(e => e.type === 'action')
  assert.deepEqual(actions.map(e => e.action), ['context.up', 'context.down', 'context.left', 'context.right'])
  assert.ok(actions.every(e => e.physical && e.dshForeground && e.phase === 'short'))
  assert.equal(runtime.buildStatus().diagCounters.decodedKeys, 4)
})

test('402 is device-bound; incomplete OK cancels and verified arrows pass through the real event bridge', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remote-402-'))
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: false,
    helperFactory: () => ({ dispose() {} }),
    senseVoiceFactory: () => ({ getState: () => ({}), dispose() {} }),
  })
  const ctrl = createRemoteActionController({ ctx: {}, doc: null, win: null })
  t.after(async () => { ctrl.dispose(); await runtime.dispose(); await rm(dir, { recursive: true, force: true }) })
  ctrl.setBridge({ sessionId: 's' })
  const event = runtime.handleDaemonEvent
  const key = (usage, edge, ts) => event({ type: 'key', source: 'bth-402', edge, page: 12, usage, ts, dshForeground: true })
  key(65, 'down', 1)
  assert.equal(runtime.buildStatus().diagCounters.decodedKeys, 0)
  event({ type: 'status', channel: 'remote-402', ok: true })
  key(65, 'down', 200)
  event({ type: 'remote-402-cancel' })
  key(68, 'down', 300); key(68, 'up', 360)
  event({ type: 'diag-counters', remote402Packets: 21, remote402Short: 8, remote402Keys: 2 })
  const { events } = await runtime.handleAction({ action: 'poll', sinceSeq: 0, waitMs: 0 })
  assert.equal(events.find(e => e.type === 'remote-402-cancel').pressId, events.find(e => e.type === 'raw-key').key.pressId)
  assert.deepEqual(events.filter(e => e.type === 'action').map(e => [e.action, e.physical]), [['context.left', true]])
  assert.equal(runtime.buildStatus().diagCounters.remote402Short, 8)
  for (const e of events) ctrl.handleServerEvent(e)
  assert.equal(ctrl.getState().focusZone, 'left')
  event({ type: 'device', connected: false })
  key(68, 'down', 600)
  assert.equal(runtime.buildStatus().diagCounters.decodedKeys, 2)
})
