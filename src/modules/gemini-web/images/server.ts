import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  normalizeMusicGenre,
  type ImageRequest, type MusicDuration, type MusicFormat, type MusicRequest, type MusicVocals,
  type VideoAspectRatio, type VideoDuration, type VideoFormat, type VideoRequest,
} from './types.ts'

export type ServerOptions = {
  port: number
  key: string
  run(input: ImageRequest): Promise<Uint8Array>
  runVideo?(input: VideoRequest): Promise<Uint8Array>
  runMusic?(input: MusicRequest): Promise<Uint8Array>
  models(): string[]
}

const host = '127.0.0.1'
const MiB = 1024 * 1024
const ratios = { '1:1': 1, '4:3': 4/3, '3:4': 3/4, '16:9': 16/9, '9:16': 9/16 }
const errors = {
  TIMEOUT: [504, 'Request timed out.'], NO_IMAGE: [502, 'Gemini returned no media output.'],
  NO_VIDEO: [502, 'Gemini returned no video.'], NO_MUSIC: [502, 'Gemini returned no music.'],
  DOWNLOAD: [502, 'Media download failed.'], UPLOAD: [502, 'Reference upload failed.'],
  INVALID: [400, 'Invalid request.'], UNSUPPORTED: [400, 'This model does not support the requested operation.'],
  PROTOCOL: [502, 'Unexpected Gemini response.'], DRAFT: [409, 'Gemini contains an unfinished draft.'],
  AUTH: [503, 'Gemini sign-in required.'], STALE: [503, 'Refresh the Gemini account.'],
  UNAVAILABLE: [503, 'Media model unavailable.'], BUSY: [429, 'Media service busy.'],
  OFFLINE: [503, 'Gemini is offline.'], RATE_LIMIT: [429, 'Gemini rate limit reached.'],
  ABORTED: [503, 'Request cancelled.'], FAILED: [502, 'Request failed.'],
} as const

// Only emit our own strings: browser errors can contain prompts, signed URLs and credentials.
class Invalid extends Error {
  status: number
  constructor(message: string, status = 400) { super(message); this.status = status }
}
function reply(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return
  res.setTimeout(30000)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
  res.end(JSON.stringify(body))
}
function reject(res: ServerResponse, status: number, code: string, message: string) {
  reply(res, status, { error: { message, code, type: status >= 500 ? 'server_error' : 'invalid_request_error' } })
}
function fail(res: ServerResponse, error: unknown) {
  if (error instanceof Invalid) return reject(res, error.status, 'INVALID', error.message)
  const code = (error as {code?: unknown})?.code
  const safe = typeof code === 'string' && Object.hasOwn(errors, code) ? code as keyof typeof errors : 'FAILED'
  const [status, message] = errors[safe]
  reject(res, status, safe, message)
}

function ratioOf(fields: Record<string, unknown>) {
  const sizes = [fields.size, fields.aspect_ratio, fields.ratio].filter(s => s !== undefined && s !== 'auto')
  if (!sizes.length) return 'auto'
  const match = sizes.length === 1 && typeof sizes[0] === 'string' && /^([1-9]\d{0,4})[x×:]([1-9]\d{0,4})$/i.exec(sizes[0])
  if (!match) throw new Invalid('Use one size or aspect_ratio: auto, WIDTHxHEIGHT, 1:1, 4:3, 3:4, 16:9 or 9:16.')
  // Log distance makes the nearest choice symmetric under width/height reversal.
  const aspect = Number(match[1]) / Number(match[2])
  const distance = (value: number) => Math.abs(Math.log(value / aspect))
  return Object.entries(ratios).reduce((a, b) => distance(a[1]) <= distance(b[1]) ? a : b)[0]
}

