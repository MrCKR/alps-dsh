/** Host runtime for tvRemote: coordinates Win32/BLE daemon, gesture routing, sliding SenseVoice STT, and SSE/REST routes. */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  cloneDefaultBindings,
  EVENTS_ROUTE,
  formatDshCorrectionRoute,
  MANAGEMENT_ROUTE,
  parseAiCorrectionRoute,
  REMOTE_BUTTON_IDS,
  sanitizeSettingsForClient,
} from './contract.js'
import { createGestureTracker, decodeAtvvAdpcm, resolveButtonId } from './hid-map.js'
import {
  buildAsrCorrectionPrompt,
  correctWithOpenAiHttp,
  createSenseVoiceManager,
  createSlidingTranscriber,
  encodePcm16Wav,
  preprocessSpeechPcm16,
  sanitizeCorrectedTranscript,
  transcribeOpenAiHttp,
} from './sensevoice.js'
import { openTvRemoteStore } from './store.js'
import { createWin32Helper } from './win32-helper.js'
import { canEnableInput, enableSelectedInput, listPairedRemotes } from './paired.js'

export const name = 'my-dsh/tv-remote'
export const inject = ['connection', 'profileContext']

const nativeSources = new Set(['direct-input', 'raw-hid', 'hid-col02', 'bth-402'])
const directUsages = new Set([0x42, 0x43, 0x44, 0x45, 0x41, 0x224, 0x223, 0xe2, 0xe9, 0xea, 0x77, 0x78, 0x19e, 0x189])

function reply(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

function assertOwnerHeaders(request, requireJson = false) {
  const url = new URL(request.url)
  const host = request.headers.get('host') || url.host
  const origin = request.headers.get('origin')
  const site = request.headers.get('sec-fetch-site')
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
    || (origin && origin !== `${url.protocol}//${host}`)
    || (site && !['same-origin', 'none'].includes(site))) {
    throw Object.assign(new Error('Forbidden'), { status: 403 })
  }
  if (requireJson && !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw Object.assign(new Error('Invalid content type'), { status: 403 })
  }
}

async function parseOwnerRequest(request) {
  if (request.method !== 'POST') throw Object.assign(new Error('Invalid method'), { status: 405 })
  assertOwnerHeaders(request, true)
  if (!request.body) throw Object.assign(new Error('Empty body'), { status: 400 })
  const chunks = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > 64 * 1024) throw Object.assign(new Error('Request too large'), { status: 413 })
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function int16FromBase64(b64) {
  const buf = Buffer.from(b64 || '', 'base64')
  const count = Math.floor(buf.byteLength / 2)
  const out = new Int16Array(count)
  for (let i = 0; i < count; i++) out[i] = buf.readInt16LE(i * 2)
  return out
}

