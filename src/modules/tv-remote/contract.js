/** Shared constants, button/action catalogs, and settings normalization for tvRemote. */

export const MANAGEMENT_ROUTE = '/api/alps-dsh/tv-remote'
export const EVENTS_ROUTE = '/api/alps-dsh/tv-remote/events'
export const MODULE_DIR_NAME = 'tv-remote'

export const REMOTE_MODELS = Object.freeze([
  Object.freeze({ id: 'chromecast-google-tv', vid: '18d1', pid: '9450' }),
])

export const REMOTE_MODEL_IDS = Object.freeze(REMOTE_MODELS.map(m => m.id))

export const STT_MODES = Object.freeze(['sensevoice-local', 'sensevoice-fp32', 'deepseek-cloud', 'openai-http'])

export function formatDshCorrectionRoute(provider, model) {
  return `dsh:${provider}:${model}`
}

export function parseAiCorrectionRoute(value) {
  if (value === 'openai-chat') return { kind: 'openai-chat', id: 'openai-chat' }
  if (typeof value === 'string' && value.startsWith('dsh:') && !value.includes('\0')) {
    const body = value.slice(4)
    const sep = body.indexOf(':')
    if (sep > 0 && sep <= 64) {
      const provider = body.slice(0, sep).trim()
      const model = body.slice(sep + 1).trim()
      if (provider && !/\s/.test(provider) && model && model.length <= 160) {
        return { kind: 'dsh', provider, model, id: `dsh:${provider}:${model}` }
      }
    }
  }
  return { kind: 'auto', id: 'auto' }
}

export const REMOTE_BUTTONS = Object.freeze([
  { id: 'voice', defaultHint: '语音黑键' },
  { id: 'dpad_up', defaultHint: '方向上' },
  { id: 'dpad_down', defaultHint: '方向下' },
  { id: 'dpad_left', defaultHint: '方向左' },
  { id: 'dpad_right', defaultHint: '方向右' },
  { id: 'select', defaultHint: '确认 (OK)' },
  { id: 'back', defaultHint: '返回 (←)' },
  { id: 'home', defaultHint: '主页 (Home)' },
  { id: 'youtube', defaultHint: 'YouTube' },
  { id: 'netflix', defaultHint: 'Netflix' },
  { id: 'vol_up', defaultHint: '音量 +' },
  { id: 'vol_down', defaultHint: '音量 -' },
  { id: 'mute', defaultHint: '静音' },
  { id: 'input', defaultHint: '输入源' },
  { id: 'power', defaultHint: '电源' },
])

export const REMOTE_BUTTON_IDS = Object.freeze(REMOTE_BUTTONS.map(b => b.id))

export const REMOTE_ACTIONS = Object.freeze([
  'none',
  'voice.ptt',
  'app.summon',
  'app.minimize',
  'context.prevAnchor',
  'context.nextAnchor',
  'context.scrollUp',
  'context.scrollDown',
  'context.confirmDouble',
  'context.menu',
  'context.read',
  'context.up',
  'context.down',
  'context.left',
  'context.right',
  'context.confirm',
  'context.back',
  'question.prev',
  'question.next',
  'question.toggle',
  'question.skip',
  'session.prev',
  'session.next',
  'session.picker',
  'session.new',
  'session.newInWorkspace',
  'session.repeatPrev',
  'session.repeatNext',
  'session.archive',
  'workspace.picker',
  'workspace.prev',
  'workspace.next',
  'chat.linkPrev',
  'chat.linkNext',
  'chat.linkOpen',
  'chat.toggleLinkMode',
  'chat.scrollUp',
  'chat.scrollDown',
  'chat.scrollTop',
  'chat.scrollBottom',
  'rightbar.toggle',
  'rightbar.open',
  'rightbar.close',
  'rightbar.fullscreen',
  'rightbar.tabPrev',
  'rightbar.tabNext',
  'hud.palette',
  'agent.cancel',
  'input.clear',
  'session.rewind',
  'session.undo',
  'input.submit',
])

export const REMOTE_ACTION_SET = new Set(REMOTE_ACTIONS)