function validate(fields: Record<string, unknown>, models: string[]) {
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case 'model': case 'prompt': case 'size': case 'aspect_ratio': case 'ratio': continue
      case 'n': if (value === 1 || value === '1') continue; throw new Invalid('Only n=1 is supported.')
      case 'stream': if (value === false || value === 'false') continue; throw new Invalid('Streaming is unsupported.')
      case 'background': if (value === 'auto' || value === 'opaque') continue; throw new Invalid('Transparent backgrounds are unsupported.')
      case 'response_format': if (value === 'b64_json') continue; throw new Invalid('Only response_format=b64_json is supported.')
      case 'output_format': if (value === 'png') continue; throw new Invalid('Only still images are supported. Omit output_format or use png.')
      // dsh-image-gen sends compatibility hints. Gemini controls the actual quality and resolution.
      case 'quality': if (typeof value === 'string' && /^(auto|standard|hd|low|medium|high)$/.test(value)) continue; throw new Invalid('Invalid quality.')
      case 'user': if (typeof value === 'string' && value.length <= 256) continue; throw new Invalid('Invalid user.')
      case 'moderation': if (value === 'auto') continue; throw new Invalid('Only automatic moderation is supported.')
      default: throw new Invalid('Unsupported image parameter. No URLs, masks, animation, or streaming options are supported.')
    }
  }
  const {model = 'gemini-web-image', prompt} = fields
  if (typeof model !== 'string' || model === 'gemini-web-video' || model === 'gemini-web-music' || !models.includes(model)) throw new Invalid('Unknown model. See /v1/models.')
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) throw new Invalid('A prompt of 1–32000 characters is required.')
  return {model, prompt, ratio: ratioOf(fields)}
}

function videoRatioOf(fields: Record<string, unknown>): VideoAspectRatio {
  const sizes = [fields.size, fields.aspect_ratio, fields.ratio].filter(s => s !== undefined && s !== 'auto')
  if (!sizes.length) return '16:9'
  if (sizes.length !== 1 || typeof sizes[0] !== 'string') throw new Invalid('Use one video aspect_ratio: 16:9 or 9:16.')
  const raw = sizes[0].trim().toLowerCase()
  if (raw === '16:9' || raw === 'landscape' || raw === '1280x720') return '16:9'
  if (raw === '9:16' || raw === 'portrait' || raw === '720x1280') return '9:16'
  throw new Invalid('Video aspect_ratio must be 16:9 (landscape) or 9:16 (portrait).')
}

function videoDurationOf(value: unknown): VideoDuration {
  if (value === undefined) return '10s'
  if (value === 10 || value === '10' || value === '10s') return '10s'
  if (value === 15 || value === '15' || value === '15s') return '15s'
  throw new Invalid('Video duration must be 10s or 15s.')
}

function videoFormatOf(value: unknown): VideoFormat {
  if (value === undefined || value === 'video') return 'video'
  if (value === 'gif') return 'gif'
  throw new Invalid('Video format must be video or gif.')
}

function validateVideo(fields: Record<string, unknown>, models: string[]) {
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case 'model': case 'prompt': case 'duration': case 'aspect_ratio': case 'ratio': case 'size': case 'format': continue
      case 'response_format': if (value === 'b64_json') continue; throw new Invalid('Only response_format=b64_json is supported.')
      case 'user': if (typeof value === 'string' && value.length <= 256) continue; throw new Invalid('Invalid user.')
      default: throw new Invalid('Unsupported video parameter.')
    }
  }
  const { model = 'gemini-web-video', prompt } = fields
  if (typeof model !== 'string' || (model !== 'gemini-web-video' && !(models.includes(model) && model.includes('video')))) {
    throw new Invalid('Unknown video model. Use gemini-web-video.')
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) {
    throw new Invalid('A prompt of 1–32000 characters is required.')
  }
  return {
    model,
    prompt,
    duration: videoDurationOf(fields.duration),
    ratio: videoRatioOf(fields),
    format: videoFormatOf(fields.format),
  }
}

function musicDurationOf(value: unknown): MusicDuration {
  if (value === undefined || value === 'auto') return 'auto'
  if (value === 'short' || value === '短版') return 'short'
  if (value === 'standard' || value === '标准' || value === '標準') return 'standard'
  throw new Invalid('Music duration must be auto, short or standard.')
}