export function createTvRemoteRuntime(ctx, {
  helperFactory = createWin32Helper,
  senseVoiceFactory = createSenseVoiceManager,
  slidingFactory = createSlidingTranscriber,
  openAiTranscribe = transcribeOpenAiHttp,
  openAiCorrect = correctWithOpenAiHttp,
  cloudTranscribe = null,
  inspectCloud = null,
  llmCorrect = null,
  getLlmScope = null,
  startHardware = process.platform === 'win32',
  discoverRemotes = listPairedRemotes,
  askToEnable = enableSelectedInput,
} = {}) {
  const store = openTvRemoteStore(ctx.profileContext.dir)
  const clients = new Set()
  const pollWaiters = new Set()
  const eventLog = []
  const recentRawKeys = []
  const diagLines = []
  const diagFilePath = path.join(ctx.profileContext.dir, 'alps-dsh', 'tv-remote', 'runtime', 'last-events.jsonl')
  const encoder = new TextEncoder()
  let eventSeq = 0
  let diagFlushTimer = null
  let disposed = false
  let learnButtonId = null
  let deferLearn = false
  let learnedSignature = null
  let voiceSeq = 0
  let lastTapVoice = null
  let lastShortHoldVoice = null
  let lastRawKey = null
  let activeVoice = null
  let drainingVoice = null
  let deepseekAvailable = false
  let llmCatalog = { routes: [], autoRoute: null }
  let restartTimer = null
  let startupTimer = null
  let earlyExits = 0
  let handshakeTimer = null
  let awaitingReconnect = false
  let wakeHandshakeAttempted = false
  let bleDisconnected = false
  let reconnecting = null
  let receiverChange = null
  const inventoryAbort = new AbortController()
  let inventoryPending = null
  let paired = []
  let pairingError = false
  let selected = null
  let generation = 0
  let generationOfInput = 0
  let recoveryTimer = null
  let previewOwner = null
  let previewTimeout = null
  let heldReport = null
  let pairStatus = { stream: null, held: null, last: null, completed: [], headersOnly: false }
  let headerBaseline = 0
  let lastAutoReconnect = -Infinity
  let lastAtvvStream = { codecId: 0x02, streamId: null }
  let atvvVersion = 0
  let lastAtvvSync = null
  let lastVoice = null
  const preRollAtvv = []

  const device = {
    initializing: false,
    receiverC: 'off',
    connected: false,
    name: 'Chromecast Remote',
    battery: null,
    channels: { rawInput: false, hidCol02: false, directInput: false, atvv: false, bthEtw: false, remote402: false },
    vendorNotify: {},
    lastError: '',
  }
  const diagCounters = { totalRaw: 0, matchedRaw: 0, vendorPackets: 0, blePackets: 0,
    cRequests: 0, cMatched263: 0, cMatched402: 0, cQueryFailures: 0,
    directReady: 0, directAcquires: 0, directEvents: 0, directRejected: 0, directReads: 0, directHits: 0, directErrors: 0,
    ae42Packets: 0, bfc5Packets: 0,
    headerOnly: 0, consumerReports: 0, snapshotReads: 0, snapshotIncomplete: 0, snapshotHits: 0, snapshotErrors: 0, decodedKeys: 0,
    remote402Packets: 0, remote402Short: 0, remote402Unknown: 0, remote402Keys: 0,
    remote402Malformed: 0, remote264Keys: 0 }
  let sampleTimeout = null
  let samplePressId = null
  let remotePressId = null
  let directPressId = null
  let nativeOwner = null
  const customPulseTimers = new Set()

  function recordDiag(entry) {
    if (!startHardware || disposed) return
    diagLines.push(JSON.stringify({ at: new Date().toISOString(), ...entry }))
    if (diagLines.length > 40) diagLines.splice(0, diagLines.length - 40)
    if (diagFlushTimer) return
    diagFlushTimer = setTimeout(() => {
      diagFlushTimer = null
      const content = diagLines.join('\n') + '\n'
      void mkdir(path.dirname(diagFilePath), { recursive: true })
        .then(() => writeFile(diagFilePath, content, 'utf8'))
        .catch(() => {})
    }, 80)
  }

  function wakePollers() {
    for (const notify of [...pollWaiters]) {
      pollWaiters.delete(notify)
      try { notify() } catch {}
    }
  }

  function collectSince(seq) {
    if (eventLog.length === 0 || eventLog[eventLog.length - 1].seq <= seq) return []
    const slice = eventLog.filter(e => e.seq > seq).map(e => e.payload)
    if (eventLog[0].seq > seq + 1) {
      // Never replay the surviving tail of a gesture after an event gap.
      return [{ type: 'status-sync', status: buildStatus(), reset: true }]
    }
    return slice
  }

  function broadcast(payload) {
    if (disposed) return
    eventSeq += 1
    eventLog.push({ seq: eventSeq, payload })
    if (eventLog.length > 128) eventLog.splice(0, eventLog.length - 128)
    wakePollers()
    if (clients.size === 0) return
    const frame = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
    for (const writer of [...clients]) {
      try {
        writer.enqueue(frame)
      } catch {
        clients.delete(writer)
      }
    }
  }

  function readOptionalService(scope, name) {
    if (!scope) return undefined
    if (typeof scope.get === 'function') return scope.get(name)
    return scope[name]
  }

  function getDeepSeekCandidates() {
    const auth = readOptionalService(ctx, 'deepseekAuth')
    if (!auth || typeof auth.candidates !== 'function') return []
    return ['account', 'api-key'].flatMap(billing =>
      auth.candidates({
        consumer: 'my-dsh/tv-remote',
        accepts: ['account', 'api-key'],
        billing,
        destination: { path: '/v1/tools/asr' },
      }) || [])
  }

  async function defaultInspectCloud() {
    try {
      for (const candidate of getDeepSeekCandidates()) {
        if (candidate && !('unresolved' in candidate) && await candidate.configured?.()) return true
      }
    } catch {}
    return false
  }

  async function refreshCloudAvailability() {
    const fn = inspectCloud || defaultInspectCloud
    try {
      deepseekAvailable = Boolean(await fn())
    } catch {
      deepseekAvailable = false
    }
    return deepseekAvailable
  }

  async function defaultCloudTranscribe(samples, _language) {
    let authz = null
    for (const candidate of getDeepSeekCandidates()) {
      if (!candidate || 'unresolved' in candidate) continue
      const resolved = await candidate.resolve?.(AbortSignal.timeout(15000))
      if (resolved) { authz = resolved; break }
    }
    if (!authz) throw new Error('DeepSeek cloud ASR requires sign-in or API key')
    const conditioned = preprocessSpeechPcm16(samples)
    const wav = encodePcm16Wav(conditioned, 16000)
    const boundary = `dsh-tvr-${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      wav,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const signal = authz.revoked
      ? AbortSignal.any([AbortSignal.timeout(15000), authz.revoked])
      : AbortSignal.timeout(15000)
    const res = await fetch(authz.endpoint, {
      method: 'POST',
      body,
      redirect: 'error',
      headers: { ...authz.headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      signal,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      if (res.status === 401) await authz.reject?.().catch(() => {})
      throw new Error(`DeepSeek ASR HTTP ${res.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`)
    }
    const json = await res.json()
    return String(json?.text || '').trim()
  }

  const runCloudTranscribe = cloudTranscribe || defaultCloudTranscribe
  const targetPrecisionFor = settings => (settings?.sttMode === 'sensevoice-fp32' ? 'fp32' : 'int8')

  function resolveLlmScope() {
    if (typeof getLlmScope === 'function') return getLlmScope()
    const llm = readOptionalService(ctx, 'llm')
    const modelController = readOptionalService(ctx, 'modelController')
    return llm && modelController ? { llm, modelController } : null
  }

  function pickAutoLlmRoute(routes, defaultSel) {
    if (!routes.length) return null
    const fastRe = /deepseek-chat|flash-lite|flash|haiku|mini|instant/i
    const slowRe = /reasoner|orchestrator|thinking/i
    return (
      routes.find(r => /^deepseek-chat$/i.test(r.model)) ??
      routes.find(r => r.provider === defaultSel?.provider && fastRe.test(r.model) && !slowRe.test(r.model)) ??
      routes.find(r => fastRe.test(r.model) && !slowRe.test(r.model)) ??
      routes.find(r => r.provider === defaultSel?.provider && r.model === defaultSel?.model) ??
      routes[0] ??
      null
    )
  }

  function extractCatalogRoutes(data) {
    const routable = Array.isArray(data?.routableProviders) ? data.routableProviders : []
    return (data?.groups ?? [])
      .filter(g => routable.includes(g.id))
      .flatMap(g => (g.models ?? []).map(m => ({
        id: formatDshCorrectionRoute(g.id, m.id),
        provider: g.id,
        providerLabel: String(g.label || g.name || g.id).trim() || g.id,
        model: m.id,
        modelLabel: String(m.label || m.name || m.id).trim() || m.id,
      })))
  }

  async function refreshLlmCatalog() {
    try {
      const ai = resolveLlmScope()
      if (!ai?.modelController?.catalog) {
        llmCatalog = { routes: [], autoRoute: null }
        return llmCatalog
      }
      const data = await ai.modelController.catalog()
      const routes = extractCatalogRoutes(data)
      const auto = pickAutoLlmRoute(routes, data?.default)
      llmCatalog = {
        routes,
        autoRoute: auto
          ? { id: auto.id, provider: auto.provider, model: auto.model, label: `${auto.providerLabel} / ${auto.modelLabel}` }
          : null,
      }
    } catch {
      llmCatalog = { routes: [], autoRoute: null }
    }
    return llmCatalog
  }

  function syncLlmCatalog() {
    void refreshLlmCatalog().then(() => {
      if (!disposed) broadcast({ type: 'status-sync', status: buildStatus() })
    }).catch(() => {})
  }

  function hasLlmCorrector(settings) {
    if (llmCorrect) return true
    const parsed = parseAiCorrectionRoute(settings?.aiCorrectionRoute)
    if (parsed.kind === 'openai-chat') {
      return Boolean(settings?.aiCorrectionUrl && settings?.aiCorrectionModel)
    }
    try {
      const ai = resolveLlmScope()
      return Boolean(ai?.llm && ai?.modelController)
    } catch {
      return false
    }
  }

  async function defaultLlmCorrect(rawText, { settings, customGlossary = '' } = {}) {
    const activeSettings = settings || store.getSettings()
    const parsed = parseAiCorrectionRoute(activeSettings.aiCorrectionRoute)
    if (parsed.kind === 'openai-chat') {
      return openAiCorrect(rawText, {
        url: activeSettings.aiCorrectionUrl,
        model: activeSettings.aiCorrectionModel,
        apiKey: activeSettings.aiCorrectionApiKey,
        customGlossary,
      })
    }
    const ai = resolveLlmScope()
    if (!ai?.llm || !ai?.modelController) return rawText
    const data = await ai.modelController.catalog()
    const routes = extractCatalogRoutes(data)
    if (!routes.length) return rawText
    const route = parsed.kind === 'dsh'
      ? routes.find(r => r.provider === parsed.provider && r.model === parsed.model)
      : pickAutoLlmRoute(routes, data?.default)
    if (!route) {
      if (parsed.kind === 'dsh') throw new Error('Selected correction model unavailable')
      return rawText
    }
    const signal = AbortSignal.timeout(3200)
    const maxTokens = Math.min(512, Math.max(96, rawText.length * 4))
    const call = await ai.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, signal, (controls, modelInfo) => {
      const lowest = modelInfo?.reasoning?.efforts?.[0]?.id
      return lowest !== undefined ? { ...controls, reasoningEffort: lowest } : { ...controls, temperature: 0 }
    })
    let out = ''
    let finish
    for await (const chunk of call.stream({
      ...call.config,
      system: buildAsrCorrectionPrompt(customGlossary),
      messages: [{ role: 'user', content: [{ type: 'text', text: `<transcript>${rawText}</transcript>` }] }],
      signal,
    })) {
      if (chunk.type === 'text-delta') out += chunk.text
      if (chunk.type === 'finish') finish = chunk.reason?.kind
    }
    if (finish && finish !== 'stop') return rawText
    return sanitizeCorrectedTranscript(rawText, out)
  }

  const runLlmCorrect = llmCorrect || defaultLlmCorrect

  const senseVoice = senseVoiceFactory({
    profileDir: ctx.profileContext.dir,
    onStatus: stt => broadcast({ type: 'stt', stt: { ...stt, deepseekAvailable } }),
  })

  function visibleRemotes() {
    return paired.map(r => ({ id: r.id, name: r.name, suffix: r.suffix, revision: r.revision, connected: r.connected,
      inputState: r.inputState || 'unknown', canEnable: canEnableInput(r) }))
  }

  function buildStatus() {
    return {
      settings: sanitizeSettingsForClient(store.getSettings()),
      pairedRemotes: visibleRemotes(),
      pairingError,
      device: {
        ...device,
        channels: { ...device.channels },
      },
      stt: { ...senseVoice.getState(), deepseekAvailable },
      llmCatalog,
      learnButtonId,
      lastRawKey,
      recentRawKeys: [...recentRawKeys],
      diagCounters: { ...diagCounters },
      pairStatus,
      testing: Boolean(previewOwner),
      recording: Boolean(activeVoice),
      lastVoice,
    }
  }

  function cancelVoiceSession() {
    lastShortHoldVoice = null
    if (drainingVoice) {
      const dv = drainingVoice
      drainingVoice = null
      dv.wakeDrain?.()
      dv.sliding.cancel()
    }
    if (!activeVoice) return
    const session = activeVoice
    activeVoice = null
    if (session.atvvWaitTimer) clearTimeout(session.atvvWaitTimer)
    helper.stopMic()
    session.sliding.cancel()
    lastTapVoice = session.meta
    broadcast({ type: 'voice', ...session.meta, state: 'cancelled' })
  }

  async function finishVoiceSession(elapsedMs) {
    if (!activeVoice) return
    const session = activeVoice
    activeVoice = null
    if (session.atvvWaitTimer) clearTimeout(session.atvvWaitTimer)
    helper.stopMic()
    const settings = store.getSettings()
    if (Number.isFinite(elapsedMs) && elapsedMs < (settings.longPressMs ?? 450)) {
      lastShortHoldVoice = { session, meta: session.meta }
    } else {
      lastShortHoldVoice = null
    }
    const { voiceMode } = session.meta
    const effectiveReleaseAction = voiceMode === 'mode2' ? 'mode2-delay' : 'draft'
    broadcast({ type: 'voice', ...session.meta, state: 'finalizing', sendDelayMs: 420 })
    if (startHardware && session.selectedMic === 'remote-atvv' && !session.atvvStopped && !session.cancelledByDoubleTap) {
      drainingVoice = session
      await new Promise(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          if (session.wakeDrain === finish) session.wakeDrain = null
          if (drainingVoice === session) drainingVoice = null
          resolve()
        }
        session.wakeDrain = finish
        const timer = setTimeout(finish, 85)
      })
    }
    if (disposed || session.generation !== generationOfInput || session.cancelledByDoubleTap) return
    try {
      const rawText = (await session.sliding.finish()).trim()
      if (disposed || session.generation !== generationOfInput || session.cancelledByDoubleTap) return
      let text = rawText
      if (rawText.length >= 2 && settings.aiCorrection && hasLlmCorrector(settings)) {
        broadcast({ type: 'voice', ...session.meta, state: 'polishing', text: rawText })
        try {
          const polished = await runLlmCorrect(rawText, {
            settings,
            customGlossary: settings.customGlossary,
            language: settings.language,
          })
          text = sanitizeCorrectedTranscript(rawText, polished)
        } catch {
          text = rawText
        }
        if (disposed || session.generation !== generationOfInput || session.cancelledByDoubleTap) return
      }
      const summary = {
        text,
        audioPackets: session.audioPackets || 0,
        atvvPackets: session.atvvPackets || 0,
        samples: session.sliding.totalSamples || 0,
        mic: session.selectedMic === 'pending' ? settings.micSource : session.selectedMic,
        error: '',
        at: Date.now(),
      }
      lastVoice = summary
      recordDiag({ kind: 'voice-final', samples: summary.samples, mic: summary.mic, audioPackets: summary.audioPackets, chars: text.length })
      broadcast({
        type: 'voice',
        ...session.meta,
        state: 'final',
        text,
        releaseAction: effectiveReleaseAction,
        voiceMode,
        sendDelayMs: 420,
        audioPackets: summary.audioPackets,
        atvvPackets: summary.atvvPackets,
        samples: summary.samples,
        mic: summary.mic,
        lastVoice: summary,
      })
    } catch (err) {
      if (disposed || session.generation !== generationOfInput || session.cancelledByDoubleTap) return
      const errorMsg = err instanceof Error ? err.message : String(err)
      const summary = {
        text: '',
        audioPackets: session.audioPackets || 0,
        atvvPackets: session.atvvPackets || 0,
        samples: session.sliding.totalSamples || 0,
        mic: session.selectedMic === 'pending' ? settings.micSource : session.selectedMic,
        error: errorMsg,
        at: Date.now(),
      }
      lastVoice = summary
      broadcast({
        type: 'voice',
        ...session.meta,
        state: 'error',
        error: errorMsg,
        lastVoice: summary,
      })
    }
  }

  function startVoiceSession(press) {
    if (disposed || activeVoice) return
    if (drainingVoice) {
      const prevDrain = drainingVoice
      drainingVoice = null
      prevDrain.wakeDrain?.()
    }
    const settings = store.getSettings()
    const meta = { voiceId: ++voiceSeq, voiceMode: settings.voiceInteractionMode, doubleClickMs: settings.doubleClickMs,
      physical: true, pressId: press.pressId, buttonId: press.buttonId, dshForeground: press.dshForeground }
    lastTapVoice = null
    lastShortHoldVoice = null

    const localReady = () => ['ready', 'standby'].includes(senseVoice.getState()?.phase)
    const transcribePcm16 = async (samples, language, opts = {}) => {
      if (settings.sttMode === 'openai-http') {
        return openAiTranscribe(samples, {
          url: settings.openaiAsrUrl,
          model: settings.openaiAsrModel,
          apiKey: settings.openaiAsrApiKey,
          language,
        })
      }
      if (settings.sttMode === 'deepseek-cloud') {
        if (!opts?.isFinal) {
          return localReady() ? senseVoice.transcribePcm16(samples, language, { isFinal: false }) : ''
        }
        try {
          return await runCloudTranscribe(samples, language)
        } catch (err) {
          if (localReady()) {
            return senseVoice.transcribePcm16(samples, language, { isFinal: true })
          }
          throw err
        }
      }
      return senseVoice.transcribePcm16(samples, language, opts)
    }

    const recordingGeneration = generationOfInput
    let lastLevelEmit = 0
    const sliding = slidingFactory({
      transcribePcm16,
      language: settings.language,
      intervalMs: settings.slidingIntervalMs,
      onPartial: text => { if (recordingGeneration === generationOfInput) broadcast({ type: 'voice', ...meta, state: 'partial', text }) },
      onLevel: level => {
        if (recordingGeneration !== generationOfInput) return
        const now = Date.now()
        if (now - lastLevelEmit >= 80) {
          lastLevelEmit = now
          broadcast({ type: 'voice', ...meta, state: 'level', level })
        }
      },
    })

    const syncFresh = lastAtvvSync && Date.now() - lastAtvvSync.ts <= 350 ? lastAtvvSync : null
    lastAtvvSync = null
    const session = {
      generation: recordingGeneration,
      meta,
      sliding,
      adpcmState: {
        predictor: syncFresh ? syncFresh.predictor : 0,
        stepIndex: syncFresh ? syncFresh.stepIndex : 0,
        codecId: lastAtvvStream.codecId,
        explicitCodec: true,
        streamTag: lastAtvvStream.streamId ?? undefined,
        lastSample: 0,
        packetIndex: 0,
      },
      audioPackets: 0,
      atvvPackets: 0,
      atvvStopped: false,
      wakeDrain: null,
      micMode: settings.micSource,
      selectedMic: settings.micSource === 'remote-atvv'
        ? 'remote-atvv'
        : settings.micSource === 'system-mic'
          ? 'system-mic'
          : 'pending',
      bufferedWaveIn: [],
      atvvWaitTimer: null,
    }

    if (session.selectedMic === 'pending') {
      session.atvvWaitTimer = setTimeout(() => {
        if (activeVoice !== session || session.selectedMic !== 'pending' || session.atvvPackets > 0) return
        session.selectedMic = 'system-mic'
        helper.startMic?.('system-mic')
        for (const chunk of session.bufferedWaveIn) session.sliding.pushPcm16(chunk)
        session.bufferedWaveIn.length = 0
      }, 650)
    }

    activeVoice = session
    broadcast({ type: 'voice', ...meta, state: 'recording', mic: settings.micSource })
    helper.startMic(settings.micSource)
    recordDiag({ kind: 'voice-start', mic: settings.micSource })

    if (preRollAtvv.length > 0) {
      const now = Date.now()
      const queued = preRollAtvv.splice(0, preRollAtvv.length)
      for (const item of queued) {
        if (now - item.ts <= 350) handleAudioPacket(item.msg)
      }
    }

    if (settings.sttMode === 'sensevoice-local' || settings.sttMode === 'sensevoice-fp32') {
      void Promise.resolve(senseVoice.setPrecision?.(targetPrecisionFor(settings)))
        .then(() => senseVoice.inspect())
        .then(ok => {
          if (disposed || activeVoice !== session) return
          if (!ok) {
            activeVoice = null
            if (session.atvvWaitTimer) clearTimeout(session.atvvWaitTimer)
            helper.stopMic()
            sliding.cancel()
            broadcast({ type: 'voice', ...meta, state: 'unprepared' })
            void senseVoice.prepare()
            return
          }
          void senseVoice.ensureWorker().catch(() => {})
        }).catch(() => {})
    }
  }

  function handleAudioPacket(msg) {
    const session = activeVoice || (msg.format === 'atvv-adpcm' ? drainingVoice : null)
    if (!session) {
      if (msg.format === 'atvv-adpcm') {
        const now = Date.now()
        while (preRollAtvv.length > 0 && now - preRollAtvv[0].ts > 350) preRollAtvv.shift()
        preRollAtvv.push({ ts: now, msg })
        if (preRollAtvv.length > 16) preRollAtvv.splice(0, preRollAtvv.length - 16)
      }
      return
    }
    session.audioPackets = (session.audioPackets || 0) + 1
    const rawBuf = (session.audioPackets <= 3 || msg.format === 'atvv-adpcm')
      ? Buffer.from(msg.b64 || '', 'base64')
      : null
    if (session.audioPackets <= 3) {
      recordDiag({ kind: 'voice-first-audio', pkt: session.audioPackets, format: msg.format, byteLen: rawBuf.length })
    }
    if (msg.format === 'atvv-adpcm') {
      if (session.micMode === 'system-mic') return
      session.atvvPackets = (session.atvvPackets || 0) + 1
      if (session.selectedMic !== 'remote-atvv') {
        if (session.selectedMic === 'system-mic') helper.stopWaveIn?.()
        session.selectedMic = 'remote-atvv'
        session.bufferedWaveIn.length = 0
        if (session.atvvWaitTimer) {
          clearTimeout(session.atvvWaitTimer)
          session.atvvWaitTimer = null
        }
      }
      const pcm = decodeAtvvAdpcm(rawBuf, session.adpcmState)
      if (pcm.length > 0) session.sliding.pushPcm16(pcm)
      return
    }
    if (msg.format === 'pcm16') {
      if (session.selectedMic === 'remote-atvv') return
      const pcm = int16FromBase64(msg.b64)
      if (pcm.length === 0) return
      if (session.selectedMic === 'pending') {
        session.bufferedWaveIn.push(pcm)
      } else {
        session.sliding.pushPcm16(pcm)
      }
    }
  }

  const gestures = createGestureTracker({
    getSettings: () => store.getSettings(),
    onRawKey: raw => {
      if (raw.source === 'bth-402') remotePressId = raw.edge === 'down' ? raw.pressId : null
      if (raw.source === 'direct-input') directPressId = raw.edge === 'down' ? raw.pressId : null
      if (raw.source === 'hid-poll') {
        clearTimeout(sampleTimeout)
        samplePressId = raw.edge === 'down' ? raw.pressId : null
        sampleTimeout = samplePressId == null ? null : setTimeout(cancelSnapshots, 8500)
      }
      if (raw.edge === 'down' && raw.buttonId && raw.source !== 'atvv') diagCounters.decodedKeys++
      lastRawKey = raw
      recentRawKeys.push(raw)
      if (recentRawKeys.length > 12) recentRawKeys.splice(0, recentRawKeys.length - 12)
      // Do not add raw key records for the Bluetooth diagnostic channel on disk.
      // The live action router still needs the actual key and its edge.
      if (!nativeSources.has(raw.source) && raw.source !== 'hid-poll') recordDiag({ kind: 'raw-key', ...raw })
      if (learnedSignature === raw.signature) {
        if (raw.edge === 'up') learnedSignature = null
        return true
      }
      if (learnButtonId && raw.edge === 'down' && raw.signature) {
        const targetBtn = learnButtonId
        learnButtonId = null
        learnedSignature = raw.signature
        const event = { type: 'learned', buttonId: targetBtn, signature: raw.signature, deferred: deferLearn }
        if (deferLearn) broadcast({ ...event, status: buildStatus() })
        else void store.update({ learnedKeys: { ...store.getSettings().learnedKeys, [raw.signature]: targetBtn } })
          .then(() => broadcast({ ...event, status: buildStatus() }))
          .catch(() => broadcast({ type: 'status-sync', status: buildStatus() }))
        return true
      }
      broadcast({ type: 'raw-key', key: raw })
    },
    onAction: payload => {
      recordDiag({ kind: 'action', ...payload })
      if (payload.action === 'app.minimize') {
        helper.minimize?.()
        return
      }
      if ((payload.summonIfBackground && !['holdEnd', 'holdCancel', 'longEnd'].includes(payload.phase)) || payload.action === 'app.summon') {
        helper.summon()
      }
      if (payload.action === 'voice.ptt') {
        if (payload.phase === 'holdStart') {
          startVoiceSession(payload)
        } else if (payload.phase === 'holdEnd') {
          void finishVoiceSession(payload.elapsedMs)
        } else if (payload.phase === 'holdCancel') {
          cancelVoiceSession()
        }
        return
      }
      if (payload.action === 'voice.doubleTap') {
        if (lastTapVoice?.pressId === payload.firstPressId) {
          broadcast({ type: 'action', ...lastTapVoice, ...payload, physical: true })
        } else if (lastShortHoldVoice?.meta.pressId === payload.firstPressId) {
          lastShortHoldVoice.session.cancelledByDoubleTap = true
          helper.stopMic()
          broadcast({ type: 'voice', ...lastShortHoldVoice.meta, state: 'cancelled' })
          broadcast({ type: 'action', ...lastShortHoldVoice.meta, ...payload, physical: true })
        }
        lastTapVoice = null
        lastShortHoldVoice = null
        return
      }
      broadcast({ type: 'action', ...payload, physical: !payload.sampled })
    },
  })

  // In-memory evidence only. Count a key after a matching physical up from
  // the very same verified stream. Learned remaps never rename hardware here.
  function reportPairs(next) {
    pairStatus = next
    broadcast({ type: 'button-pairs', pairStatus, testing: Boolean(previewOwner) })
  }

  function clearPairs() {
    clearTimeout(heldReport?.timeout)
    heldReport = null
    headerBaseline = diagCounters.remote402Short + diagCounters.headerOnly
    reportPairs({ stream: null, held: null, last: null, completed: [], headersOnly: false })
  }

  function discardHeld() {
    clearTimeout(heldReport?.timeout)
    heldReport = null
    if (pairStatus.held) reportPairs({ ...pairStatus, held: null })
  }

  function observeReport(msg) {
    const { usage, edge } = msg
    const stream = msg.source === 'bth-402' ? msg.stream : msg.source
    if (msg.page !== 12 || ![264, 402, 'raw-hid', 'hid-col02', 'direct-input'].includes(stream) ||
        !Number.isInteger(usage) || usage < 1 || usage > 0x029c) return discardHeld()
    const id = resolveButtonId({ page: 12, usage })
    if (pairStatus.stream && pairStatus.stream !== stream) return
    if (!id || id === 'voice') return discardHeld()
    if (edge === 'down') {
      if (heldReport?.stream === stream && heldReport.usage === usage) return
      clearTimeout(heldReport?.timeout)
      const current = heldReport = { stream, usage }
      current.timeout = setTimeout(() => {
        if (disposed || heldReport !== current) return
        heldReport = null
        gestures.releaseAll(msg.source)
        if (nativeOwner === msg.source) nativeOwner = null
        if (!previewOwner) broadcast({ type: 'input-reset' })
        reportPairs({ ...pairStatus, stream: null, held: null, incomplete: true })
      }, 10000)
      current.timeout.unref?.()
      reportPairs({ ...pairStatus, stream, held: id, incomplete: false, stateOnly: false, headersOnly: false })
    } else if (edge === 'up' && heldReport?.stream === stream && heldReport.usage === usage) {
      clearTimeout(heldReport.timeout)
      heldReport = null
      const completed = pairStatus.completed.includes(id) ? pairStatus.completed : [...pairStatus.completed, id]
      reportPairs({ stream, held: null, last: id, completed, headersOnly: false })
    } else discardHeld()
  }

  function stopPreview() {
    if (!previewOwner) return
    clearTimeout(previewTimeout)
    previewTimeout = previewOwner = null
    resetInput()
    reportPairs(pairStatus)
  }

  function cancelSnapshots() {
    clearTimeout(sampleTimeout)
    sampleTimeout = null
    gestures.cancelSnapshots()
    if (samplePressId != null) broadcast({ type: 'snapshot-cancel', pressId: samplePressId })
    samplePressId = null
  }

  function resetInput() {
    discardHeld()
    cancelSnapshots()
    remotePressId = null
    directPressId = null
    gestures.releaseAll()
    cancelVoiceSession()
    for (const timer of customPulseTimers) clearTimeout(timer)
    customPulseTimers.clear()
    lastTapVoice = lastShortHoldVoice = lastAtvvSync = learnedSignature = learnButtonId = null
    preRollAtvv.length = 0
    broadcast({ type: 'input-reset' })
  }

  function clearHandshake() {
    clearTimeout(handshakeTimer)
    handshakeTimer = null
  }

  function markHelperOffline() {
    clearTimeout(startupTimer)
    device.initializing = false
    clearHandshake()
    awaitingReconnect = false
    wakeHandshakeAttempted = false
    bleDisconnected = false
    ++generationOfInput
    resetInput()
    device.connected = false
    device.receiverC = receiverCSelected() ? 'waiting' : 'off'
    nativeOwner = null
    diagCounters.remote402Short = diagCounters.headerOnly = 0
    clearPairs()
    device.vendorNotify = {}
    for (const key of Object.keys(device.channels)) device.channels[key] = false
    atvvVersion = 0
    lastAtvvStream = { codecId: 0x02, streamId: null }
    broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
  }

  function beginStartup() {
    clearTimeout(startupTimer)
    device.initializing = true
    device.lastError = ''
    broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
    startupTimer = setTimeout(() => {
      if (disposed || !device.initializing) return
      device.initializing = false
      device.lastError = 'Receiver unavailable'
      broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
    }, 35000)
    startupTimer.unref?.()
  }

  function reconnectHelper() {
    if (reconnecting) return reconnecting
    if (disposed || !selected || receiverChange || !startHardware || typeof helper?.restart !== 'function') return Promise.resolve()
    clearTimeout(restartTimer)
    restartTimer = null
    markHelperOffline()
    earlyExits = 0
    beginStartup()
    reconnecting = Promise.resolve().then(() => !disposed && helper.restart()).then(ok => {
      if (!disposed && ok === false) throw new Error('Receiver unavailable')
    }).catch(error => {
      if (!disposed) { device.lastError = 'Receiver unavailable'; markHelperOffline() }
      throw error
    }).finally(() => { reconnecting = null })
    return reconnecting
  }

  function announceRemotes() {
    broadcast({ type: 'remotes', pairedRemotes: visibleRemotes(), pairingError })
  }

  function scanRemotes() {
    if (inventoryPending) return inventoryPending
    inventoryPending = Promise.resolve().then(() => discoverRemotes(inventoryAbort.signal)).then(rows => {
      if (disposed) return
      paired = rows
      pairingError = false
      announceRemotes()
    }).catch(() => {
      if (disposed) return
      pairingError = true
      announceRemotes()
    }).finally(() => { inventoryPending = null })
    return inventoryPending
  }

  function recoverSelection() {
    clearTimeout(recoveryTimer)
    if (disposed || !startHardware || !store.getSettings().remoteId || selected) return
    recoveryTimer = setTimeout(() => {
      if (disposed || selected) return
      if (receiverChange || reconnecting) { recoverSelection(); return }
      void selectRemote(undefined).catch(() => {})
    }, 30000)
    recoveryTimer.unref?.()
  }

  async function switchReceiver(target) {
    const old = helper
    ++generation
    clearTimeout(restartTimer)
    restartTimer = null
    selected = null
    stopPreview()
    // Never deliver queued gestures or transcripts from the previous device
    // to a polling window which has not caught up yet.
    eventLog.length = 0
    lastRawKey = lastVoice = null
    recentRawKeys.length = 0
    for (const key of Object.keys(diagCounters)) diagCounters[key] = 0
    device.name = target?.name || 'Chromecast Remote'
    device.battery = null
    device.lastError = ''
    markHelperOffline()
    helper = null
    await old?.dispose()
    if (!target || disposed) return
    selected = target
    helper = makeHelper(target)
    earlyExits = 0
    beginStartup()
    try {
      if (await helper.start() === false && !disposed) throw new Error('Receiver unavailable')
    } catch {
      ++generation
      selected = null
      const failed = helper
      helper = null
      await failed?.dispose()
      markHelperOffline()
      device.lastError = 'Receiver unavailable'
      throw new Error('Receiver unavailable')
    }
  }

  // undefined refreshes the saved selection; '' is an explicit unbind.
  async function selectRemote(id) {
    if (disposed || !startHardware) throw new Error('Receiver unavailable')
    if (receiverChange || reconnecting || activeVoice || learnButtonId || previewOwner) throw new Error('Receiver busy')
    if (id !== undefined && id !== '' && (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('Remote no longer paired')
    clearTimeout(recoveryTimer)
    receiverChange = Promise.resolve().then(async () => {
      if (id !== '') await scanRemotes()
      if (disposed) return
      const desired = id ?? store.getSettings().remoteId
      if (desired && pairingError) throw new Error('Remote inventory unavailable')
      const target = paired.find(r => r.id === desired) ?? null
      if (id && !target) throw new Error('Remote no longer paired')
      if (activeVoice || learnButtonId || previewOwner) throw new Error('Receiver busy')
      if (id !== undefined && id !== store.getSettings().remoteId) {
        await store.update({ remoteId: id })
      }
      if (disposed) return
      if (selected?.id !== target?.id) await switchReceiver(target)
    })
    try { await receiverChange } finally {
      receiverChange = null
      recoverSelection()
      if (!disposed) broadcast({ type: 'status-sync', status: buildStatus() })
    }
    return buildStatus()
  }

  async function requestInputEnable(id, signal) {
    if (disposed || !startHardware || typeof id !== 'string' || id !== store.getSettings().remoteId || selected?.id !== id ||
        !canEnableInput(paired.find(r => r.id === id))) throw new Error('Input repair unavailable')
    if (receiverChange || reconnecting || previewOwner || learnButtonId || activeVoice) throw new Error('Receiver busy')
    const stopped = () => disposed || signal?.aborted || selected?.id !== id || store.getSettings().remoteId !== id
    receiverChange = Promise.resolve().then(async () => {
      await scanRemotes()
      const current = paired.find(r => r.id === id)
      if (stopped() || pairingError || !canEnableInput(current)) return 'stale'
      if (activeVoice || learnButtonId || previewOwner) return 'busy'
      const result = await askToEnable(current, inventoryAbort.signal)
      if (disposed || result === 'cancelled') return result
      await scanRemotes()
      if (result !== 'requested') return result
      const next = paired.find(r => r.id === id)
      if (pairingError || next?.inputState !== 'enabled' || next.inputInstance !== current.inputInstance) return 'unknown'
      // The running reader reopens the collection on its normal PnP rescan.
      // No adapter reset, restart of dictation, or second authorization.
      return 'enabled'
    })
    try {
      const repair = await receiverChange
      return { ...buildStatus(), repair }
    } finally {
      receiverChange = null
      if (!disposed) broadcast({ type: 'status-sync', status: buildStatus() })
    }
  }

  function receiverCSelected() {
    return selected?.revision === '011B' && selected.id === store.getSettings().receiverCId
  }

  function receiverCState(state) {
    const bound = ['bound','headers','receiving'].includes(state)
    if (!bound && (device.channels.remote402 || nativeOwner === 'bth-402')) {
      gestures.cancelRemote402()
      if (remotePressId != null) broadcast({ type: 'remote-402-cancel', pressId: remotePressId })
      remotePressId = null
      if (nativeOwner === 'bth-402') nativeOwner = null
      if (pairStatus.stream === 402 || pairStatus.headersOnly) clearPairs()
    }
    if (device.receiverC !== state) recordDiag({ kind: 'receiver-c', state })
    device.receiverC = state
    device.channels.remote402 = bound
    device.channels.bthEtw = bound || ['binding','unbound','deferred','queryFailed'].includes(state)
    if (state === 'headers' && !pairStatus.stream && !pairStatus.headersOnly) reportPairs({ ...pairStatus, headersOnly: true })
    broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
  }

  async function setReceiverC(id, enabled) {
    if (disposed || !startHardware || !helper || typeof helper.send !== 'function' || selected?.revision !== '011B' ||
        selected.id !== id || store.getSettings().remoteId !== id || typeof enabled !== 'boolean') throw new Error('Receiver unavailable')
    if (receiverChange || reconnecting || activeVoice || learnButtonId || previewOwner) throw new Error('Receiver busy')
    receiverChange = Promise.resolve().then(async () => {
      if (enabled) {
        await scanRemotes()
        if (pairingError || !paired.some(r => r.id === id && r.revision === '011B')) throw new Error('Remote no longer paired')
      }
      if (disposed || selected?.id !== id || activeVoice || learnButtonId || previewOwner) throw new Error('Receiver busy')
      await store.update({ receiverCId: enabled ? id : '' })
      if (disposed) return
      receiverCState(enabled ? 'waiting' : 'off')
      if (!helper.send({ cmd: 'receiver_c', enabled })) {
        receiverCState('unavailable')
        if (!enabled) await switchReceiver(selected)
      }
    })
    try { await receiverChange } finally {
      receiverChange = null
      if (!disposed) broadcast({ type: 'status-sync', status: buildStatus() })
    }
    return buildStatus()
  }

  // The selected helper rechecks the paired address before each handshake.
  // A real ATVV reply, not Bluetooth diagnostics, proves the channel is live.
  function checkReconnect() {
    if (!startHardware || disposed || !awaitingReconnect || !device.connected || !wakeHandshakeAttempted ||
        device.channels.atvv || handshakeTimer != null || reconnecting) return
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (disposed || !awaitingReconnect || !device.connected || !wakeHandshakeAttempted || device.channels.atvv ||
          receiverChange || previewOwner || activeVoice || learnButtonId || Date.now() - lastAutoReconnect < 60000) return
      lastAutoReconnect = Date.now()
      recordDiag({ kind: 'log', level: 'info', msg: 'ATVV reconnect received no handshake; renewing helper subscriptions' })
      void reconnectHelper().catch(err => handleDaemonEvent({ type: 'log', level: 'error', msg: String(err) }))
    }, 6000)
  }

  function handleDaemonEvent(msg) {
    if (disposed || (startHardware && !selected) || !msg || typeof msg !== 'object') return
    if (msg.mac && selected && String(msg.mac).toUpperCase() !== selected.address) return
    if (bleDisconnected && ['key', 'audio', 'atvv-ctl', 'vendor-state', 'vendor-hid', 'ble-notify'].includes(msg.type)) return
    switch (msg.type) {
      case 'receiver-c':
        if (msg.state === 'cleanup' && selected?.revision === '011B') { receiverCState('cleanup'); break }
        if (!receiverCSelected() || !['waiting','binding','bound','unbound','deferred','queryFailed','headers','receiving','unavailable','denied','cleanup'].includes(msg.state)) break
        if (bleDisconnected && ['binding','bound','unbound','deferred','queryFailed','headers','receiving'].includes(msg.state)) break
        receiverCState(msg.state)
        break
      case 'ready':
        clearTimeout(startupTimer)
        earlyExits = 0
        device.initializing = false
        device.lastError = ''
        if (receiverCSelected()) {
          receiverCState(helper?.send?.({ cmd: 'receiver_c', enabled: true }) ? 'waiting' : 'unavailable')
        }
        broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        break
      case 'device':
        device.connected = Boolean(msg.connected)
        bleDisconnected = !device.connected
        if (!device.connected) {
          ++generationOfInput
          wakeHandshakeAttempted = false
          lastAtvvStream = { codecId: 0x02, streamId: null }
          atvvVersion = 0
          nativeOwner = null
          device.channels.directInput = false
          awaitingReconnect = true
          clearHandshake()
          device.channels.atvv = false
          device.channels.remote402 = false
          device.channels.bthEtw = false
          device.receiverC = receiverCSelected() ? 'waiting' : 'off'
          device.vendorNotify = {}
          resetInput()
          clearPairs()
        } else checkReconnect()
        if (selected) device.name = selected.name
        else if (msg.name) device.name = String(msg.name)
        if (selected && paired.some(r => r.id === selected.id && r.connected !== device.connected)) {
          paired = paired.map(r => r.id === selected.id ? { ...r, connected: device.connected } : r)
          announceRemotes()
        }
        recordDiag({ kind: 'device', connected: device.connected })
        broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        break
      case 'battery':
        if (Number.isFinite(msg.percent)) device.battery = Math.max(0, Math.min(100, Math.round(msg.percent)))
        broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        break
      case 'status':
        if (msg.channel === 'direct-input') {
          device.channels.directInput = msg.ok === true
          if (!msg.ok) {
            gestures.releaseAll('direct-input')
            if (directPressId != null) broadcast({ type: 'direct-input-cancel', pressId: directPressId })
            directPressId = null
            if (nativeOwner === 'direct-input') nativeOwner = null
            if (pairStatus.stream === 'direct-input') clearPairs()
          }
        }
        if (msg.channel === 'raw-input') device.channels.rawInput = Boolean(msg.ok)
        if (msg.channel === 'hid-col02') {
          device.channels.hidCol02 = Boolean(msg.ok)
          device.connected = (!bleDisconnected && Boolean(msg.ok)) || device.connected
        }
        // Write success is not evidence that the remote's callbacks work.
        if (msg.channel === 'atvv' && !bleDisconnected) {
          if (!msg.ok) {
            device.channels.atvv = false
            if (selected?.revision === '011B' && device.connected) awaitingReconnect = true
          }
          if (awaitingReconnect && selected?.revision === '011B' && device.connected) {
            wakeHandshakeAttempted = true
            checkReconnect()
          }
        }
        if (msg.channel === 'bth-etw') {
          device.channels.bthEtw = Boolean(msg.ok)
          if (!msg.ok) device.channels.remote402 = false
        }
        if (msg.channel === 'remote-402') {
          device.channels.remote402 = Boolean(msg.ok)
        }
        if (!msg.ok && ['remote-402', 'bth-etw'].includes(msg.channel)) {
          if (nativeOwner === 'bth-402') nativeOwner = null
          if (!pairStatus.stream || typeof pairStatus.stream === 'number') clearPairs()
          gestures.cancelRemote402()
          if (remotePressId != null) broadcast({ type: 'remote-402-cancel', pressId: remotePressId })
          remotePressId = null
        }
        if (!msg.ok && ((msg.channel === 'hid-col02' && pairStatus.stream === 'hid-col02') ||
            (msg.channel === 'raw-input' && pairStatus.stream === 'raw-hid'))) clearPairs()
        if (!msg.ok && ((msg.channel === 'hid-col02' && nativeOwner === 'hid-col02') ||
            (msg.channel === 'raw-input' && nativeOwner === 'raw-hid'))) {
          gestures.releaseAll(nativeOwner)
          nativeOwner = null
          broadcast({ type: 'input-reset' })
        }
        recordDiag({ kind: 'status', channel: msg.channel, ok: Boolean(msg.ok), inLen: msg.inLen })
        broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        break
      case 'vendor-state': {
        if (!device.connected || !['ae42','bfc5'].includes(msg.channel)) break
        const state = ['enabled','denied','unreachable','protocol-error','unavailable','failed'].includes(msg.state)
          ? msg.state : 'unknown'
        device.vendorNotify = { ...device.vendorNotify, [msg.channel]: state }
        recordDiag({ kind: 'vendor-state', channel: msg.channel, state })
        broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        break
      }
      case 'snapshot-cancel':
        cancelSnapshots()
        break
      case 'remote-402-cancel':
        if (typeof pairStatus.stream === 'number') discardHeld()
        gestures.cancelRemote402()
        broadcast({ type: 'remote-402-cancel', pressId: remotePressId })
        remotePressId = null
        break
      case 'key':
        if (msg.source === 'bth-402' && (!device.channels.remote402 || msg.page !== 12)) break
        if (msg.source === 'direct-input' && (!device.connected || !device.channels.directInput ||
            (selected && selected.revision !== '011B') || msg.page !== 12 || !directUsages.has(msg.usage) ||
            msg.customSig || !['down', 'up'].includes(msg.edge))) break
        // Pick only on actual press. Multiple native interfaces can describe
        // one press, even when their delivery times are farther apart than the
        // gesture debounce window. Never pair a release across interfaces.
        if ((selected?.revision === '011B' || msg.source === 'direct-input' || nativeOwner === 'direct-input') &&
            msg.page === 12 && nativeSources.has(msg.source) && directUsages.has(msg.usage)) {
          if (!nativeOwner && msg.edge === 'down') nativeOwner = msg.source
          if (msg.source !== nativeOwner) break
        }
        if (msg.source === 'hid-poll' && (nativeOwner || learnButtonId)) break
        if (msg.source === 'hid-poll' && device.connected && device.channels.directInput && !pairStatus.stream &&
            !pairStatus.stateOnly && msg.edge === 'down' && msg.page === 12 && [66, 67, 68, 69].includes(msg.usage)) {
          reportPairs({ ...pairStatus, stateOnly: true })
        }
        if (msg.source === 'bth-402' || msg.source === 'direct-input' || (device.connected && msg.page === 12 &&
            ((msg.source === 'raw-hid' && device.channels.rawInput) || (msg.source === 'hid-col02' && device.channels.hidCol02)))) observeReport(msg)
        if (previewOwner) break
        if (msg.source !== 'hid-poll' && msg.source !== 'atvv' && samplePressId != null) cancelSnapshots()
        if (!device.connected) {
          device.connected = true
          broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        }
        gestures.handleKey(msg)
        break
      case 'diag-counters': {
        let changed = diagCounters.matchedRaw !== Number(msg.matchedRaw)
        for (const name of ['headerOnly', 'consumerReports', 'snapshotReads', 'snapshotIncomplete', 'snapshotHits', 'snapshotErrors',
          'cRequests', 'cMatched263', 'cMatched402', 'cQueryFailures',
          'directReady', 'directAcquires', 'directEvents', 'directRejected', 'directReads', 'directHits', 'directErrors',
          'remote402Packets', 'remote402Short', 'remote402Unknown', 'remote402Keys', 'remote402Malformed', 'remote264Keys']) {
          // A local DirectInput state check changes no input by itself. Do not
          // rewrite the diagnostic file continuously while the remote is idle.
          if (name !== 'directReads' && diagCounters[name] !== (Number(msg[name]) || 0)) changed = true
          diagCounters[name] = Number(msg[name]) || 0
        }
        diagCounters.totalRaw = Number(msg.totalRaw) || 0
        diagCounters.matchedRaw = Number(msg.matchedRaw) || 0
        const headers = diagCounters.remote402Short + diagCounters.headerOnly
        if (headers < headerBaseline || !device.channels.remote402) headerBaseline = headers
        if (headers > headerBaseline && !pairStatus.stream && !pairStatus.headersOnly) {
          reportPairs({ ...pairStatus, headersOnly: true })
        }
        if (changed) {
          recordDiag({ kind: 'diag-counters', ...diagCounters })
        }
        broadcast({ type: 'diag', diagCounters: { ...diagCounters } })
        break
      }
      case 'atvv-ctl': {
        diagCounters.blePackets += 1
        const hex = String(msg.hex || '')
        const parts = hex.split('-').map(x => Number.parseInt(x, 16))
        if (device.connected && ((parts[0] === 0x0B && parts.length >= 3) ||
            (parts[0] === 0x04 && parts.length >= 3) || parts[0] === 0x08)) {
          clearHandshake()
          awaitingReconnect = false
          if (!device.channels.atvv) {
            device.channels.atvv = true
            broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
          }
        }
        if (parts[0] === 0x0B && parts.length >= 3) {
          atvvVersion = parts[1]
        } else if (parts[0] === 0x04 && parts.length >= 3) {
          if (parts.length >= 4) atvvVersion = Math.max(atvvVersion, 1)
          lastAtvvStream = { codecId: parts[2] === 0x01 ? 0x01 : 0x02, streamId: Number.isFinite(parts[3]) ? parts[3] : null }
          if (activeVoice) {
            activeVoice.adpcmState.codecId = lastAtvvStream.codecId
            if (lastAtvvStream.streamId !== null) activeVoice.adpcmState.streamTag = lastAtvvStream.streamId
          }
        } else if (parts[0] === 0x0A && parts.length >= 6) {
          const predOffset = parts.length >= 7 ? 4 : 3
          const stepOffset = parts.length >= 7 ? 6 : 5
          if (Number.isFinite(parts[predOffset]) && Number.isFinite(parts[predOffset + 1]) && Number.isFinite(parts[stepOffset])) {
            const rawPred = (parts[predOffset] << 8) | parts[predOffset + 1]
            const predictor = rawPred & 0x8000 ? rawPred - 0x10000 : rawPred
            const stepIndex = Math.max(0, Math.min(88, parts[stepOffset]))
            if (activeVoice) {
              activeVoice.adpcmState.predictor = predictor
              activeVoice.adpcmState.stepIndex = stepIndex
            }
            lastAtvvSync = { predictor, stepIndex, ts: Date.now() }
          }
        } else if (parts[0] === 0x00 || parts[0] === 0x0E) {
          if (activeVoice) activeVoice.atvvStopped = true
          if (drainingVoice) {
            drainingVoice.atvvStopped = true
            drainingVoice.wakeDrain?.()
          }
        }
        recordDiag({ kind: 'atvv-ctl', hex })
        broadcast({ type: 'diag', diagCounters: { ...diagCounters } })
        break
      }
      case 'vendor-hid':
      case 'ble-notify': {
        if (msg.type === 'vendor-hid') diagCounters.vendorPackets += 1
        else {
          diagCounters.blePackets += 1
          if (msg.char === 'ae42' || msg.char === 'bfc5') diagCounters[msg.char + 'Packets']++
        }
        const rawHex = String(msg.type === 'ble-notify' ? (msg.hex || '') : (msg.rawHex || ''))
        recordDiag({ kind: msg.type, source: msg.source || msg.char, page: msg.page, usage: msg.usage, ts: msg.ts })
        broadcast({ type: 'diag', diagCounters: { ...diagCounters } })
        if (previewOwner) break
        const bodyHex = msg.type === 'vendor-hid' ? rawHex.replace(/^[0-9A-F]{2}-/i, '') : rawHex
        if (!bodyHex || /^(00-)*00$/i.test(bodyHex)) break
        const customSig = msg.type === 'ble-notify'
          ? `ble:${msg.char}:${rawHex}`
          : `vendor:${msg.source || msg.page}:${rawHex}`
        const learned = store.getSettings().learnedKeys || {}
        if (!learnButtonId && !Object.hasOwn(learned, customSig)) break
        if (!device.connected) {
          device.connected = true
          broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        }
        gestures.handleKey({
          source: msg.type,
          customSig,
          edge: 'down',
          dshForeground: msg.dshForeground !== false,
          ts: msg.ts || Date.now(),
        })
        if (!disposed) {
          const pulseTimer = setTimeout(() => {
            customPulseTimers.delete(pulseTimer)
            if (!disposed) {
              gestures.handleKey({
                source: msg.type,
                customSig,
                edge: 'up',
                dshForeground: msg.dshForeground !== false,
                ts: Date.now(),
              })
            }
          }, 40)
          customPulseTimers.add(pulseTimer)
        }
        break
      }
      case 'audio':
        handleAudioPacket(msg)
        break
      case 'log':
        if (msg.level === 'error') {
          device.lastError = String(msg.msg || '')
          broadcast({ type: 'device', device: { ...device, channels: { ...device.channels } } })
        }
        recordDiag({ kind: 'log', level: msg.level, msg: String(msg.msg || '') })
        break
    }
  }

  function makeHelper(target) {
    const epoch = generation
    return helperFactory({
      profileDir: ctx.profileContext.dir, target,
      getSettings: () => store.getSettings(),
      onEvent: msg => {
        if (epoch !== generation || !msg) return
        if (msg.source === 'bth-etw' || msg.channel === 'remote-402' || msg.channel === 'bth-etw') return
        if (msg.source === 'bth-402' || msg.type === 'remote-402-cancel') {
          if (!receiverCSelected() || msg.receiver !== 'selected-c' || !device.connected || !device.channels.remote402) return
          if (msg.type === 'key' && (msg.stream !== 402 || msg.page !== 12 || !directUsages.has(msg.usage) ||
              !['down','up'].includes(msg.edge) || msg.customSig || msg.vkey != null || msg.atvv)) return
        }
        handleDaemonEvent(msg)
      },
      onExit: () => {
        if (disposed || epoch !== generation) return
        if (device.initializing) earlyExits++
        if (earlyExits >= 3) device.lastError = 'Receiver unavailable'
        markHelperOffline()
        if (startHardware && !reconnecting && earlyExits < 3) {
          restartTimer = setTimeout(() => {
            restartTimer = null
            if (!disposed && epoch === generation && selected) {
              beginStartup()
              void helper.start()
            }
          }, 3000)
        }
      },
    })
  }
  let helper = startHardware ? null : makeHelper(null)

  async function start() {
    void refreshCloudAvailability().catch(() => {})
    void refreshLlmCatalog().catch(() => {})
    const initSettings = store.getSettings()
    void Promise.resolve(senseVoice.setPrecision?.(targetPrecisionFor(initSettings)))
      .then(() => senseVoice.inspect())
      .then(ok => {
        if (ok && startHardware && !disposed && ['sensevoice-local', 'sensevoice-fp32'].includes(store.getSettings().sttMode)) {
          void senseVoice.ensureWorker().catch(() => {})
        }
      }).catch(() => {})
    if (startHardware) await selectRemote(undefined).catch(() => {})
  }

  async function handleAction(body, signal) {
    const action = body?.action
    switch (action) {
      case 'status':
        await Promise.all([refreshCloudAvailability(), refreshLlmCatalog()])
        return buildStatus()
      case 'refreshLlmModels': {
        await refreshLlmCatalog()
        const status = buildStatus()
        broadcast({ type: 'status-sync', status })
        return status
      }
      case 'refreshRemotes': return selectRemote(undefined)
      case 'setReceiverC': return setReceiverC(body.id, body.enabled)
      case 'enableSelectedInput': return requestInputEnable(body.id, signal)
      case 'selectRemote':
        if (typeof body.id !== 'string') throw new Error('Remote no longer paired')
        return selectRemote(body.id)
      case 'buttonPreview': {
        const owner = body.owner
        if (typeof owner !== 'string' || !/^[\da-f-]{36}$/i.test(owner)) throw new Error('Invalid preview id')
        if (body.mode === 'end') {
          if (previewOwner === owner) stopPreview()
          return { testing: Boolean(previewOwner) }
        }
        if (body.mode === 'start' && !previewOwner) {
          if (activeVoice || learnButtonId || !helper || receiverChange || reconnecting) throw new Error('Receiver busy')
          resetInput()
          previewOwner = owner
          clearPairs()
        }
        if (!['start', 'keep'].includes(body.mode) || previewOwner !== owner) throw new Error('Button preview unavailable')
        clearTimeout(previewTimeout)
        previewTimeout = setTimeout(stopPreview, 10000)
        return { testing: true, pairStatus }
      }
      case 'poll': {
        const sinceSeq = Number.isInteger(body.sinceSeq) && body.sinceSeq >= 0 ? body.sinceSeq : -1
        const rawWait = body.waitMs === undefined ? 12000 : Number(body.waitMs)
        const waitMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(25000, rawWait)) : 12000
        if (sinceSeq < 0 || sinceSeq > eventSeq) {
          return { seq: eventSeq, events: [{ type: 'status-sync', status: buildStatus(), reset: true }] }
        }
        const immediate = collectSince(sinceSeq)
        if (immediate.length > 0 || waitMs === 0 || disposed || signal?.aborted) {
          return { seq: eventSeq, events: immediate }
        }
        await new Promise(resolve => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            clearTimeout(timer)
            pollWaiters.delete(finish)
            signal?.removeEventListener?.('abort', finish)
            resolve()
          }
          const timer = setTimeout(finish, waitMs)
          pollWaiters.add(finish)
          signal?.addEventListener?.('abort', finish, { once: true })
        })
        return { seq: eventSeq, events: collectSince(sinceSeq) }
      }
      case 'saveSettings': {
        if (receiverChange) throw new Error('Receiver busy')
        const prevSttMode = store.getSettings().sttMode
        resetInput()
        await store.update({ ...body.settings, remoteId: store.getSettings().remoteId, receiverCId: store.getSettings().receiverCId })
        await Promise.all([refreshCloudAvailability(), refreshLlmCatalog()])
        const nextSttMode = store.getSettings().sttMode
        if (nextSttMode !== prevSttMode && typeof senseVoice.setPrecision === 'function') {
          await senseVoice.setPrecision(targetPrecisionFor(store.getSettings()))
        }
        const status = buildStatus()
        broadcast({ type: 'status-sync', status })
        return status
      }
      case 'resetBindings': {
        if (receiverChange) throw new Error('Receiver busy')
        resetInput()
        await store.update({ bindings: cloneDefaultBindings(), learnedKeys: {}, voiceButtonId: 'voice', voiceInteractionMode: 'mode1' })
        const status = buildStatus()
        broadcast({ type: 'status-sync', status })
        return status
      }
      case 'armLearn':
        if (previewOwner || !helper || receiverChange) throw new Error('Receiver busy')
        resetInput()
        deferLearn = body.defer === true
        learnButtonId = REMOTE_BUTTON_IDS.includes(body.buttonId) ? body.buttonId : null
        return buildStatus()
      case 'prepareModel':
        void senseVoice.prepare()
        return buildStatus()
      case 'cancelPrepare':
        senseVoice.cancelPrepare()
        return buildStatus()
      case 'summon':
        helper?.summon()
        return { ok: true }
      case 'reconnect':
        if (activeVoice || learnButtonId || previewOwner || receiverChange) throw new Error('Receiver busy')
        if (startHardware) {
          const previous = selected?.id
          const refreshed = await selectRemote(undefined)
          if (!previous || previous !== selected?.id || paired.find(r => r.id === previous)?.inputState === 'disabled') return refreshed
          if (activeVoice || learnButtonId || previewOwner || receiverChange) throw new Error('Receiver busy')
        }
        await reconnectHelper()
        {
          const status = buildStatus()
          broadcast({ type: 'status-sync', status })
          return status
        }
      default:
        throw new Error(`Unknown tvRemote action: ${String(action)}`)
    }
  }

  function createEventStream(request) {
    assertOwnerHeaders(request, false)
    let controllerRef = null
    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller
        clients.add(controller)
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'status-sync', status: buildStatus() })}\n\n`))
        request.signal?.addEventListener('abort', () => {
          clients.delete(controller)
          try { controller.close() } catch {}
        }, { once: true })
      },
      cancel() {
        if (controllerRef) clients.delete(controllerRef)
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      },
    })
  }

  async function dispose() {
    inventoryAbort.abort()
    clearTimeout(startupTimer)
    clearTimeout(heldReport?.timeout)
    clearTimeout(recoveryTimer)
    clearTimeout(sampleTimeout)
    clearTimeout(previewTimeout)
    previewOwner = null
    clearHandshake()
    disposed = true
    if (diagFlushTimer) {
      clearTimeout(diagFlushTimer)
      diagFlushTimer = null
    }
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (drainingVoice) {
      const dv = drainingVoice
      drainingVoice = null
      dv.wakeDrain?.()
      dv.sliding.cancel()
    }
    if (activeVoice) {
      if (activeVoice.atvvWaitTimer) clearTimeout(activeVoice.atvvWaitTimer)
      activeVoice.sliding.cancel()
      activeVoice = null
    }
    for (const timer of customPulseTimers) clearTimeout(timer)
    customPulseTimers.clear()
    gestures.dispose()
    wakePollers()
    for (const writer of [...clients]) {
      try { writer.close() } catch {}
    }
    clients.clear()
    await Promise.allSettled([
      helper?.dispose(), receiverChange, inventoryPending,
      senseVoice.dispose(),
      store.settled(),
    ])
  }

  return {
    start,
    handleAction,
    createEventStream,
    buildStatus,
    handleDaemonEvent,
    store,
    syncLlmCatalog,
    dispose,
  }
}

