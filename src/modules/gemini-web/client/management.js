import { en } from './locales.js'

export const modes = ['stream', 'chat', 'task']
export const efforts = ['off', 'low', 'medium', 'high']
export const imageModes = { generation: ['auto', 'chat', 'task'], editing: ['auto', 'task'] }
export const imageDefaults = {
  enabled: false, profile: '', port: 17868, timeout: 600, generation: 'auto', editing: 'auto',
  running: false, baseURL: 'http://127.0.0.1:17868/v1', models: ['gemini-web-image'], queue: 0,
}
export const colabDefaults = {
  enabled: false, profile: '', port: 17869, budgetUnits: 1000, staleMinutes: 3, idleMinutes: 10,
  autoDisconnect: false, trackerUrl: '', running: false, webhookURL: 'http://127.0.0.1:17869/v1/colab/heartbeat',
  computeUnits: 1000, unitsSource: 'estimated', totalBurnRate: 0, estimatedHoursLeft: null,
  lastSyncedAt: 0, runs: [], alerts: [],
}

// Send only the six settings, never the snapshot or any credentials it might contain.
export function imageSettings(image, values, accounts) {
  const { enabled, profile, generation, editing } = values
  const port = Number(values.port)
  const timeout = Number(values.timeout)
  if (typeof enabled !== 'boolean' || typeof profile !== 'string'
    || (enabled && !accounts.some(a => a.enabled && a.profile === profile))
    || !Number.isInteger(port) || port < 1024 || port > 65535
    || !Number.isInteger(timeout) || timeout < 60 || timeout > 1200
    || !imageModes.generation.includes(generation) || !imageModes.editing.includes(editing)) return null
  const settings = { enabled, profile, port, timeout, generation, editing }
  const retry = image.enabled && !image.running
  return retry || Object.keys(settings).some(key => settings[key] !== image[key])
    ? { action: 'image-settings', ...settings } : null
}

function validTrackerUrl(value) {
  if (typeof value !== 'string' || value.length > 512) return false
  if (value === '') return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname))
  } catch {
    return false
  }
}

export function colabSettings(colab, values, accounts) {
  const { enabled, profile, autoDisconnect } = values
  const num = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) ? Number(value) : NaN
  const port = num(values.port)
  const budgetUnits = num(values.budgetUnits)
  const staleMinutes = num(values.staleMinutes)
  const idleMinutes = num(values.idleMinutes)
  const trackerUrl = typeof values.trackerUrl === 'string' ? values.trackerUrl.trim() : ''
  if (typeof enabled !== 'boolean' || typeof profile !== 'string' || typeof autoDisconnect !== 'boolean'
    || (enabled && !accounts.some(a => a.enabled && a.profile === profile))
    || !Number.isInteger(port) || port < 1024 || port > 65535
    || !Number.isInteger(budgetUnits) || budgetUnits < 0 || budgetUnits > 100000
    || !Number.isInteger(staleMinutes) || staleMinutes < 1 || staleMinutes > 60
    || !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 120
    || !validTrackerUrl(trackerUrl)) return null
  const settings = { enabled, profile, port, budgetUnits, staleMinutes, idleMinutes, autoDisconnect, trackerUrl }
  const retry = colab.enabled && !colab.running
  return retry || Object.keys(settings).some(key => settings[key] !== colab[key])
    ? { action: 'colab-settings', ...settings } : null
}