// Prior versions persisted a full copy even when the user only changed ASR.
// Compare whole bindings on disk once, never infer defaults on a UI save.
const OLD_BINDINGS = Object.freeze({
  voice: Object.freeze({ mode: 'hold', hold: 'voice.ptt', short: 'none', long: 'none', double: 'none', allowBackground: true, repeat: false }),
  dpad_up: Object.freeze({ mode: 'press', hold: 'none', short: 'context.up', long: 'none', double: 'none', allowBackground: false, repeat: true }),
  dpad_down: Object.freeze({ mode: 'press', hold: 'none', short: 'context.down', long: 'none', double: 'none', allowBackground: false, repeat: true }),
  dpad_left: Object.freeze({ mode: 'press', hold: 'none', short: 'context.left', long: 'none', double: 'none', allowBackground: false, repeat: false }),
  dpad_right: Object.freeze({ mode: 'press', hold: 'none', short: 'context.right', long: 'none', double: 'none', allowBackground: false, repeat: false }),
  select: Object.freeze({ mode: 'press', hold: 'none', short: 'context.confirm', long: 'chat.linkOpen', double: 'none', allowBackground: false, repeat: false }),
  back: Object.freeze({ mode: 'press', hold: 'none', short: 'context.back', long: 'rightbar.close', double: 'none', allowBackground: false, repeat: false }),
  home: Object.freeze({ mode: 'press', hold: 'none', short: 'hud.palette', long: 'app.summon', double: 'none', allowBackground: true, repeat: false }),
  youtube: Object.freeze({ mode: 'press', hold: 'none', short: 'session.picker', long: 'session.new', double: 'none', allowBackground: false, repeat: false }),
  netflix: Object.freeze({ mode: 'press', hold: 'none', short: 'rightbar.toggle', long: 'rightbar.fullscreen', double: 'none', allowBackground: false, repeat: false }),
  vol_up: Object.freeze({ mode: 'press', hold: 'none', short: 'session.prev', long: 'workspace.prev', double: 'none', allowBackground: false, repeat: false }),
  vol_down: Object.freeze({ mode: 'press', hold: 'none', short: 'session.next', long: 'workspace.next', double: 'none', allowBackground: false, repeat: false }),
  mute: Object.freeze({ mode: 'press', hold: 'none', short: 'agent.cancel', long: 'chat.toggleLinkMode', double: 'none', allowBackground: false, repeat: false }),
  input: Object.freeze({ mode: 'press', hold: 'none', short: 'chat.linkNext', long: 'rightbar.tabNext', double: 'none', allowBackground: false, repeat: false }),
  power: Object.freeze({ mode: 'press', hold: 'none', short: 'app.summon', long: 'session.archive', double: 'none', allowBackground: true, repeat: false }),
})

function press(short, long = 'none', double = 'none', allowBackground = false) {
  return Object.freeze({ mode: 'press', hold: 'none', short, long, double, allowBackground, repeat: false })
}

const V1_BINDINGS = Object.freeze({
  voice: OLD_BINDINGS.voice,
  dpad_up: press('context.up', 'context.scrollUp', 'context.prevAnchor'),
  dpad_down: press('context.down', 'context.scrollDown', 'context.nextAnchor'),
  dpad_left: press('context.left'),
  dpad_right: press('context.right'),
  select: press('context.confirm', 'context.menu', 'context.confirmDouble'),
  back: press('context.back', 'context.read'),
  home: press('hud.palette', 'app.summon', 'chat.scrollBottom', true),
  youtube: press('session.new', 'session.newInWorkspace', 'session.archive'),
  netflix: press('workspace.picker', 'session.picker'),
  vol_up: press('session.prev', 'session.repeatPrev', 'workspace.prev'),
  vol_down: press('session.next', 'session.repeatNext', 'workspace.next'),
  mute: press('agent.cancel'),
  input: press('rightbar.toggle', 'rightbar.fullscreen', 'rightbar.tabNext'),
  power: press('app.summon', 'app.minimize', 'none', true),
})

const V2_BINDINGS = Object.freeze({
  ...V1_BINDINGS,
  netflix: press('workspace.picker', 'session.undo'),
  mute: press('agent.cancel', 'session.rewind'),
})

export const DEFAULT_BINDINGS = Object.freeze({
  ...V2_BINDINGS,
  dpad_up: press('context.up', 'context.scrollUp'),
  dpad_down: press('context.down', 'context.scrollDown'),
  home: press('hud.palette', 'app.summon', 'none', true),
})

function sameBinding(binding, stock) {
  return Boolean(binding && stock && Object.keys(stock).every(k => (binding[k] ?? (k === 'double' ? 'none' : null)) === stock[k]))
}