function musicVocalsOf(value: unknown): MusicVocals {
  if (value === undefined || value === 'auto') return 'auto'
  if (value === 'custom' || value === '自定义' || value === '自訂') return 'custom'
  if (value === 'vocals' || value === '开启人声' || value === '開啟人聲') return 'vocals'
  if (value === 'instrumental' || value === '纯音乐' || value === '純音樂') return 'instrumental'
  throw new Invalid('Music vocals must be auto, custom, vocals or instrumental.')
}

function musicFormatOf(value: unknown): MusicFormat {
  if (value === undefined || value === 'auto') return 'auto'
  if (value === 'audio' || value === 'mp3' || value === 'wav' || value === 'm4a') return 'audio'
  if (value === 'video' || value === 'mp4') return 'video'
  throw new Invalid('Music format must be auto, audio or video.')
}

function validateMusic(fields: Record<string, unknown>, models: string[]) {
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case 'model': case 'prompt': case 'duration': case 'vocals': case 'genre': case 'format': continue
      case 'response_format': if (value === 'b64_json') continue; throw new Invalid('Only response_format=b64_json is supported.')
      case 'user': if (typeof value === 'string' && value.length <= 256) continue; throw new Invalid('Invalid user.')
      default: throw new Invalid('Unsupported music parameter.')
    }
  }
  const { model = 'gemini-web-music', prompt } = fields
  if (typeof model !== 'string' || (model !== 'gemini-web-music' && !(models.includes(model) && model.includes('music')))) {
    throw new Invalid('Unknown music model. Use gemini-web-music.')
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) {
    throw new Invalid('A prompt of 1–32000 characters is required.')
  }
  const genre = fields.genre === undefined ? 'auto' : normalizeMusicGenre(fields.genre)
  if (!genre) throw new Invalid('Unsupported music genre.')
  return {
    model,
    prompt,
    duration: musicDurationOf(fields.duration),
    vocals: musicVocalsOf(fields.vocals),
    genre,
    format: musicFormatOf(fields.format),
  }
}

function detectMusicFormat(bytes: Uint8Array): 'mp3' | 'wav' | 'mp4' | 'm4a' {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return 'wav'
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    return buf.toString('latin1', 8, 12).trim().toUpperCase() === 'M4A' ? 'm4a' : 'mp4'
  }
  return 'mp3'
}

async function body(req: IncomingMessage, res: ServerResponse, limit: number) {
  const tooLarge = new Invalid('Request too large.', 413)
  if (Number(req.headers['content-length']) > limit) throw tooLarge
  if (req.headers.expect) res.writeContinue()
  let total = 0
  const chunks: Buffer[] = []
  // Preserve the socket to send 413 even when an over-limit chunked upload is still in flight.
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    total += chunk.length
    if (total > limit) throw tooLarge
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function matches(data: Buffer, mediaType: string) {
  switch (mediaType) {
    case 'image/png': return data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    case 'image/jpeg': return data.subarray(0, 3).toString('hex') === 'ffd8ff'
    case 'image/webp': return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
    default: return false
  }
}

async function parseJsonBody(req: IncomingMessage, res: ServerResponse, type: string) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)) throw new Invalid('Expected application/json.', 415)
  const bytes = await body(req, res, 256 * 1024)
  let fields: Record<string, unknown>
  try { fields = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)) }
  catch { throw new Invalid('Malformed JSON.') }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Invalid('Expected a JSON object.')
  return fields
}

