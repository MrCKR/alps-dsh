import { en } from './locales.js'

export const modes = ['stream', 'chat', 'task']
export const efforts = ['off', 'low', 'medium', 'high']
export const imageModes = { generation: ['auto', 'chat', 'task'], editing: ['auto', 'task'] }
export const imageDefaults = {
  enabled: false, profile: '', port: 17868, timeout: 600, generation: 'auto', editing: 'auto',
  running: false, baseURL: 'http://127.0.0.1:17868/v1', models: ['gemini-web-image'], queue: 0,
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

export async function request(body, signal, onImageKey) {
  const url = new URL('api/alps-dsh/gemini-web', document.baseURI)
  const response = await fetch(url, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(data?.profiles) || !data.profiles.every(isString)
    || !Array.isArray(data.accounts) || !data.accounts.every(validAccount)
    || ((body.action.startsWith('image-') || data.image !== undefined) && !validImage(data.image))
    || (body.action === 'image-key' && (!isString(data.image?.key) || !data.image.key))) {
    const fallback = response.status === 403 ? 'FORBIDDEN' : response.ok ? 'PROTOCOL' : 'FAILED'
    throw Object.assign(new Error('Gemini Web request failed'), { code: data?.error || fallback, status: response.status })
  }
  // Even an unexpected key on status/rotate must never enter the shared React snapshot.
  if (data.image) {
    const key = data.image.key
    delete data.image.key
    if (body.action === 'image-key' && !signal.aborted) await onImageKey?.(key, signal)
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
