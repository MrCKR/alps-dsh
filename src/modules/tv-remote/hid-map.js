/** Pure HID signature mapping, gesture state machine, and ATVV IMA-ADPCM decoder. */

const CONSUMER_USAGE_MAP = Object.freeze({
  0x0040: 'home',
  0x0041: 'select',
  0x0042: 'dpad_up',
  0x0043: 'dpad_down',
  0x0044: 'dpad_left',
  0x0045: 'dpad_right',
  0x0060: 'input',
  0x0224: 'back',
  0x0223: 'home',
  0x0221: 'voice',
  0x00CF: 'voice',
  0x00E2: 'mute',
  0x00E9: 'vol_up',
  0x00EA: 'vol_down',
  0x0030: 'power',
  0x0032: 'power',
  0x019E: 'power',
  0x0089: 'input',
  0x0189: 'input',
  0x01BB: 'input',
  0x0087: 'input',
  0x0065: 'input',
  0x0077: 'youtube',
  0x0192: 'youtube',
  0x0078: 'netflix',
  0x0194: 'netflix',
})

const BUTTON_PAGE_MAP = Object.freeze({
  0x0001: 'youtube',
  0x0002: 'netflix',
  0x0003: 'input',
})

const VKEY_MAP = Object.freeze({
  0x26: 'dpad_up',
  0x28: 'dpad_down',
  0x25: 'dpad_left',
  0x27: 'dpad_right',
  0x0D: 'select',
  0x08: 'back',
  0x1B: 'back',
  0x24: 'home',
  0x5D: 'input',
  0xA6: 'back',
  0xAC: 'home',
  0xAD: 'mute',
  0xAF: 'vol_up',
  0xAE: 'vol_down',
  0xAA: 'voice',
})

const SYSTEM_USAGE_MAP = Object.freeze({
  0x0081: 'power',
  0x0082: 'power',
  0x0083: 'power',
  0x0041: 'select',
  0x0042: 'dpad_up',
  0x0043: 'dpad_down',
  0x0044: 'dpad_left',
  0x0045: 'dpad_right',
})

function hex4(num) {
  return (Number(num) & 0xFFFF).toString(16).toUpperCase().padStart(4, '0')
}

function hex2(num) {
  return (Number(num) & 0xFF).toString(16).toUpperCase().padStart(2, '0')
}

export function rawKeySignature(evt) {
  if (!evt || typeof evt !== 'object') return ''
  if (typeof evt.customSig === 'string' && evt.customSig) return evt.customSig
  if (evt.source === 'atvv' || evt.atvv === 'search') return 'atvv:search'
  if (evt.source === 'raw-mouse' || Number.isInteger(evt.mouseButton)) {
    return `mouse:btn${evt.mouseButton}`
  }
  if (evt.source === 'hid-col02' || evt.source === 'raw-hid' || evt.source === 'hid-poll' || evt.source === 'bth-etw' || (Number.isInteger(evt.page) && Number.isInteger(evt.usage))) {
    return `hid:0x${hex4(evt.page)}:0x${hex4(evt.usage)}`
  }
  if (evt.source === 'raw-kbd' || Number.isInteger(evt.vkey)) {
    return `vk:0x${hex2(evt.vkey)}`
  }
  return ''
}