export function apply(ctx) {
  let aiScope = null
  const runtime = createTvRemoteRuntime(ctx, { getLlmScope: () => aiScope })
  ctx.inject?.(['llm', 'modelController'], scope => scope.effect(() => {
    aiScope = scope
    runtime.syncLlmCatalog()
    return () => {
      aiScope = null
      runtime.syncLlmCatalog()
    }
  }))
  void runtime.start().catch(() => {})
  ctx.effect(() => {
    const disposePost = ctx.connection.fetch.register({
      path: MANAGEMENT_ROUTE,
      methods: ['POST'],
      requestBody: 'streaming',
      async fetch(request) {
        try {
          const body = await parseOwnerRequest(request)
          return reply(await runtime.handleAction(body, request.signal))
        } catch (error) {
          const status = [403, 405, 413].includes(error?.status) ? error.status : 400
          return reply({ error: error instanceof Error ? error.message : '操作失败。' }, status)
        }
      },
    })
    const disposeEvents = ctx.connection.fetch.register({
      path: EVENTS_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          return runtime.createEventStream(request)
        } catch (error) {
          const status = error?.status === 403 ? 403 : 400
          return reply({ error: error instanceof Error ? error.message : '拒绝访问。' }, status)
        }
      },
    })
    return async () => {
      await Promise.all([disposePost(), disposeEvents(), runtime.dispose()])
    }
  }, 'tv-remote: hardware daemon, sliding STT, and owner routes')
}