export function migrateSettings(raw) {
  if (raw?.navigationVersion === 3 || !raw?.bindings) return normalizeSettings(raw)
  const bindings = { ...raw.bindings }
  if (raw?.navigationVersion === 2) {
    for (const [id, stock] of Object.entries(V2_BINDINGS)) {
      if (sameBinding(bindings[id], stock)) delete bindings[id]
    }
  } else if (raw?.navigationVersion === 1) {
    for (const [id, stock] of Object.entries(V1_BINDINGS)) {
      if (sameBinding(bindings[id], stock)) delete bindings[id]
    }
  } else {
    for (const id of Object.keys(OLD_BINDINGS)) {
      if (sameBinding(bindings[id], OLD_BINDINGS[id]) || sameBinding(bindings[id], V1_BINDINGS[id]) || sameBinding(bindings[id], V2_BINDINGS[id])) {
        delete bindings[id]
      }
    }
  }
  return normalizeSettings({ ...raw, bindings, navigationVersion: 3 })
}

export const DEFAULT_SETTINGS = Object.freeze({
  navigationVersion: 3,
  remoteModel: 'chromecast-google-tv',
  remoteId: '',
  receiverCId: '',
  voiceButtonId: 'voice',
  voiceInteractionMode: 'mode1',
  remoteVid: '18d1',
  remotePid: '9450',
  acceptAnyBleRemote: false,
  micSource: 'auto',
  sttMode: 'sensevoice-local',
  language: 'auto',
  aiCorrection: true,
  aiCorrectionRoute: 'auto',
  aiCorrectionUrl: 'https://api.deepseek.com/v1/chat/completions',
  aiCorrectionModel: 'deepseek-chat',
  aiCorrectionApiKey: '',
  customGlossary: '',
  releaseAction: 'draft',
  slidingIntervalMs: 320,
  longPressMs: 450,
  doubleClickMs: 320,
  openaiAsrUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
  openaiAsrModel: 'whisper-1',
  openaiAsrApiKey: '',
  bindings: DEFAULT_BINDINGS,
  learnedKeys: Object.freeze({}),
})

export const PALETTE_ACTIONS = Object.freeze([
  'session.picker',
  'workspace.picker',
  'session.new',
  'session.newInWorkspace',
  'session.archive',
  'chat.scrollTop',
  'chat.scrollBottom',
  'rightbar.toggle',
  'rightbar.fullscreen',
  'rightbar.close',
  'agent.cancel',
  'input.clear',
  'session.rewind',
  'session.undo',
  'input.submit',
])

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function normalizeAction(value, fallback) {
  if (typeof value === 'string' && (value.startsWith('approval.') || value === 'question.submit')) return 'none'
  return typeof value === 'string' && REMOTE_ACTION_SET.has(value) ? value : fallback
}

function normalizeBinding(raw, base) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    mode: src.mode === 'hold' || src.mode === 'press' ? src.mode : base.mode,
    hold: normalizeAction(src.hold, base.hold),
    short: normalizeAction(src.short, base.short),
    long: normalizeAction(src.long, base.long),
    double: normalizeAction(src.double, base.double || 'none'),
    allowBackground: typeof src.allowBackground === 'boolean' ? src.allowBackground : base.allowBackground,
    repeat: typeof src.repeat === 'boolean' ? src.repeat : base.repeat,
  }
}