export function resolveButtonId(evt, learnedKeys = {}) {
  const sig = rawKeySignature(evt)
  if (sig && learnedKeys && Object.hasOwn(learnedKeys, sig)) {
    return learnedKeys[sig]
  }
  if (sig === 'atvv:search') return 'voice'
  if (sig === 'mouse:btn1') return 'select'
  if (sig === 'mouse:btn2') return 'back'
  if (Number.isInteger(evt?.page) && Number.isInteger(evt?.usage)) {
    const page = evt.page & 0xFFFF
    const usage = evt.usage & 0xFFFF
    if (page === 0x000C && Object.hasOwn(CONSUMER_USAGE_MAP, usage)) {
      return CONSUMER_USAGE_MAP[usage]
    }
    if (page === 0x0009 && Object.hasOwn(BUTTON_PAGE_MAP, usage)) {
      return BUTTON_PAGE_MAP[usage]
    }
    if (page === 0x0001 && Object.hasOwn(SYSTEM_USAGE_MAP, usage)) {
      return SYSTEM_USAGE_MAP[usage]
    }
  }
  if (Number.isInteger(evt?.vkey)) {
    const vk = evt.vkey & 0xFF
    if (Object.hasOwn(VKEY_MAP, vk)) return VKEY_MAP[vk]
  }
  return null
}

const VOICE_HOLD_MIN_MS = 190
const continuous = new Set(['context.scrollUp', 'context.scrollDown', 'context.read'])
const cycling = new Set(['session.repeatPrev', 'session.repeatNext'])
// A sampled report can miss a release. Permit navigation, not decisions,
// microphone activation, submitting a draft or destructive key bindings.
const snapshotActions = new Set([
  'context.up', 'context.down', 'context.left', 'context.right', 'context.back',
  'context.scrollUp', 'context.scrollDown', 'context.prevAnchor', 'context.nextAnchor',
  'context.read', 'context.menu', 'hud.palette', 'workspace.picker', 'session.picker',
  'rightbar.toggle', 'rightbar.tabNext', 'rightbar.tabPrev', 'rightbar.fullscreen',
  'chat.scrollUp', 'chat.scrollDown', 'chat.scrollTop', 'chat.scrollBottom',
])