export function formatColabDiagnostic(run, alerts = []) {
  const hw = run.hardware || {}
  const unconfirmed = ['blocked', 'pending'].includes(run.status)
  const stale = alerts.some(a => a.runId === run.id && a.code === 'HEARTBEAT_LOST')
  const lines = [
    `### Colab Run: ${run.name} (\`${run.id}\`)`,
    unconfirmed ? `- **Status**: ${run.status} | **Submitted**: ${run.status === 'pending'} | **First heartbeat**: not received | **Requested**: ${hw.gpu}`
      : `- **Status**: ${stale ? 'unknown (last reported running)' : run.status} | **Source**: ${run.source} | **Duration**: ${Number(run.durationMinutes ?? 0).toFixed(1)} min | **Consumed**: ${Number(run.consumedUnits ?? 0).toFixed(2)} CU`,
    ...(run.updatedAt ? [`- **${unconfirmed ? 'Launch attempt' : 'Last update'}**: ${new Date(run.updatedAt).toISOString()}`] : []),
    ...(run.blocker ? [`- **Blocked by**: ${run.blocker}`] : []),
    ...(unconfirmed ? [] : [`- **Accelerator**: ${hw.gpu || 'Unknown'} (~${Number(hw.burnRatePerHour ?? 0).toFixed(2)} CU/h)`
      + (hw.gpuUtil !== undefined ? ` | **GPU Util**: ${hw.gpuUtil}%` : '')
      + (hw.vramUsedMB !== undefined && hw.vramTotalMB ? ` | **VRAM**: ${hw.vramUsedMB}/${hw.vramTotalMB} MB` : '')
      + (hw.diskFreeGB !== undefined ? ` | **Disk Free**: ${Number(hw.diskFreeGB).toFixed(1)} GB` : '')]),
  ]
  if (run.training) {
    const tr = run.training
    const metrics = [
      tr.epoch !== undefined ? `epoch ${tr.epoch}${tr.totalEpochs ? `/${tr.totalEpochs}` : ''}` : undefined,
      tr.step !== undefined ? `step ${tr.step}${tr.totalSteps ? `/${tr.totalSteps}` : ''}` : undefined,
      tr.loss !== undefined ? `loss=${tr.loss === null ? 'NaN' : tr.loss}` : undefined,
      tr.valLoss !== undefined ? `val_loss=${tr.valLoss === null ? 'NaN' : tr.valLoss}` : undefined,
      tr.lr !== undefined ? `lr=${tr.lr}` : undefined,
      tr.gradNorm !== undefined ? `grad_norm=${tr.gradNorm === null ? 'NaN' : tr.gradNorm}` : undefined,
    ].filter(Boolean)
    if (metrics.length) lines.push(`- **Training**: ${metrics.join(', ')}`)
  }
  if (run.checkpoint) {
    lines.push(`- **Checkpoint**: \`${run.checkpoint.path || 'none'}\` (Drive ${run.checkpoint.driveMounted ? 'mounted' : 'not mounted'})`)
  }
  const runAlerts = alerts.filter(a => a.runId === run.id)
  if (runAlerts.length) lines.push(`- **Alerts**: ${runAlerts.map(a => `${a.code} (${a.severity})`).join(', ')}`)
  if (run.traceback) lines.push('', '**Traceback**:', '```python', run.traceback, '```')
  return lines.join('\n')
}

export function errorKey(code) {
  const key = `geminiWeb.error.${code}`
  return Object.hasOwn(en, key) ? key : 'geminiWeb.error.FAILED'
}

export function validAlias(value) {
  const length = value.trim().length
  return length > 0 && length <= 32 && !/\p{C}/u.test(value)
}

export function accountPatch(account, draft) {
  const patch = {}
  for (const field of ['alias', 'mode', 'effort', 'timeout', 'tools']) {
    if (!Object.hasOwn(draft, field)) continue
    if (field === 'effort' && (draft.mode ?? account.mode) !== 'stream') continue
    let value = draft[field]
    if (field === 'mode' && !modes.includes(value)) return null
    if (field === 'alias') {
      if (!validAlias(value)) return null
      value = value.trim()
    }
    if (field === 'timeout') {
      value = Number(value)
      if (!Number.isInteger(value) || value < 30 || value > 600) return null
    }
    if (field === 'effort' && !efforts.includes(value)) return null
    if (field === 'tools' && typeof value !== 'boolean') return null
    if (value !== account[field]) patch[field] = value
  }
  return Object.keys(patch).length ? { action: 'update', profile: account.profile, ...patch } : null
}

