import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute } from 'node:path'
import { codeOf, failure, isAlias, isEffort, isMode, isModelId, isProfile, isTimeout, requireValid } from './accounts.ts'
import type { Account, AccountStore } from './accounts.ts'
import type { Backend, Generation, Route } from './contracts.ts'
import type { createBridge, RemoteModel } from './browser/index.ts'
import { createImages } from './images/service.ts'
import { checkReferences, loadReferenceFiles, readOriginal, readOriginalMusic, readOriginalVideo } from './images/files.ts'
import {
  MUSIC_GENRES, normalizeMusicGenre,
  type ImageFormat, type ImageStage, type MusicDuration, type MusicFormat, type MusicGenre, type MusicVocals,
  type Reference, type VideoAspectRatio, type VideoDuration, type VideoFormat,
} from './images/types.ts'
import { createColab } from './colab/service.ts'

type Bridge = ReturnType<typeof createBridge>
type Live = {
  account: Account, version: number, models: RemoteModel[], updatedAt: number, error?: string,
  tests: Map<string, string>, lifetime: AbortController
}
type Stage = ImageStage | 'opening' | 'verifying'

type Options = {
  bridge: Bridge, store: AccountStore, headers: () => Record<string,string>, changed: () => void,
  images?: Parameters<typeof createImages>[1],
  imageIO?: { check: typeof checkReferences, read: typeof readOriginal },
  videoIO?: { check: typeof checkReferences, read: typeof readOriginalVideo, load?: typeof loadReferenceFiles },
  musicIO?: { check: typeof checkReferences, read: typeof readOriginalMusic, load?: typeof loadReferenceFiles },
  colab?: Parameters<typeof createColab>[1],
}
const fields = {
  status: [], bind: ['profile','alias'], remove: ['profile'], refresh: ['profile'], test: ['profile','modelId','mode'],
  update: ['profile','alias','enabled','mode','tools','timeout','effort','modelId','modelEnabled'],
}
function displayModel(name: string, mode: Account['mode']) {
  return mode === 'stream' ? name : `${name} · ${mode === 'chat' ? 'Web Chat' : 'Spark'}`
}
function imageModelName(mode: 'chat' | 'task') {
  return mode === 'task' ? '4 Neon' : '4 Hydrogen'
}
function enabledImageModel(a: Live, name: string) {
  return a.models.find(m => m.name === name && !a.account.disabled.includes(m.id))
}
function validate(input: any) {
  requireValid(input && typeof input === 'object' && typeof input.action === 'string' && Object.hasOwn(fields, input.action))
  const allowed: string[] = fields[input.action]
  requireValid(Object.keys(input).every(k => k === 'action' || allowed.includes(k)))
  if (input.action !== 'status') requireValid(isProfile(input.profile))
  if ('alias' in input || input.action === 'bind') requireValid(isAlias(input.alias))
  if ('timeout' in input) requireValid(isTimeout(input.timeout))
  if ('mode' in input) requireValid(isMode(input.mode))
  if ('effort' in input) requireValid(isEffort(input.effort))
  for (const k of ['tools','enabled','modelEnabled']) if (k in input) requireValid(typeof input[k] === 'boolean')
  if (input.action === 'test' || 'modelId' in input || 'modelEnabled' in input) {
    requireValid(isModelId(input.modelId) && (input.action === 'test' || typeof input.modelEnabled === 'boolean'))
  }
}

