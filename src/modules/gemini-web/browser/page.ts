import type { BrowserCall, RemoteModel } from './index.ts'
import type { Failure } from './opencli.ts'

export type Request = Pick<BrowserCall, 'identity' | 'model' | 'text' | 'meta' | 'effort'>
export type Snapshot = { identity: string; hint: string; models: RemoteModel[] }
export type Command = { op: 'start'; input: Request } | { op: 'read'; offset: number } | { op: 'verify' } | { op: 'release' }

// Both exports are serialized independently by OpenCLI. All runtime dependencies
// stay inside these functions, including after TS stripping and bundling.
export async function install(key: string, attribution: Record<string, string>, web = false, image = false) {
  const scope = window as any
  const slot = Symbol.for(key)
  const sameOrigin = () => location.origin === 'https://gemini.google.com' && window.top === window
  let path = image && web && location.pathname === '/image' ? '/image' : '/app'
  if (!sameOrigin() || location.pathname !== path) return { error: 'AUTH' }
  if (scope[slot]) return { error: 'STALE' }
  const fail = (code: Failure): never => { throw code }
  const classify = (err: any): Failure => {
    if (typeof err === 'string' && ['AUTH','STALE','PROTOCOL','RATE_LIMIT','OFFLINE','TIMEOUT','ABORTED'].includes(err)) return err as Failure
    if (err?.name === 'AbortError') return 'ABORTED'
    if (err?.name === 'TimeoutError') return 'TIMEOUT'
    if (err?.name === 'TypeError') return 'OFFLINE'
    return 'PROTOCOL'
  }
  const parse = (line: string) => {
    try { return JSON.parse(line) } catch { fail('PROTOCOL') }
  }
  const controller = new AbortController()
  const idleMs = 45000
  const discoveryMs = 120000 // No caller can send a heartbeat until install returns.
  let expires: ReturnType<typeof setTimeout>
  let idle: ReturnType<typeof setTimeout>
  let cancelDiscovery: ((reason: Failure) => void) | undefined
  let error: Failure | undefined
  let done = false
  let started = false
  let text = ''
  let published = 0
  let meta: string[] | undefined
  const stop = (reason: Failure) => {
    error ??= reason
    clearTimeout(expires)
    clearTimeout(idle)
    cancelDiscovery?.(error)
    controller.abort()
    text = ''
    meta = undefined
  }
  const dispose = () => {
    window.removeEventListener?.('pagehide', dispose)
    if (scope[slot] === dispatch) delete scope[slot]
    stop('ABORTED')
  }
  const finishWithError = (reason: Failure) => {
    if (error) return
    stop(reason)
    // Let the next poll observe the failure, even if the host missed a heartbeat.
    idle = setTimeout(dispose, idleMs)
  }
  const heartbeat = () => {
    clearTimeout(idle)
    idle = setTimeout(() => finishWithError('TIMEOUT'), idleMs)
  }
  // Only a selected Google account control or the signed-in email is evidence.
  // FdrFJe / session values change on navigation and must never identify a user.
  const account = () => {
    if (!scope.WIZ_global_data?.SNlM0e) fail('AUTH')
    const anchor = document.querySelector('a[href^="https://accounts.google.com/SignOutOptions"]')
    const email = (x: unknown) => typeof x === 'string' ? x.match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i)?.[0]?.toLowerCase() : undefined
    const label = email(anchor?.getAttribute('aria-label'))
    const boot = email(scope.WIZ_global_data.oPEP7c)
    if (label && boot && label !== boot) fail('STALE')
    const gaia = anchor?.getAttribute('data-obfuscated-gaia-id') || anchor?.getAttribute('data-gaia-id')
    if (gaia && /^[a-zA-Z0-9_-]{10,64}$/.test(gaia)) return `id/${gaia}`
    if (label || boot) return `email/${label || boot}`
    return fail('AUTH')
  }
  let selected: string
  const initialAuth = scope.WIZ_global_data?.SNlM0e
  const verify = () => {
    if (scope[slot] !== dispatch || controller.signal.aborted || !sameOrigin() || account() !== selected ||
        scope.WIZ_global_data.SNlM0e !== initialAuth) fail('STALE')
    // Only a newly opened web chat may acquire a conversation URL. Pin it once.
    if (location.pathname !== path) {
      const enteringStudio = image && path === '/app' && location.pathname === '/image'
      const conversation = (path === '/app' || (image && path === '/image')) &&
        (image ? /^\/(?:app|image)\/[a-zA-Z0-9_-]{1,128}$/ : /^\/app\/[a-zA-Z0-9_-]{1,128}$/).test(location.pathname)
      if (web !== true || !snapshot || !(enteringStudio || conversation)) fail('STALE')
      path = location.pathname
    }
  }
  const post = async (route: string, data: unknown, headers: Record<string, string>) => {
    verify()
    const response = await fetch('/_/BardChatUi/data/' + route, {
      method: 'POST', signal: controller.signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { ...attribution, 'X-Same-Domain': '1', 'x-goog-ext-73010989-jspb': '[0]', ...headers },
      body: new URLSearchParams({ 'f.req': JSON.stringify(data), at: scope.WIZ_global_data.SNlM0e }),
    })
    verify()
    if (response.status === 429) fail('RATE_LIMIT')
    if (response.status === 401 || response.status === 403 || response.redirected) fail('AUTH')
    if (response.status >= 500) fail('OFFLINE')
    if (!response.ok || !response.body) fail('PROTOCOL')
    return response.body!
  }
  // Wire format: anti-XSSI prelude, optional decimal length records, then
  // newline-delimited arrays of events. A transport chunk is never a frame.
  async function frames(body: ReadableStream<Uint8Array>, consume: (record: any[]) => void) {
    const reader = body.getReader()
    const cancel = () => { void reader.cancel().catch(() => {}) }
    controller.signal.addEventListener('abort', cancel, { once: true })
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let pending = '', needsData = false, seen = false
    const line = (raw: string) => {
      const value = raw.trim()
      if (!value || (!seen && value === ")]}'")) return
      if (/^\d+$/.test(value)) { if (needsData) fail('PROTOCOL'); needsData = true; return }
      const list = parse(value)
      if (!Array.isArray(list)) fail('PROTOCOL')
      needsData = false
      for (const record of list) {
        if (!Array.isArray(record)) fail('PROTOCOL')
        if (record[0] !== 'wrb.fr' && record[0] !== 'er') continue
        seen = true
        if (record[0] === 'er' || (!record[2] && record[5])) {
          const code = JSON.stringify(record[5] ?? record.slice(1))
          if (/\b(429|1037|1152)\b/.test(code)) fail('RATE_LIMIT')
          if (/\b(401|403)\b/.test(code)) fail('AUTH')
          fail('PROTOCOL')
        }
        if (record[2]) consume(record)
      }
    }
    try {
      for (;;) {
        const result = await reader.read()
        if (controller.signal.aborted) fail(error ?? 'ABORTED')
        if (result.done) { pending += decoder.decode(); break }
        pending += decoder.decode(result.value, { stream: true })
        if (pending.length > 16 * 1024 * 1024) fail('PROTOCOL')
        const lines = pending.split('\n')
        pending = lines.pop()!
        for (const part of lines) line(part)
      }
      if (pending) line(pending)
      if (!seen || needsData) fail('PROTOCOL')
    } finally {
      controller.signal.removeEventListener('abort', cancel)
      reader.releaseLock()
    }
  }
  async function discover(): Promise<RemoteModel[]> {
    const stream = await post('batchexecute?rpcids=otAQ7b&hl=en&rt=c&source-path=%2Fapp',
      [[['otAQ7b', '[1]', null, 'generic']]], { 'x-goog-ext-525001261-jspb': '[1,null,null,null,null,null,null,null,[4]]' })
    let rows: any[] = [], tier: number[] = [], features: number[] = []
    await frames(stream, record => {
      if (record[1] !== 'otAQ7b') return
      const status = parse(record[2])
      if (!Array.isArray(status?.[15])) return
      rows = status[15].filter(Array.isArray)
      tier = Array.isArray(status[16]) ? status[16] : []
      features = Array.isArray(status[17]) ? status[17] : []
    })
    // Account flags (Gemini-API AvailableModel.compute_capacity). Flags 21/22
    // use a different header slot which this wire version cannot represent.
    if (tier.includes(21) || tier.includes(22)) fail('PROTOCOL')
    const capacity = features.includes(115) ? 4 : tier.includes(16) || features.includes(106) ? 3 :
      tier.includes(8) || features.includes(19) || rows.some(e => e[0] === '95a4c0abcba24364') ? 2 :
      rows.some(e => ['9d8ca3786ebdfbea', 'fbb127bbb056c959', 'cf41b0e0dd7d53e5'].includes(e[0])) ? 1 : 0
    if (!capacity) fail('PROTOCOL')
    const models = new Map<string, RemoteModel>()
    for (const row of rows) {
      const id = row[0], num = row[17] ?? row[9]
      const name = [row[19], row[12], row[11], row[1]].find(x =>
        typeof x === 'string' && /^[\p{L}\d][\p{L}\d ._+()-]{0,47}$/u.test(x) && x.split(' ').length <= 5)
      if (typeof id !== 'string' || !/^[0-9a-f]{16}$/i.test(id) || !name || !Number.isSafeInteger(num) || num <= 0) continue
      if (models.has(id)) fail('PROTOCOL')
      models.set(id, { id, name, num, capacity })
    }
    if (!models.size) fail('PROTOCOL')
    return [...models.values()]
  }
  function validMeta(value: any) {
    return Array.isArray(value) && value.length === 3 && ['c_', 'r_', 'rc_'].every((prefix, i) =>
      typeof value[i] === 'string' && value[i].startsWith(prefix) && /^[a-zA-Z0-9_.-]{1,128}$/.test(value[i].slice(prefix.length)))
  }
  let snapshot: Snapshot
  async function generate(input: Request) {
    const model = snapshot.models.find(m => m.id === input.model.id && m.num === input.model.num && m.capacity === input.model.capacity && m.name === input.model.name)
    if (!model || input.identity !== snapshot.identity) return fail('STALE')
    if (input.meta !== undefined && !validMeta(input.meta)) fail('PROTOCOL')
    const level = new Map([['off', 0], ['low', 1], ['medium', 4], ['high', 2]]).get(input.effort ?? 'low')
    if (level === undefined) fail('PROTOCOL')
    const id = crypto.randomUUID().toUpperCase()
    const info: any[] = [1, null, null, null, model.id, null, null, 0, [4], null, null, model.capacity]
    const fields = Array(81).fill(null)
    // Always temporary. The short off format is extended to carry the same
    // temporary flag, and deliberately omits the thinking header and level.
    fields[45] = 1
    if (level === 0) {
      fields.length = 46
      fields[0] = [input.text]
      fields[2] = input.meta ?? null
      fields[3] = model.name
    } else {
      info[8] = [4, 5, 6, 8]
      info.push(null, null, model.num, level, crypto.randomUUID().toUpperCase())
      Object.assign(fields, {
        0: [input.text, 0, null, null, null, null, 0], 1: ['en'],
        2: input.meta ?? ['', '', '', null, null, null, null, null, null, ''],
        6: [1], 7: 1, 10: 1, 11: 0, 17: [[0]], 18: 0, 27: 1, 30: [4],
        41: [1], 53: 0, 59: id, 61: [], 68: 1, 79: model.num, 80: level,
      })
    }
    const route = 'assistant.lamda.BardFrontendService/StreamGenerate?hl=en&rt=c&_reqid=' + (10000 + Math.floor(Math.random() * 85000))
    const stream = await post(route, [null, JSON.stringify(fields)], {
      'x-goog-ext-525001261-jspb': JSON.stringify(info),
      'x-goog-ext-73010990-jspb': level ? '[0,0,0]' : '[0]',
      ...(level ? { 'x-goog-ext-525005358-jspb': JSON.stringify([id, 1]) } : {}),
    })
    await frames(stream, record => {
      const payload = parse(record[2])
      const candidate = payload?.[4]?.[0]
      if (!Array.isArray(candidate)) return
      const next = candidate[1]?.[0]
      const refs = [payload[1]?.[0], payload[1]?.[1], candidate[0]]
      if (validMeta(refs)) {
        if ((input.meta && input.meta[0] !== refs[0]) || (meta && meta[0] !== refs[0])) fail('STALE')
        meta = refs
      }
      if (typeof next !== 'string' || !next) return
      if (next.length > 4 * 1024 * 1024 || !next.startsWith(text.slice(0, published))) fail('PROTOCOL')
      text = next
    })
    verify()
    if (!text.trim() || !text.isWellFormed() || !meta) fail('PROTOCOL')
  }
  function dispatch(cmd: Command) {
    if (cmd.op === 'release') { dispose(); return { ok: true } }
    try {
      if (error) return { error }
      if (!snapshot) return { error: 'STALE' }
      verify()
      heartbeat()
      if (cmd.op === 'verify') return { ok: true }
      if (cmd.op === 'start') {
        // OpenCLI may replay evaluate. Reserve synchronously before the first await.
        if (!started) {
          started = true
          expires = setTimeout(() => finishWithError('TIMEOUT'), 610000)
          generate(cmd.input).catch(err => finishWithError(classify(err))).finally(() => {
            clearTimeout(expires)
            done = true
          })
        }
        return { ok: true }
      }
      if (!started || cmd.op !== 'read' || cmd.offset < 0 || cmd.offset > published) fail('PROTOCOL')
      // Offset-based reads are idempotent. Keep a small mutable suffix until EOF.
      let end = Math.max(published, Math.min(cmd.offset + 32768, text.length - (done ? 0 : 8)))
      if (end > published && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
      published = end
      const final = done && end === text.length
      return { delta: text.slice(cmd.offset, end), done: final, ...(final ? { meta } : {}) }
    } catch (err) { finishWithError(classify(err)); return { error } }
  }
  scope[slot] = dispatch
  window.addEventListener?.('pagehide', dispose)
  try {
    selected = account()
    // Release must settle install even while digest or a transport ignores abort.
    expires = setTimeout(() => stop('TIMEOUT'), discoveryMs)
    const hash = crypto.subtle.digest('SHA-256', new TextEncoder().encode('gemini-web/v1/' + selected))
    const cancelled = new Promise<never>((_, reject) => { cancelDiscovery = reject })
    const digest = await Promise.race([hash, cancelled])
    const identity = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    const models = await Promise.race([discover(), cancelled])
    verify()
    snapshot = { identity, hint: `Google · ${identity.slice(0, 8)}`, models }
    clearTimeout(expires)
    heartbeat()
    return snapshot
  } catch (err) {
    const reason = error ?? classify(err)
    dispose()
    return { error: reason }
  } finally { cancelDiscovery = undefined }
}

export function command(key: string, cmd: Command) {
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return { error: 'STALE' }
  const handle = (window as any)[Symbol.for(key)]
  return typeof handle === 'function' ? handle(cmd) : { error: 'STALE' }
}