export function createGestureTracker({
  getSettings, onAction, onRawKey,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = handle => clearTimeout(handle),
  now = () => Date.now(), dedupeWindowMs = 45, repeatDelayMs = 380, repeatIntervalMs = 115,
} = {}) {
  const held = new Map()
  const pending = new Map()
  const lastEdgeAt = new Map()
  let nextId = 0
  let disposed = false

  function dispatch(entry, action, phase, elapsedMs = 0, firstPressId) {
    if (disposed || !action || action === 'none') return
    if (!entry.allowed && action !== 'app.summon') return
    if (entry.sampled && !snapshotActions.has(action)) return
    onAction?.({ buttonId: entry.id, pressId: entry.pressId, firstPressId, action, phase, elapsedMs,
      sampled: entry.sampled, dshForeground: entry.fg, summonIfBackground: !entry.fg && phase !== 'repeat' })
  }

  function repeat(entry, action, delay) {
    entry.timer = setTimer(() => {
      if (held.get(entry.id) !== entry) return
      dispatch(entry, action, 'repeat')
      repeat(entry, action, cycling.has(action) ? 300 : repeatIntervalMs)
    }, delay)
  }

  function startLong(entry) {
    entry.longFired = true
    const action = entry.binding.long
    dispatch(entry, action, 'long', entry.holdThreshold ?? entry.threshold)
    if (cycling.has(action)) repeat(entry, action, 300)
  }

  function finishTap(id, fire) {
    const tap = pending.get(id)
    if (!tap) return
    clearTimer(tap.timer)
    pending.delete(id)
    if (fire && !tap.entry.voice) dispatch(tap.entry, tap.entry.binding.short, 'short', tap.elapsed)
  }

  function release(entry, ts) {
    const { id, binding, voice } = entry
    held.delete(id)
    if (entry.timer != null) clearTimer(entry.timer)
    const elapsed = Math.max(0, ts - entry.ts)
    if (entry.consumed) return
    if (voice) {
      if (!entry.allowed) return
      if (elapsed >= entry.threshold) return dispatch(entry, 'voice.ptt', 'holdEnd', elapsed)
      if (elapsed >= VOICE_HOLD_MIN_MS) {
        dispatch(entry, 'voice.ptt', 'holdEnd', elapsed)
        const timer = setTimer(() => finishTap(id, false), entry.window)
        pending.set(id, { entry, elapsed, ts, timer, committedHold: true })
        return
      }
      dispatch(entry, 'voice.ptt', 'holdCancel', elapsed)
    } else {
      if (!entry.longFired && binding.long !== 'none' && elapsed >= (entry.holdThreshold ?? entry.threshold)) {
        startLong(entry)
        if (entry.timer != null) clearTimer(entry.timer)
      }
      if (entry.longFired) {
        if (continuous.has(binding.long)) dispatch(entry, binding.long, 'longEnd', elapsed)
        return
      }
      if (binding.double === 'none') {
        if (binding.long !== 'none') dispatch(entry, binding.short, 'short', elapsed)
        return
      }
      if (!entry.allowed && binding.double !== 'app.summon' && binding.short !== 'app.summon') return
    }
    const timer = setTimer(() => finishTap(id, true), entry.window)
    pending.set(id, { entry, elapsed, ts, timer })
  }

  function handleKey(evt) {
    if (disposed || !['down', 'up'].includes(evt?.edge)) return null
    const settings = getSettings?.() ?? {}
    const id = resolveButtonId(evt, settings.learnedKeys)
    const ts = Number.isFinite(evt.ts) ? evt.ts : now()
    const fg = evt.dshForeground !== false
    const sampled = evt.source === 'hid-poll'
    const down = evt.edge === 'down'
    const current = held.get(id)
    if (current && (current.sampled !== sampled || (evt.source === 'bth-402') !== (current.source === 'bth-402'))) {
      return { buttonId: id, ignored: 'other-source' }
    }
    const edge = id + ':' + evt.edge
    const previous = lastEdgeAt.get(edge)
    const sameOrdered402Tap = down && !current && evt.source === 'bth-402' && previous?.source === 'bth-402'
    if (id && previous !== undefined && !sameOrdered402Tap && ts >= previous.ts && ts - previous.ts < dedupeWindowMs && (down || !current)) {
      return { buttonId: id, ignored: 'deduped' }
    }
    if (down && current) {
      if (current.voice && evt.source === 'atvv' && current.source === 'atvv') {
        lastEdgeAt.set(edge, { ts, source: evt.source || 'unknown' })
        const pressId = ++nextId
        const consumed = onRawKey?.({ signature: rawKeySignature(evt), buttonId: id, pressId, edge: evt.edge,
          source: evt.source || 'unknown', page: evt.page, usage: evt.usage, vkey: evt.vkey,
          rawHex: evt.rawHex || '', dshForeground: fg, ts })
        if (consumed === true) return null
        const elapsed = Math.max(0, ts - current.ts)
        const entry = { id, binding: current.binding, voice: true, pressId, ts, fg, sampled: false,
          source: evt.source, allowed: fg || current.binding.allowBackground,
          threshold: current.threshold, window: current.window, consumed: true }
        if (elapsed <= current.threshold + current.window) {
          if (current.timer != null) clearTimer(current.timer)
          if (current.allowed && !current.consumed) dispatch(current, 'voice.ptt', 'holdCancel', elapsed)
          held.set(id, entry)
          if (current.allowed && entry.allowed) dispatch(entry, 'voice.doubleTap', 'double', 0, current.pressId)
          return { buttonId: id, dispatched: 'double' }
        }
        release(current, ts)
        held.set(id, entry)
        return { buttonId: id, dispatched: 'up' }
      }
      return { buttonId: id, ignored: 'repeat-down' }
    }
    if (id) lastEdgeAt.set(edge, { ts, source: evt.source || 'unknown' })
    const pressId = down ? ++nextId : current?.pressId
    const consumed = onRawKey?.({ signature: rawKeySignature(evt), buttonId: id, pressId, edge: evt.edge,
      source: evt.source || 'unknown', page: evt.page, usage: evt.usage, vkey: evt.vkey,
      rawHex: evt.rawHex || '', dshForeground: fg, ts })
    if (consumed === true || !id) return null
    if (!down) {
      if (!current) return { buttonId: id, ignored: 'orphan-up' }
      release(current, ts)
      return { buttonId: id, dispatched: 'up' }
    }
    const binding = settings.bindings?.[id]
    if (!binding) return { buttonId: id, ignored: 'unbound' }
    const voice = id === (settings.voiceButtonId ?? 'voice')
    const threshold = settings.longPressMs ?? 450
    const isContinuousScroll = !voice && !sampled && (binding.long === 'context.scrollUp' || binding.long === 'context.scrollDown')
    const entry = { id, binding, voice, pressId, ts, fg, sampled, source: evt.source, allowed: fg || (!sampled && binding.allowBackground),
      threshold, holdThreshold: isContinuousScroll ? Math.min(threshold, 250) : threshold, window: settings.doubleClickMs ?? 320 }
    held.set(id, entry)
    // Different keys are sequential actions, never a chord. Flush the older single first.
    for (const [key, tap] of pending) {
      if (tap.entry.sampled !== sampled || (tap.entry.source === 'bth-402') !== (evt.source === 'bth-402')) finishTap(key, false)
      else if (key !== id || ts < tap.ts || ts - tap.ts > entry.window || tap.entry.voice !== voice) finishTap(key, true)
    }
    const tap = pending.get(id)
    if (tap) {
      finishTap(id, false)
      entry.consumed = true
      if ((tap.entry.allowed && entry.allowed) || (!voice && binding.double === 'app.summon')) {
          dispatch(entry, voice ? 'voice.doubleTap' : binding.double, 'double', 0, tap.entry.pressId)
      }
      return { buttonId: id, dispatched: 'double' }
    }
    if (voice) {
      dispatch(entry, 'voice.ptt', 'holdStart')
    } else if (binding.long !== 'none') {
      entry.timer = setTimer(() => { if (held.get(id) === entry) startLong(entry) }, entry.holdThreshold)
    } else if (binding.double === 'none') {
      dispatch(entry, binding.short, 'short')
      if (entry.allowed && binding.repeat && binding.short !== 'none') repeat(entry, binding.short, repeatDelayMs)
    }
    return { buttonId: id, dispatched: voice ? 'holdStart' : entry.timer != null || binding.double !== 'none' ? 'pending-press' : 'short' }
  }

  // A disconnect is not a user release: never commit a pending tap or recording.
  function releaseAll(source) {
    for (const entry of held.values()) {
      if (source && source !== entry.source) continue
      if (entry.timer != null) clearTimer(entry.timer)
      if (entry.voice && !entry.consumed) dispatch(entry, 'voice.ptt', 'holdCancel')
      if (entry.longFired && continuous.has(entry.binding.long)) dispatch(entry, entry.binding.long, 'longEnd')
      held.delete(entry.id)
    }
    for (const [id, tap] of pending) if (!source || tap.entry.source === source) finishTap(id, false)
    if (!source) lastEdgeAt.clear()
  }
  return { handleKey, releaseAll, cancelSnapshots: () => releaseAll('hid-poll'),
    cancelRemote402: () => releaseAll('bth-402'), dispose() { disposed = true; releaseAll() } }
}