const isString = value => typeof value === 'string'
const validModel = m => isString(m?.id) && isString(m.name) && typeof m.enabled === 'boolean'
const validAccount = a => isString(a?.profile) && isString(a.alias) && isString(a.hint)
  && typeof a.enabled === 'boolean' && typeof a.tools === 'boolean' && modes.includes(a.mode) && efforts.includes(a.effort)
  && Number.isFinite(a.timeout) && Array.isArray(a.models) && a.models.every(validModel)

const validImage = image => typeof image?.enabled === 'boolean' && isString(image.profile)
  && Number.isInteger(image.port) && Number.isInteger(image.timeout)
  && imageModes.generation.includes(image.generation) && imageModes.generation.includes(image.editing)
  && typeof image.running === 'boolean' && isString(image.baseURL) && Number.isInteger(image.queue)
  && [image.generationReady, image.editingReady].every(value => value === undefined || typeof value === 'boolean')
  && Array.isArray(image.models) && image.models.every(isString)
  && [image.error, image.stage, image.outputDir].every(value => value === undefined || isString(value))

const validColab = colab => typeof colab?.enabled === 'boolean' && isString(colab.profile)
  && Number.isInteger(colab.port) && Number.isInteger(colab.budgetUnits)
  && Number.isInteger(colab.staleMinutes) && Number.isInteger(colab.idleMinutes)
  && typeof colab.autoDisconnect === 'boolean' && isString(colab.trackerUrl)
  && typeof colab.running === 'boolean' && isString(colab.webhookURL)
  && typeof colab.computeUnits === 'number' && ['browser', 'estimated'].includes(colab.unitsSource)
  && typeof colab.totalBurnRate === 'number'
  && (colab.estimatedHoursLeft === null || typeof colab.estimatedHoursLeft === 'number')
  && Number.isFinite(colab.lastSyncedAt) && Array.isArray(colab.runs) && Array.isArray(colab.alerts)
  && [colab.error].every(value => value === undefined || isString(value))

export async function request(body, signal, onImageKey) {
  const url = new URL('api/alps-dsh/gemini-web', document.baseURI)
  const response = await fetch(url, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: {
      'Content-Type': 'application/json',
      ...(body?.action === 'colab-launch' ? { 'X-Alps-Colab-Launch': '1' } : {}),
    },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(data?.profiles) || !data.profiles.every(isString)
    || !Array.isArray(data.accounts) || !data.accounts.every(validAccount)
    || ((body.action.startsWith('image-') || data.image !== undefined) && !validImage(data.image))
    || (body.action === 'image-key' && (!isString(data.image?.key) || !data.image.key))
    || ((body.action.startsWith('colab-') || data.colab !== undefined) && !validColab(data.colab))
    || (body.action === 'colab-key' && (!isString(data.colab?.key) || !data.colab.key))) {
    const fallback = response.status === 403 ? 'FORBIDDEN' : response.ok ? 'PROTOCOL' : 'FAILED'
    throw Object.assign(new Error('Gemini Web request failed'), { code: data?.error || fallback, status: response.status })
  }
  // Even an unexpected key on status/rotate must never enter the shared React snapshot.
  if (data.image) {
    const key = data.image.key
    delete data.image.key
    if (body.action === 'image-key' && !signal.aborted) await onImageKey?.(key, signal)
  }
  if (data.colab) {
    const key = data.colab.key
    delete data.colab.key
    if (body.action === 'colab-key' && !signal.aborted) await onImageKey?.(key, signal)
  }
  return data
}

// On activation the settings UI can appear before the Host has mounted its route.
export async function initialStatus(signal) {
  const status = () => request({ action: 'status' }, signal)
  try {
    return await status()
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof TypeError) && error.code !== 'UNAVAILABLE'
      && ![404, 502, 503, 504].includes(error.status)) throw error
    if (['FORBIDDEN', 'AUTH', 'STORAGE', 'RATE_LIMIT'].includes(error.code)) throw error
    await new Promise(resolve => {
      const timer = setTimeout(done, 600)
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
    })
    signal.throwIfAborted()
    return status()
  }
}