async function parseMultipartBody(req: IncomingMessage, res: ServerResponse, type: string, requireImages: boolean) {
  const boundary = /^multipart\/form-data\s*;\s*boundary=("?)([\w'()+,./:=?-]{1,70})\1$/i.exec(type)?.[2]
  if (!boundary) throw new Invalid('Expected multipart/form-data with a boundary.', 415)
  const bytes = await body(req, res, 32 * MiB)
  // Bound part count before the built-in parser allocates a File or string per part.
  const marker = Buffer.from('--' + boundary)
  let at = 0, count = 0
  while ((at = bytes.indexOf(marker, at)) !== -1) {
    if (++count > 25) throw new Invalid('Too many form parts.')
    at += marker.length
  }
  let form: FormData
  try { form = await new Response(bytes, {headers: {'content-type': type}}).formData() }
  catch { throw new Invalid('Malformed multipart form.') }
  const images: ImageRequest['images'] = []
  const fields: Record<string, unknown> = Object.create(null)
  for (const [name, part] of form) {
    if (name === 'image' || name === 'image[]') {
      if (typeof part === 'string' || images.length >= 4) throw new Invalid('Upload 1–4 image files, not URLs.')
      if (part.size > 10 * MiB) throw new Invalid('Each image must be at most 10 MiB.', 413)
      const data = Buffer.from(await part.arrayBuffer())
      if (!matches(data, part.type)) throw new Invalid('Upload PNG, JPEG or WebP files with matching media types.')
      images.push({data, mediaType: part.type})
    } else {
      if (typeof part !== 'string' || Object.hasOwn(fields, name)) throw new Invalid('Unexpected file or duplicate field.')
      fields[name] = part
    }
  }
  if (requireImages && !images.length) throw new Invalid('Upload 1–4 image files.')
  return {fields, images}
}

async function parse(req: IncomingMessage, res: ServerResponse, edit: boolean) {
  const type = req.headers['content-type'] ?? ''
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding']) throw new Invalid('Invalid content type or encoding.', 415)
  if (!edit) return { fields: await parseJsonBody(req, res, type), images: [] as ImageRequest['images'] }
  return parseMultipartBody(req, res, type, true)
}

async function parseVideo(req: IncomingMessage, res: ServerResponse) {
  const type = req.headers['content-type'] ?? ''
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding']) throw new Invalid('Invalid content type or encoding.', 415)
  if (/^multipart\/form-data\b/i.test(type)) return parseMultipartBody(req, res, type, false)
  return { fields: await parseJsonBody(req, res, type), images: [] as ImageRequest['images'] }
}

export async function listenImages({port, key, run, runVideo, runMusic, models}: ServerOptions): Promise<{port: number, close(): Promise<void>}> {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof key !== 'string' || !/^[\w.-]{32,128}$/.test(key)) {
    throw Object.assign(new Error('Invalid local image server configuration.'), {code: 'INVALID'})
  }
  const expected = Buffer.from('Bearer ' + key)
  const active = new Set<AbortController>()
  let closing: Promise<void> | undefined
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const headers = req.headersDistinct
    // This is a machine-to-machine API. Browser origins and CORS preflights are never needed.
    if (headers.host?.length !== 1 || headers.host[0] !== `${host}:${req.socket.localPort}` || headers.origin || headers['sec-fetch-site']?.some(s => s !== 'none')) {
      return reject(res, 403, 'FORBIDDEN', 'Forbidden origin or host.')
    }
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (headers.authorization?.length !== 1 || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return reject(res, 401, 'AUTH', 'A valid local bearer key is required.')
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      return reply(res, 200, {object: 'list', data: models().map(id => ({id, object: 'model', created: 0, owned_by: 'gemini-web'}))})
    }
    const edit = req.url === '/v1/images/edits'
    const video = req.url === '/v1/videos/generations' && !!runVideo
    const music = (req.url === '/v1/music/generations' || req.url === '/v1/audio/generations') && !!runMusic
    if (req.method !== 'POST' || (!edit && !video && !music && req.url !== '/v1/images/generations')) return reject(res, 404, 'NOT_FOUND', 'Unknown endpoint.')
    if (closing || active.size >= 2) return fail(res, {code: 'BUSY'})
    const keys = headers['idempotency-key']
    if (keys && (keys.length !== 1 || !/^[\w.:-]{1,128}$/.test(keys[0]))) throw new Invalid('Invalid Idempotency-Key.')
    const idempotencyKey = keys?.[0]
    const controller = new AbortController()
    const {signal} = controller
    active.add(controller)
    const abort = () => controller.abort()
    res.once('close', abort)
    const timeout = () => { abort(); fail(res, {code: 'TIMEOUT'}) }
    let timer = setTimeout(timeout, 30000)
    const clear = () => clearTimeout(timer)
    signal.addEventListener('abort', clear, {once: true})
    try {
      if (video) {
        const {fields, images} = await parseVideo(req, res)
        signal.throwIfAborted()
        const input = validateVideo(fields, models())
        clear()
        res.setTimeout(1260000)
        timer = setTimeout(timeout, 1230000)
        const bytes = await runVideo!({...input, images, signal, idempotencyKey})
        signal.throwIfAborted()
        if (!bytes.length || bytes.length > 128 * MiB) return fail(res, {code: 'NO_VIDEO'})
        res.setHeader('x-gemini-web-ratio', input.ratio)
        res.setHeader('x-gemini-web-duration', input.duration)
        res.setHeader('x-gemini-web-format', input.format)
        reply(res, 200, {
          created: Math.floor(Date.now()/1000),
          data: [{
            b64_json: Buffer.from(bytes).toString('base64'),
            format: input.format === 'gif' ? 'gif' : 'mp4',
            duration: input.duration,
            aspect_ratio: input.ratio,
          }],
        })
      } else if (music) {
        const {fields, images} = await parseVideo(req, res)
        signal.throwIfAborted()
        const input = validateMusic(fields, models())
        clear()
        res.setTimeout(1260000)
        timer = setTimeout(timeout, 1230000)
        const bytes = await runMusic!({...input, images, signal, idempotencyKey})
        signal.throwIfAborted()
        if (!bytes.length || bytes.length > 128 * MiB) return fail(res, {code: 'NO_MUSIC'})
        const detectedFormat = detectMusicFormat(bytes)
        res.setHeader('x-gemini-web-duration', input.duration)
        res.setHeader('x-gemini-web-vocals', input.vocals)
        res.setHeader('x-gemini-web-genre', input.genre)
        res.setHeader('x-gemini-web-format', detectedFormat)
        reply(res, 200, {
          created: Math.floor(Date.now()/1000),
          data: [{
            b64_json: Buffer.from(bytes).toString('base64'),
            format: detectedFormat,
            duration: input.duration,
            vocals: input.vocals,
            genre: input.genre,
          }],
        })
      } else {
        const {fields, images} = await parse(req, res, edit)
        signal.throwIfAborted()
        const input = validate(fields, models())
        clear()
        // The runner has its own configurable deadline of up to 1200 seconds.
        res.setTimeout(1260000)
        timer = setTimeout(timeout, 1230000)
        const bytes = await run({...input, images, signal, idempotencyKey})
        signal.throwIfAborted()
        if (!bytes.length || bytes.length > 32 * MiB) return fail(res, {code: 'NO_IMAGE'})
        res.setHeader('x-gemini-web-ratio', input.ratio)
        reply(res, 200, {created: Math.floor(Date.now()/1000), data: [{b64_json: Buffer.from(bytes).toString('base64')}]})
      }
    } finally {
      clear()
      signal.removeEventListener('abort', clear)
      res.off('close', abort)
      active.delete(controller)
    }
  }
  const server = createServer({maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 35000, connectionsCheckingInterval: 1000})
  server.maxConnections = 16
  server.maxHeadersCount = 0 // never discard duplicate security headers within the byte limit
  server.maxRequestsPerSocket = 1
  server.setTimeout(35000)
  const dispatch = (req: IncomingMessage, res: ServerResponse) => { void handle(req, res).catch(e => fail(res, e)) }
  server.on('request', dispatch)
  server.on('checkContinue', dispatch)
  server.listen(port, host)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('Missing loopback address.') }
  return {
    port: address.port,
    close() {
      return closing ??= new Promise<void>(resolve => {
        server.close(() => resolve())
        for (const controller of active) controller.abort()
        server.closeAllConnections()
      })
    },
  }
}