const IMA_INDEX_TABLE = new Int8Array([
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
])

const IMA_STEP_TABLE = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
])

function decodeNibble(nibble, state) {
  const step = IMA_STEP_TABLE[state.stepIndex]
  let diff = step >> 3
  if (nibble & 1) diff += step >> 2
  if (nibble & 2) diff += step >> 1
  if (nibble & 4) diff += step
  if (nibble & 8) state.predictor -= diff
  else state.predictor += diff
  if (state.predictor > 32767) state.predictor = 32767
  else if (state.predictor < -32768) state.predictor = -32768
  state.stepIndex += IMA_INDEX_TABLE[nibble]
  if (state.stepIndex < 0) state.stepIndex = 0
  else if (state.stepIndex > 88) state.stepIndex = 88
  return state.predictor
}

function upsample2x(samples, state) {
  const out = new Int16Array(samples.length * 2)
  let prev = typeof state.lastSample === 'number' ? state.lastSample : samples[0] ?? 0
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i]
    out[i * 2] = (prev + cur) >> 1
    out[i * 2 + 1] = cur
    prev = cur
  }
  state.lastSample = prev
  return out
}

/**
 * Decode a Google ATVV BLE audio notification frame into 16 kHz mono Int16 PCM.
 * Supports both 6-byte-header frames (`[seqHi, seqLo, codecId, predHi, predLo, stepIndex, ...adpcm]`)
 * and raw 20-byte headerless continuation frames.
 */