export function cloneDefaultBindings() {
  const out = {}
  for (const id of REMOTE_BUTTON_IDS) out[id] = { ...DEFAULT_BINDINGS[id] }
  return out
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const voiceButtonId = REMOTE_BUTTON_IDS.includes(src.voiceButtonId) ? src.voiceButtonId : 'voice'
  const bindings = {}
  const rawBindings = src.bindings && typeof src.bindings === 'object' ? src.bindings : {}
  for (const id of REMOTE_BUTTON_IDS) {
    bindings[id] = normalizeBinding(rawBindings[id], DEFAULT_BINDINGS[id])
    const b = bindings[id]
    b.mode = id === voiceButtonId ? 'hold' : 'press'
    b.hold = id === voiceButtonId ? 'voice.ptt' : 'none'
    for (const field of ['short', 'long', 'double']) if (b[field] === 'voice.ptt') b[field] = 'none'
  }
  const learnedKeys = {}
  if (src.learnedKeys && typeof src.learnedKeys === 'object' && !Array.isArray(src.learnedKeys)) {
    const validButtons = new Set(REMOTE_BUTTON_IDS)
    for (const [sig, btnId] of Object.entries(src.learnedKeys)) {
      if (typeof sig === 'string' && sig.length > 0 && sig.length <= 64 && typeof btnId === 'string' && validButtons.has(btnId)) {
        learnedKeys[sig] = btnId
      }
    }
  }
  let openaiAsrUrl = DEFAULT_SETTINGS.openaiAsrUrl
  if (typeof src.openaiAsrUrl === 'string' && src.openaiAsrUrl.trim()) {
    try {
      const parsed = new URL(src.openaiAsrUrl.trim())
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        openaiAsrUrl = parsed.toString()
      }
    } catch {
      openaiAsrUrl = DEFAULT_SETTINGS.openaiAsrUrl
    }
  }
  let aiCorrectionUrl = DEFAULT_SETTINGS.aiCorrectionUrl
  if (typeof src.aiCorrectionUrl === 'string' && src.aiCorrectionUrl.trim()) {
    try {
      const parsed = new URL(src.aiCorrectionUrl.trim())
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        aiCorrectionUrl = parsed.toString()
      }
    } catch {
      aiCorrectionUrl = DEFAULT_SETTINGS.aiCorrectionUrl
    }
  }
  return {
    remoteModel: REMOTE_MODEL_IDS.includes(src.remoteModel) ? src.remoteModel : DEFAULT_SETTINGS.remoteModel,
    remoteId: typeof src.remoteId === 'string' && /^[0-9a-f]{64}$/.test(src.remoteId) ? src.remoteId : '',
    receiverCId: typeof src.remoteId === 'string' && /^[0-9a-f]{64}$/.test(src.remoteId) && src.receiverCId === src.remoteId ? src.remoteId : '',
    navigationVersion: 3,
    voiceButtonId,
    voiceInteractionMode: ['mode1', 'mode2'].includes(src.voiceInteractionMode)
      ? src.voiceInteractionMode
      : DEFAULT_SETTINGS.voiceInteractionMode,
    remoteVid: DEFAULT_SETTINGS.remoteVid,
    remotePid: DEFAULT_SETTINGS.remotePid,
    acceptAnyBleRemote: false,
    micSource: ['auto', 'remote-atvv', 'system-mic'].includes(src.micSource) ? src.micSource : DEFAULT_SETTINGS.micSource,
    sttMode: STT_MODES.includes(src.sttMode) ? src.sttMode : DEFAULT_SETTINGS.sttMode,
    language: ['auto', 'zh', 'en'].includes(src.language) ? src.language : DEFAULT_SETTINGS.language,
    aiCorrection: src.aiCorrection === undefined ? DEFAULT_SETTINGS.aiCorrection : Boolean(src.aiCorrection),
    aiCorrectionRoute: parseAiCorrectionRoute(src.aiCorrectionRoute).id,
    aiCorrectionUrl,
    aiCorrectionModel: typeof src.aiCorrectionModel === 'string' && src.aiCorrectionModel.trim()
      ? src.aiCorrectionModel.trim().slice(0, 128)
      : DEFAULT_SETTINGS.aiCorrectionModel,
    aiCorrectionApiKey: typeof src.aiCorrectionApiKey === 'string' ? src.aiCorrectionApiKey.trim().slice(0, 512) : '',
    customGlossary: typeof src.customGlossary === 'string'
      ? src.customGlossary.replace(/\0/g, '').trim().slice(0, 600)
      : DEFAULT_SETTINGS.customGlossary,
    releaseAction: ['send', 'draft'].includes(src.releaseAction) ? src.releaseAction : DEFAULT_SETTINGS.releaseAction,
    slidingIntervalMs: clampInt(src.slidingIntervalMs, 180, 1000, DEFAULT_SETTINGS.slidingIntervalMs),
    longPressMs: clampInt(src.longPressMs, 250, 1200, DEFAULT_SETTINGS.longPressMs),
    doubleClickMs: clampInt(src.doubleClickMs, 180, 650, DEFAULT_SETTINGS.doubleClickMs),
    openaiAsrUrl,
    openaiAsrModel: typeof src.openaiAsrModel === 'string' && src.openaiAsrModel.trim()
      ? src.openaiAsrModel.trim().slice(0, 128)
      : DEFAULT_SETTINGS.openaiAsrModel,
    openaiAsrApiKey: typeof src.openaiAsrApiKey === 'string' ? src.openaiAsrApiKey.trim().slice(0, 512) : '',
    bindings,
    learnedKeys,
  }
}

export function sanitizeSettingsForClient(settings) {
  const normalized = normalizeSettings(settings)
  return {
    ...normalized,
    hasOpenaiAsrApiKey: Boolean(normalized.openaiAsrApiKey),
    openaiAsrApiKey: normalized.openaiAsrApiKey ? '********' : '',
    hasAiCorrectionApiKey: Boolean(normalized.aiCorrectionApiKey),
    aiCorrectionApiKey: normalized.aiCorrectionApiKey ? '********' : '',
  }
}