function saveAtomicOutput(outputPath: string, bytes: Uint8Array) {
  requireValid(typeof outputPath === 'string' && isAbsolute(outputPath))
  mkdirSync(dirname(outputPath), { recursive: true })
  const temp = `${outputPath}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
    const existing = lstatSync(outputPath, { throwIfNoEntry: false })
    requireValid(!existing || (existing.isFile() && !existing.isSymbolicLink()))
    renameSync(temp, outputPath)
  } catch (e) {
    try { unlinkSync(temp) } catch {}
    throw e
  }
}

// Each profile has its own FIFO. An aborted waiter releases its own place but must
// not allow the next waiter to overtake the still-running request ahead of it.
function queue() {
  const tails = new Map<string, Promise<void>>()
  return async (profile: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    const previous = tails.get(profile) || Promise.resolve()
    const {promise, resolve} = Promise.withResolvers<void>()
    const tail = previous.then(() => promise)
    tails.set(profile, tail)
    void tail.then(() => { if (tails.get(profile) === tail) tails.delete(profile) })
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, {once:true})
    try {
      await Promise.race([previous, cancelled.promise])
      signal.throwIfAborted()
      return resolve
    } catch (err) { resolve(); throw err }
    finally { signal.removeEventListener('abort', abort) }
  }
}

export function createRuntime({bridge,store,headers,changed,images,imageIO,videoIO,musicIO,colab}: Options) {
  const accounts = new Map<string,Live>()
  const acquire = queue()
  const lifetime = new AbortController()
  const refreshing = new Map<Live,Promise<void>>()
  const editing = new Set<string>()
  let revision = 0, storageError = false
  const live = (account:Account): Live => ({account,version:++revision,models:[],updatedAt:0,tests:new Map(),lifetime:new AbortController()})
  try { for (const row of store.read()) accounts.set(row.profile, live(row)) }
  catch { storageError = true }
  const active = (a: Live) => !lifetime.signal.aborted && accounts.get(a.account.profile) === a && a.account.enabled
  const publish = () => { if (!lifetime.signal.aborted) changed() }
  function invalidate(a:Live, code:string) {
    if (!active(a)) return
    a.error = code
    a.version = ++revision
    a.tests.clear()
    a.models = []
    publish()
  }
  function commit(profile:string, next?:Live) {
    const rows = [...accounts.values()].map(a=>a.account).filter(a=>a.profile !== profile)
    if (next) rows.push(next.account)
    requireValid(rows.length <= 16 && !lifetime.signal.aborted)
    store.save(rows)
    const prev = accounts.get(profile)
    if (next) accounts.set(profile,next)
    else accounts.delete(profile)
    prev?.lifetime.abort()
    publish()
  }
  function routes():Route[] {
    return [...accounts.values()].filter(active).flatMap(a => {
      const {profile,alias,identity,binding,mode,tools,effort,timeout,disabled} = a.account
      const duplicate = [...accounts.values()].some(other => other !== a && other.account.alias === alias)
      const display = duplicate ? `${alias} (${profile})` : alias
      return a.models.filter(m=>!disabled.includes(m.id)).map(m=>({
        id:`${binding}-${m.id}`,name:`${display} · ${displayModel(m.name,mode)}`,profile,identity,version:a.version,mode,tools,effort,timeout,
      }))
    })
  }
  function refresh(a:Live) {
    if (!active(a)) return Promise.resolve()
    const pending = refreshing.get(a)
    if (pending) return pending
    const {profile,identity} = a.account
    const signal = AbortSignal.any([a.lifetime.signal,lifetime.signal,AbortSignal.timeout(120000)])
    const work = (async()=>{
      const release = await acquire(profile,signal)
      try {
        const result = await bridge.inspect(profile,headers(),signal)
        if (!active(a)) return
        requireValid(result.identity === identity,'STALE')
        if (a.error || JSON.stringify(a.models)!==JSON.stringify(result.models)) {
          a.version = ++revision
          a.models = result.models
          a.tests.clear()
        }
        a.error = undefined
        a.updatedAt = Date.now()
        publish()
      } finally { release() }
    })().catch(err=>{ if (active(a)) invalidate(a,codeOf(err)) }).finally(()=>refreshing.delete(a))
    refreshing.set(a,work)
    return work
  }
  // Cancelling one caller stops its wait, not a catalog discovery shared with other callers.
  async function waitForRefresh(a: Live, signal: AbortSignal) {
    signal.throwIfAborted()
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      await Promise.race([refresh(a), cancelled.promise])
      signal.throwIfAborted()
    } finally { signal.removeEventListener('abort', abort) }
  }
  async function* generate(route:Route, input:Generation) {
    const a = accounts.get(route.profile)
    requireValid(a && active(a) && route.identity === a.account.identity,'STALE')
    const signal = AbortSignal.any([lifetime.signal,a.lifetime.signal,AbortSignal.timeout(a.account.timeout*1000),...(input.signal?[input.signal]:[])])
    let release: (()=>void) | undefined
    try {
      release = await acquire(route.profile, signal)
      const model = a.models.find(m=>`${a.account.binding}-${m.id}` === route.id && !a.account.disabled.includes(m.id))
      const {mode} = a.account
      requireValid(model && active(a) && a.version === route.version && mode === route.mode,'STALE')
      for await (const part of bridge.generate({ text:input.text, headers:input.headers, signal, mode,
        ...(mode === 'stream' ? {meta:input.meta, effort:input.effort??route.effort} : {}),
        profile:route.profile, identity:route.identity, model })) {
        signal.throwIfAborted()
        yield part
      }
    } catch (e) {
      const code = codeOf(signal.aborted ? signal.reason : e)
      if (route.version === a.version && ['AUTH','STALE','OFFLINE'].includes(code)) invalidate(a,code)
      throw failure(code)
    } finally { release?.() }
  }
  async function runImageTask(
    a: Live,
    mode: 'chat' | 'task',
    request: { prompt: string; ratio: string; format?: ImageFormat; images: Reference[] },
    timeoutSec: number,
    callerSignal: AbortSignal,
    progress?: (stage: Stage) => void,
  ) {
    const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, callerSignal, AbortSignal.timeout(timeoutSec * 1000)])
    let release: (() => void) | undefined
    try {
      const name = imageModelName(mode)
      // Discovery itself uses the same browser queue; do not wait for it while holding the queue.
      // A known disabled model is a preference, not a cache miss.
      if (active(a) && !a.models.some(m => m.name === name)) await waitForRefresh(a, signal)
      release = await acquire(a.account.profile, signal)
      signal.throwIfAborted()
      requireValid(active(a), 'UNAVAILABLE')
      const model = enabledImageModel(a, name)
      requireValid(model, a.error ?? 'UNAVAILABLE')
      progress?.('opening')
      await (imageIO?.check ?? checkReferences)(request.images)
      signal.throwIfAborted()
      const result = await bridge.image({
        profile: a.account.profile,
        identity: a.account.identity,
        model,
        mode,
        prompt: request.prompt,
        ratio: request.ratio,
        ...(request.format ? { format: request.format } : {}),
        images: request.images,
        headers: headers(),
        signal,
        progress,
      })
      signal.throwIfAborted()
      progress?.('verifying')
      const bytes = await (imageIO?.read ?? readOriginal)(result)
      signal.throwIfAborted()
      return { result, bytes }
    } catch (err) {
      const code = codeOf(signal.aborted ? signal.reason : err)
      if ((code === 'AUTH' || code === 'STALE') && a.error !== code) invalidate(a, code)
      throw failure(code)
    } finally { release?.() }
  }
  async function runVideoTask(
    a: Live,
    request: { prompt: string; duration: VideoDuration; ratio: VideoAspectRatio; format: VideoFormat; images: Reference[] },
    timeoutSec: number,
    callerSignal: AbortSignal,
    progress?: (stage: Stage) => void,
  ) {
    const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, callerSignal, AbortSignal.timeout(timeoutSec * 1000)])
    let release: (() => void) | undefined
    try {
      release = await acquire(a.account.profile, signal)
      signal.throwIfAborted()
      requireValid(active(a), 'UNAVAILABLE')
      progress?.('opening')
      await (videoIO?.check ?? imageIO?.check ?? checkReferences)(request.images)
      signal.throwIfAborted()
      const result = await bridge.video({
        profile: a.account.profile,
        identity: a.account.identity,
        prompt: request.prompt,
        duration: request.duration,
        ratio: request.ratio,
        format: request.format,
        images: request.images,
        headers: headers(),
        signal,
        progress,
      })
      signal.throwIfAborted()
      progress?.('verifying')
      const bytes = await (videoIO?.read ?? readOriginalVideo)(result)
      signal.throwIfAborted()
      return { result, bytes }
    } catch (err) {
      const code = codeOf(signal.aborted ? signal.reason : err)
      if (code === 'AUTH' || code === 'STALE') invalidate(a, code)
      throw failure(code)
    } finally { release?.() }
  }
  async function runMusicTask(
    a: Live,
    request: { prompt: string; duration: MusicDuration; vocals: MusicVocals; genre: MusicGenre; format: MusicFormat; images: Reference[] },
    timeoutSec: number,
    callerSignal: AbortSignal,
    progress?: (stage: Stage) => void,
  ) {
    const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, callerSignal, AbortSignal.timeout(timeoutSec * 1000)])
    let release: (() => void) | undefined
    try {
      release = await acquire(a.account.profile, signal)
      signal.throwIfAborted()
      requireValid(active(a), 'UNAVAILABLE')
      progress?.('opening')
      await (musicIO?.check ?? videoIO?.check ?? imageIO?.check ?? checkReferences)(request.images)
      signal.throwIfAborted()
      const result = await bridge.music({
        profile: a.account.profile,
        identity: a.account.identity,
        prompt: request.prompt,
        duration: request.duration,
        vocals: request.vocals,
        genre: request.genre,
        format: request.format,
        images: request.images,
        headers: headers(),
        signal,
        progress,
      })
      signal.throwIfAborted()
      progress?.('verifying')
      const bytes = await (musicIO?.read ?? readOriginalMusic)(result)
      signal.throwIfAborted()
      return { result, bytes }
    } catch (err) {
      const code = codeOf(signal.aborted ? signal.reason : err)
      if (code === 'AUTH' || code === 'STALE') invalidate(a, code)
      throw failure(code)
    } finally { release?.() }
  }
  const backend:Backend = {routes,generate}
  const pictures = images && createImages({
    binding(profile) {
      const row = accounts.get(profile)
      return row && active(row) ? row.account.binding : undefined
    },
    ready(profile, mode) {
      const row = accounts.get(profile)
      return !!row && active(row) && !!enabledImageModel(row, imageModelName(mode))
    },
    async refresh(profile, binding, caller) {
      const a = accounts.get(profile)
      requireValid(a && active(a) && a.account.binding === binding, 'STALE')
      await waitForRefresh(a, AbortSignal.any([lifetime.signal, a.lifetime.signal, caller]))
    },
    async run(route, request, progress) {
      const a = accounts.get(route.profile)
      requireValid(a && active(a) && a.account.binding === route.binding, 'STALE')
      return (await runImageTask(a, route.mode, request, route.timeout, request.signal, progress)).bytes
    },
    async runVideo(route, request, progress) {
      const a = accounts.get(route.profile)
      requireValid(a && active(a) && a.account.binding === route.binding, 'STALE')
      return (await runVideoTask(a, request, Math.max(route.timeout, 600), request.signal, progress)).bytes
    },
    async runMusic(route, request, progress) {
      const a = accounts.get(route.profile)
      requireValid(a && active(a) && a.account.binding === route.binding, 'STALE')
      return (await runMusicTask(a, request, Math.max(route.timeout, 600), request.signal, progress)).bytes
    },
  }, images)
  function resolveMediaAccount(requestedProfile?: string): Live {
    if (requestedProfile !== undefined) {
      requireValid(isProfile(requestedProfile))
      const a = accounts.get(requestedProfile)
      requireValid(a && active(a), 'UNAVAILABLE')
      return a
    }
    const preferred = pictures?.snapshot().profile
    if (preferred) {
      const a = accounts.get(preferred)
      if (a && active(a)) return a
    }
    const fallback = [...accounts.values()].find(active)
    requireValid(fallback, 'UNAVAILABLE')
    return fallback
  }
  async function generateImage(input: {
    profile?: string
    prompt: string
    aspectRatio?: string
    format?: ImageFormat
    mode?: 'auto' | 'chat' | 'task'
    imagePaths?: string[]
    outputPath?: string
  }, callerSignal: AbortSignal = new AbortController().signal) {
    callerSignal.throwIfAborted()
    requireValid(!storageError, 'STORAGE')
    requireValid(!lifetime.signal.aborted, 'ABORTED')
    requireValid(input && typeof input.prompt === 'string' && input.prompt.trim().length > 0 && input.prompt.length <= 32000)
    const aspectRatio = input.aspectRatio ?? 'auto'
    requireValid(['auto', '1:1', '9:16', '3:4', '4:3', '16:9'].includes(aspectRatio))
    const format = input.format ?? 'image'
    requireValid(['image', 'gif'].includes(format))
    const requestedMode = input.mode ?? 'auto'
    requireValid(['auto', 'chat', 'task'].includes(requestedMode))
    const imagePaths = input.imagePaths ?? []
    requireValid(Array.isArray(imagePaths) && imagePaths.length <= 4)
    if (input.outputPath !== undefined) requireValid(typeof input.outputPath === 'string' && isAbsolute(input.outputPath))
    let effectiveMode: 'chat' | 'task'
    if (imagePaths.length > 0) {
      if (requestedMode === 'chat') throw failure('UNSUPPORTED')
      effectiveMode = 'task'
    } else {
      effectiveMode = requestedMode === 'auto' ? (pictures?.snapshot().generation === 'task' ? 'task' : 'chat') : requestedMode
    }
    const refs = imagePaths.length
      ? await (videoIO?.load ?? loadReferenceFiles)(imagePaths, imageIO?.check ?? checkReferences)
      : []
    const a = resolveMediaAccount(input.profile)
    const timeoutSec = Math.max(a.account.timeout, pictures?.snapshot().timeout ?? 600)
    const { result, bytes } = await runImageTask(a, effectiveMode, {
      prompt: input.prompt, ratio: aspectRatio, format, images: refs,
    }, timeoutSec, callerSignal)
    let savedPath = result.path
    if (input.outputPath) {
      saveAtomicOutput(input.outputPath, bytes)
      savedPath = input.outputPath
    }
    const ext = extname(result.path).toLowerCase().replace('.', '') || (format === 'gif' ? 'gif' : 'png')
    return {
      path: savedPath,
      downloadedPath: result.path,
      width: result.width,
      height: result.height,
      format: ext === 'jpg' ? 'jpeg' : ext,
      mode: effectiveMode,
      aspectRatio,
      bytes: bytes.length,
    }
  }
  async function generateVideo(input: {
    profile?: string
    prompt: string
    duration?: VideoDuration
    aspectRatio?: VideoAspectRatio
    format?: VideoFormat
    imagePaths?: string[]
    outputPath?: string
  }, callerSignal: AbortSignal = new AbortController().signal) {
    callerSignal.throwIfAborted()
    requireValid(!storageError, 'STORAGE')
    requireValid(!lifetime.signal.aborted, 'ABORTED')
    requireValid(input && typeof input.prompt === 'string' && input.prompt.trim().length > 0 && input.prompt.length <= 32000)
    const duration = input.duration ?? '10s'
    requireValid(['10s', '15s'].includes(duration))
    const aspectRatio = input.aspectRatio ?? '16:9'
    requireValid(['16:9', '9:16'].includes(aspectRatio))
    const format = input.format ?? 'video'
    requireValid(['video', 'gif'].includes(format))
    const imagePaths = input.imagePaths ?? []
    requireValid(Array.isArray(imagePaths) && imagePaths.length <= 4)
    if (input.outputPath !== undefined) requireValid(typeof input.outputPath === 'string' && isAbsolute(input.outputPath))
    const refs = imagePaths.length
      ? await (videoIO?.load ?? loadReferenceFiles)(imagePaths, videoIO?.check ?? imageIO?.check ?? checkReferences)
      : []
    const a = resolveMediaAccount(input.profile)
    const timeoutSec = Math.max(a.account.timeout, pictures?.snapshot().timeout ?? 600, 600)
    const { result, bytes } = await runVideoTask(a, {
      prompt: input.prompt, duration, ratio: aspectRatio, format, images: refs,
    }, timeoutSec, callerSignal)
    let savedPath = result.path
    if (input.outputPath) {
      saveAtomicOutput(input.outputPath, bytes)
      savedPath = input.outputPath
    }
    return {
      path: savedPath,
      downloadedPath: result.path,
      width: result.width,
      height: result.height,
      ...(result.duration !== undefined ? { durationSec: result.duration } : {}),
      duration,
      aspectRatio,
      format: result.format,
      bytes: bytes.length,
    }
  }
  async function generateMusic(input: {
    profile?: string
    prompt: string
    duration?: MusicDuration
    vocals?: MusicVocals
    genre?: string
    format?: MusicFormat
    imagePaths?: string[]
    outputPath?: string
  }, callerSignal: AbortSignal = new AbortController().signal) {
    callerSignal.throwIfAborted()
    requireValid(!storageError, 'STORAGE')
    requireValid(!lifetime.signal.aborted, 'ABORTED')
    requireValid(input && typeof input.prompt === 'string' && input.prompt.trim().length > 0 && input.prompt.length <= 32000)
    const duration = input.duration ?? 'auto'
    requireValid(['auto', 'short', 'standard'].includes(duration))
    const vocals = input.vocals ?? 'auto'
    requireValid(['auto', 'custom', 'vocals', 'instrumental'].includes(vocals))
    const genre = input.genre === undefined ? 'auto' : normalizeMusicGenre(input.genre)
    requireValid(genre !== undefined && MUSIC_GENRES.includes(genre))
    const format = input.format ?? 'auto'
    requireValid(['auto', 'audio', 'video'].includes(format))
    const imagePaths = input.imagePaths ?? []
    requireValid(Array.isArray(imagePaths) && imagePaths.length <= 4)
    if (input.outputPath !== undefined) requireValid(typeof input.outputPath === 'string' && isAbsolute(input.outputPath))
    const refs = imagePaths.length
      ? await (musicIO?.load ?? videoIO?.load ?? loadReferenceFiles)(imagePaths, musicIO?.check ?? videoIO?.check ?? imageIO?.check ?? checkReferences)
      : []
    const a = resolveMediaAccount(input.profile)
    const timeoutSec = Math.max(a.account.timeout, pictures?.snapshot().timeout ?? 600, 600)
    const { result, bytes } = await runMusicTask(a, {
      prompt: input.prompt, duration, vocals, genre, format, images: refs,
    }, timeoutSec, callerSignal)
    let savedPath = result.path
    if (input.outputPath) {
      saveAtomicOutput(input.outputPath, bytes)
      savedPath = input.outputPath
    }
    return {
      path: savedPath,
      downloadedPath: result.path,
      ...(result.duration !== undefined ? { durationSec: result.duration } : {}),
      duration,
      vocals,
      genre,
      format: result.format,
      bytes: bytes.length,
    }
  }
  const colabService = colab && createColab({
    binding(profile) {
      const row = accounts.get(profile)
      return row && active(row) ? row.account.binding : undefined
    },
    async inspect(profile, caller, notebookUrl) {
      const a = accounts.get(profile)
      requireValid(a && active(a), 'UNAVAILABLE')
      const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, caller, AbortSignal.timeout(45000)])
      let release: (() => void) | undefined
      try {
        release = await acquire(profile, signal)
        signal.throwIfAborted()
        requireValid(active(a), 'STALE')
        return await bridge.colabInspect(profile, a.account.identity, headers(), signal, notebookUrl)
      } catch (err) {
        const code = codeOf(signal.aborted ? signal.reason : err)
        if (code === 'AUTH' || code === 'STALE') invalidate(a, code)
        throw failure(code)
      } finally { release?.() }
    },
    async disconnect(profile, runtimeId, caller) {
      const a = accounts.get(profile)
      requireValid(a && active(a), 'UNAVAILABLE')
      const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, ...(caller ? [caller] : []), AbortSignal.timeout(45000)])
      let release: (() => void) | undefined
      try {
        release = await acquire(profile, signal)
        signal.throwIfAborted()
        requireValid(active(a), 'STALE')
        return await bridge.colabDisconnect(profile, a.account.identity, runtimeId, headers(), signal)
      } catch (err) {
        const code = codeOf(signal.aborted ? signal.reason : err)
        if (code === 'AUTH' || code === 'STALE') invalidate(a, code)
        throw failure(code)
      } finally { release?.() }
    },
    async launch(profile, input, caller) {
      const a = accounts.get(profile)
      requireValid(a && active(a), 'UNAVAILABLE')
      const signal = AbortSignal.any([lifetime.signal, a.lifetime.signal, caller, AbortSignal.timeout(90000)])
      let release: (() => void) | undefined
      try {
        release = await acquire(profile, signal)
        signal.throwIfAborted()
        requireValid(active(a), 'STALE')
        return await bridge.colabLaunch(profile, a.account.identity, input, headers(), signal)
      } catch (err) {
        const code = codeOf(signal.aborted ? signal.reason : err)
        if (code === 'AUTH' || code === 'STALE') invalidate(a, code)
        throw failure(code)
      } finally { release?.() }
    },
  }, colab)
  async function status(image = pictures?.snapshot(), colabState = colabService?.snapshot()) {
    let profiles:string[] = [], error:string|undefined
    try { profiles = (await bridge.profiles()).filter(isProfile) } catch (e) { error=codeOf(e) }
    return { profiles, error, ...(image ? {image} : {}), ...(colabState ? {colab: colabState} : {}), accounts:[...accounts.values()].map(a=>{
      const {profile,alias,enabled,mode,tools,effort,timeout,identity,disabled}=a.account
      return { profile,alias,enabled,mode,tools,effort,timeout,hint:`Google · ${identity.slice(0,8)}`,updatedAt:a.updatedAt,error:a.error,
        models:a.models.map(m=>({id:m.id,name:displayModel(m.name,mode),enabled:!disabled.includes(m.id),test:a.tests.get(m.id)})) }
    }) }
  }
  async function bind(profile:string, alias:string, caller:AbortSignal) {
    requireValid(!accounts.has(profile) && accounts.size < 16)
    const signal = AbortSignal.any([caller,lifetime.signal,AbortSignal.timeout(120000)])
    const release=await acquire(profile,signal)
    try {
      const {identity,models}=await bridge.inspect(profile,headers(),signal)
      signal.throwIfAborted()
      const a=live({profile,alias:alias.trim(),identity,binding:randomUUID().replaceAll('-',''),enabled:true,mode:'stream',tools:false,effort:'low',timeout:300,disabled:[]})
      a.models=models
      a.updatedAt=Date.now()
      commit(profile,a)
    } finally { release() }
  }
  async function update(a:Live, input:any) {
    const prefs = {...a.account}
    for(const key of ['mode','tools','effort','enabled','timeout']) if(key in input) prefs[key]=input[key]
    if(input.alias) prefs.alias=input.alias.trim()
    if(input.modelId){
      requireValid(a.models.some(m=>m.id===input.modelId))
      const off=new Set(prefs.disabled)
      if(input.modelEnabled) off.delete(input.modelId)
      else off.add(input.modelId)
      prefs.disabled=[...off]
    }
    const next=live(prefs)
    if(prefs.enabled && a.account.enabled){
      next.models=a.models
      next.error=a.error
      next.updatedAt=a.updatedAt
      if(prefs.mode===a.account.mode && prefs.effort===a.account.effort) next.tests=a.tests
    }
    commit(prefs.profile,next)
    if(!prefs.enabled) await bridge.close(prefs.profile)
    else if(!next.models.length) await refresh(next)
  }
  async function testModel(a:Live, id:string, signal:AbortSignal) {
    const route=routes().find(r=>r.id===`${a.account.binding}-${id}`)
    requireValid(route,'UNAVAILABLE')
    let text=''
    try {
      for await (const part of generate(route,{text:'What is 38 plus 23? Reply with only the decimal number.',headers:headers(),signal})) {
        text+=part.delta??''
        requireValid(text.length<512,'FAILED')
      }
      a.tests.set(id,text.trim()==='61'?'PASS':'FAILED')
    } catch (e) { a.tests.set(id,codeOf(e)) }
  }
  async function handle(input:any, signal:AbortSignal) {
    signal.throwIfAborted()
    requireValid(!storageError,'STORAGE')
    requireValid(!lifetime.signal.aborted,'ABORTED')
    await pictures?.start
    await colabService?.start
    if (pictures && typeof input?.action==='string' && input.action.startsWith('image-')) {
      return status(await pictures.handle(input,signal))
    }
    if (colabService && typeof input?.action==='string' && input.action.startsWith('colab-')) {
      return status(undefined, await colabService.handle(input,signal))
    }
    validate(input)
    const {action,profile}=input
    if(action==='status') return status()
    requireValid(!editing.has(profile),'BUSY')
    editing.add(profile)
    try {
      if(action==='bind') await bind(profile,input.alias,signal)
      else {
        const a=accounts.get(profile)
        requireValid(a)
        if(action==='refresh') await refresh(a)
        if(action==='test') {
          requireValid((input.mode ?? 'stream') === a.account.mode,'MODE_CHANGED')
          await testModel(a,input.modelId,signal)
        }
        if(action==='remove'){ commit(profile); await bridge.close(profile) }
        if(action==='update') await update(a,input)
      }
    } finally { editing.delete(profile) }
    await pictures?.reconcile()
    await colabService?.reconcile()
    return status()
  }
  return {backend,handle,colab: colabService, generateImage, generateVideo, generateMusic,
    async sync() { await Promise.all([...accounts.values()].filter(a=>!editing.has(a.account.profile)).map(refresh)) },
    async dispose() {
      lifetime.abort()
      accounts.clear()
      await Promise.all([pictures?.dispose(),colabService?.dispose(),bridge.close()])
    },
  }
}