export function decodeAtvvAdpcm(frameBytes, state = { predictor: 0, stepIndex: 0, codecId: 0x02, lastSample: 0 }) {
  const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes || 0)
  if (bytes.length === 0) return new Int16Array(0)
  let offset = 0
  const pktIdx = state.packetIndex || 0
  const seq = bytes.length >= 2 ? ((bytes[0] << 8) | bytes[1]) : -1
  const nextExpectedSeq = typeof state.lastSeq === 'number' ? ((state.lastSeq + 1) & 0xFFFF) : -1
  const validFirstTag = bytes.length > 2 && (
    bytes[2] === 0x00
    || bytes[2] === 0x01
    || bytes[2] === 0x02
    || (typeof state.streamTag === 'number' ? bytes[2] === state.streamTag : state.explicitCodec === true)
  )
  const isFirstPacketHeader = pktIdx === 0 && bytes.length > 6 && (seq === 0 || seq === 1) && validFirstTag && bytes[5] <= 88
  const isSubsequentHeader = pktIdx > 0
    && state.hasInlineHeader === true
    && bytes.length >= 6
    && bytes[5] <= 88
    && bytes[2] === state.streamTag
    && (seq === nextExpectedSeq || state.expectHeaderNext === true)
  if (isFirstPacketHeader || isSubsequentHeader) {
    if (!state.explicitCodec && (bytes[2] === 0x01 || bytes[2] === 0x02)) {
      state.codecId = bytes[2]
    }
    state.hasInlineHeader = true
    state.lastSeq = seq
    state.streamTag = bytes[2]
    const rawPred = (bytes[3] << 8) | bytes[4]
    state.predictor = rawPred & 0x8000 ? rawPred - 0x10000 : rawPred
    state.stepIndex = Math.max(0, Math.min(88, bytes[5]))
    offset = 6
    state.expectHeaderNext = false
  } else if (bytes[0] === 0xF7 && (bytes.length % 2 === 1)) {
    offset = 1
  } else if (!state.hasInlineHeader && bytes.length === 247 && (bytes[2] === state.streamTag || bytes[2] <= 0x02)) {
    offset = 3
  } else if (pktIdx > 0 && state.hasInlineHeader === true && bytes.length < 20) {
    // Short tail MTU-23 notification (e.g. 7-byte tail of a 247-byte ATVV v1.0 frame) marks end of frame.
    state.expectHeaderNext = true
  }
  state.packetIndex = pktIdx + 1
  const codecId = state.codecId ?? 0x02
  const payloadLen = bytes.length - offset
  if (payloadLen <= 0) return new Int16Array(0)
  const samples = new Int16Array(payloadLen * 2)
  for (let i = 0; i < payloadLen; i++) {
    const b = bytes[offset + i]
    samples[i * 2] = decodeNibble((b >> 4) & 0x0F, state)
    samples[i * 2 + 1] = decodeNibble(b & 0x0F, state)
  }
  return codecId === 0x01 ? upsample2x(samples, state) : samples
}
