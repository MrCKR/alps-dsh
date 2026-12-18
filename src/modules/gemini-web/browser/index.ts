import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { BridgeError, opencli, safeError } from './opencli.ts'
import type { Driver, Page } from './opencli.ts'
import { command, install } from './page.ts'
import { makeImage } from './image.ts'
import { makeMusic } from './music.ts'
import { makeVideo } from './video.ts'
import { disconnectColab, inspectColab, launchColab } from './colab.ts'
import type { ColabLaunchInput } from './colab.ts'
import type { ImageCall, MusicCall, VideoCall } from '../images/types.ts'
import { finishWeb, webAnswer, webSession } from './web.ts'
import type { Command, Snapshot } from './page.ts'

export type RemoteModel = { id: string; name: string; num: number; capacity: number }
export type BrowserCall = {
  mode?: 'stream' | 'chat' | 'task'
  profile: string
  identity: string
  model: RemoteModel
  text: string
  meta?: string[]
  effort?: string
  headers: Record<string,string>
  signal: AbortSignal
}
type Output = { delta?: string; meta?: string[] }

function checked(result: any) {
  const code = result?.error
  if (['AUTH', 'STALE', 'PROTOCOL', 'OFFLINE', 'TIMEOUT', 'RATE_LIMIT', 'ABORTED'].includes(code)) throw new BridgeError(code)
  if (!result || typeof result !== 'object' || code) throw new BridgeError('PROTOCOL')
  return result
}
function attribution(headers: Record<string,string>) {
  // Chromium can discard User-Agent, so carry an explicit copy as well.
  const value = Object.entries(headers).find(([k]) => k.toLowerCase() === 'user-agent')?.[1]
  if (!value) return {}
  if (!/^[\x20-\x7e]{1,512}$/.test(value)) throw new BridgeError('PROTOCOL')
  return { 'user-agent': value, 'X-DSH-User-Agent': value }
}
function aborted(signal: AbortSignal) {
  return new BridgeError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED')
}
async function race<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw aborted(signal)
  let listener: () => void
  const cancelled = new Promise<never>((_, reject) => {
    listener = () => reject(aborted(signal))
    signal.addEventListener('abort', listener, { once: true })
  })
  try { return await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener('abort', listener!) }
}
async function cleanup(work: () => Promise<any>) {
  // Daemon reconnect can take a minute. Page TTL + the owned tab's idle
  // timeout cover bridge loss even when release cannot be delivered.
  try { await race(AbortSignal.timeout(1500), work) } catch {}
}

export function createBridge(driver: Driver = opencli) {
  const active = new Set<{ profile: string; finish: () => Promise<void> }>()
  async function profiles() {
    try { return await driver.profiles() } catch (err) { throw safeError(err) }
  }
  function lease(profile: string, caller?: AbortSignal, web = false, image = false) {
    let session: ReturnType<typeof webSession> | undefined
    const controller = new AbortController()
    const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal
    const key = `alps-gemini-${randomUUID()}`
    let page: Page | undefined, target: string | undefined, closing: Promise<void> | undefined
    const resource = { profile, finish }
    active.add(resource)
    const cancel = () => { void finish() }
    signal.addEventListener('abort', cancel, { once: true })
    function finish() {
      if (!closing) {
        signal.removeEventListener('abort', cancel)
        controller.abort()
        closing = (async () => {
          if (page) {
            if (session) await cleanup(() => finishWeb(session!))
            if (target) await cleanup(async () => {
              if (page!.getActivePage() === target) await page!.evaluate(command, key, { op: 'release' })
            })
            await cleanup(() => page!.closeWindow())
          }
        })().finally(() => active.delete(resource))
      }
      return closing
    }
    function evaluate(fn: Function, data: unknown) {
      return race(signal, async () => {
        if (!target || !page || page.getActivePage() !== target) throw new BridgeError('STALE')
        const reply = await page.evaluate(fn, key, data, web, image)
        if (page.getActivePage() !== target) throw new BridgeError('STALE')
        return checked(reply)
      })
    }
    async function init(headers: Record<string,string>): Promise<Snapshot> {
      if (!profile || !(await race(signal, profiles)).includes(profile)) throw new BridgeError('OFFLINE')
      page = await race(signal, () => driver.open(`gw-${randomUUID()}`, profile, web))
      const owned = page
      await race(signal, async () => {
        try {
          const url = 'https://gemini.google.com/app'
          await owned.goto(url, image ? {waitUntil:'none'} : undefined)
          if (web && !signal.aborted) {
            // OpenCLI may assign a hidden page to a foreground lease. Chrome
            // sometimes ignores keystrokes there. Open an owned visible tab.
            if (image || !await owned.evaluate(() => document.visibilityState === 'visible')) {
              // Verify the chosen model in /app before entering the image
              // composer. /image no longer has an independent model picker.
              const id = await owned.newTab(url)
              if (!id || signal.aborted) throw new BridgeError('STALE')
              owned.setActivePage(id)
              await owned.selectTab(id)
            }
          }
          await owned.waitForApp?.(signal, web, '/app')
        } finally { if (signal.aborted) await cleanup(() => owned.closeWindow()) }
      })
      target = page.getActivePage()
      if (web && target) session = webSession(page, key, signal, target)
      const info = await evaluate(install, attribution(headers))
      if (!/^[a-f0-9]{64}$/.test(info.identity) || !Array.isArray(info.models) || !info.models.length) throw new BridgeError('PROTOCOL')
      const identity: string = info.identity
      return { identity, hint: `Google · ${identity.slice(0, 8)}`, models: info.models.map(({id,name,num,capacity}: RemoteModel) => ({ id,name,num,capacity })) }
    }
    return { signal, init, finish, call: (data: Command) => evaluate(command, data),
      answer: (input: BrowserCall) => race(signal, () => webAnswer(session!, input)),
      runColab: <T>(fn: (p: Page, s: AbortSignal) => Promise<T>) => race(signal, async () => {
        if (!page) throw new BridgeError('STALE')
        await evaluate(command, { op: 'release' }).catch(() => {})
        return fn(page, signal)
      }),
      draw: (input: ImageCall) => race(signal, async () => {
        if (!session || !page || page.getActivePage() !== target) throw new BridgeError('STALE')
        const file = await makeImage(page, key, { ...input, signal, progress(stage) {
          if (stage === 'generating') session!.submitted = true
          if (stage === 'downloading') session!.finished = true
          input.progress?.(stage)
        } })
        if (page.getActivePage() !== target) throw new BridgeError('STALE')
        return file
      }),
      film: (input: VideoCall) => race(signal, async () => {
        if (!session || !page || page.getActivePage() !== target) throw new BridgeError('STALE')
        const file = await makeVideo(page, key, { ...input, signal, progress(stage) {
          if (stage === 'generating') session!.submitted = true
          if (stage === 'downloading') session!.finished = true
          input.progress?.(stage)
        } })
        if (page.getActivePage() !== target) throw new BridgeError('STALE')
        return file
      }),
      compose: (input: MusicCall) => race(signal, async () => {
        if (!session || !page || page.getActivePage() !== target) throw new BridgeError('STALE')
        const file = await makeMusic(page, key, { ...input, signal, progress(stage) {
          if (stage === 'generating') session!.submitted = true
          if (stage === 'downloading') session!.finished = true
          input.progress?.(stage)
        } })
        if (page.getActivePage() !== target) throw new BridgeError('STALE')
        return file
      }) }
  }
  async function inspect(profile: string, headers: Record<string,string>, signal?: AbortSignal) {
    const tab = lease(profile, signal)
    try { return await tab.init(headers) }
    catch (err) { throw safeError(err) }
    finally { await tab.finish() }
  }
  async function* generate(input: BrowserCall): AsyncGenerator<Output> {
    const { profile, headers, signal, identity, model, text, meta, effort } = input
    const web = input.mode === 'chat' || input.mode === 'task'
    if (!web && input.mode !== undefined && input.mode !== 'stream') throw new BridgeError('PROTOCOL')
    const tab = lease(profile, signal, web)
    try {
      const snapshot = await tab.init(headers)
      if (snapshot.identity !== identity || !snapshot.models.some(m => m.id === model.id && m.num === model.num && m.capacity === model.capacity && m.name === model.name)) throw new BridgeError('STALE')
      if (typeof text !== 'string' || !text.trim()) throw new BridgeError('PROTOCOL')
      if (web) {
        const delta = await tab.answer(input)
        if (tab.signal.aborted) throw aborted(tab.signal)
        yield { delta }
        return
      }
      const result = await tab.call({ op: 'start', input: { identity, model, text, meta, effort } })
      if (!result.ok) throw new BridgeError('PROTOCOL')
      let offset = 0, delay = 50
      while (true) {
        const r = await tab.call({ op: 'read', offset })
        if (typeof r.delta !== 'string' || typeof r.done !== 'boolean') throw new BridgeError('PROTOCOL')
        if (r.delta) {
          offset += r.delta.length
          yield { delta: r.delta }
        }
        if (tab.signal.aborted) throw aborted(tab.signal)
        if (r.done) {
          if (!Array.isArray(r.meta) || r.meta.length !== 3 || !offset) throw new BridgeError('PROTOCOL')
          yield { meta: r.meta }
          return
        }
        delay = r.delta ? 60 : Math.min(350, delay + 50)
        if (r.delta.length < 32768) await wait(delay, undefined, { signal: tab.signal })
      }
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function image(input: ImageCall) {
    const tab = lease(input.profile, input.signal, true, true)
    try {
      const {identity, models} = await tab.init(input.headers)
      const expected = input.model
      if (input.identity !== identity || !models.some(m => m.name === expected.name && m.id === expected.id &&
        m.num === expected.num && m.capacity === expected.capacity)) throw new BridgeError('STALE')
      return await tab.draw(input)
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function video(input: VideoCall) {
    const tab = lease(input.profile, input.signal, true, true)
    try {
      const {identity} = await tab.init(input.headers)
      if (input.identity !== identity) throw new BridgeError('STALE')
      return await tab.film(input)
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function music(input: MusicCall) {
    const tab = lease(input.profile, input.signal, true, true)
    try {
      const {identity} = await tab.init(input.headers)
      if (input.identity !== identity) throw new BridgeError('STALE')
      return await tab.compose(input)
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function colabInspect(profile: string, identity: string, headers: Record<string,string>, signal?: AbortSignal, url?: string) {
    const tab = lease(profile, signal)
    try {
      const snapshot = await tab.init(headers)
      if (snapshot.identity !== identity) throw new BridgeError('STALE')
      return await tab.runColab((p, s) => inspectColab(p, s, url))
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function colabDisconnect(profile: string, identity: string, runtimeId: string | undefined, headers: Record<string,string>, signal?: AbortSignal, url?: string) {
    const tab = lease(profile, signal)
    try {
      const snapshot = await tab.init(headers)
      if (snapshot.identity !== identity) throw new BridgeError('STALE')
      return await tab.runColab((p, s) => disconnectColab(p, s, runtimeId, url))
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function colabLaunch(profile: string, identity: string, input: ColabLaunchInput, headers: Record<string,string>, signal?: AbortSignal) {
    const tab = lease(profile, signal)
    try {
      const snapshot = await tab.init(headers)
      if (snapshot.identity !== identity) throw new BridgeError('STALE')
      return await tab.runColab((p, s) => launchColab(p, s, input))
    } catch (err) { throw tab.signal.aborted ? aborted(tab.signal) : safeError(err) }
    finally { await tab.finish() }
  }
  async function close(profile?: string) {
    await Promise.all([...active].filter(item => profile === undefined || item.profile === profile).map(item => item.finish()))
  }
  return { profiles, inspect, generate, image, video, music, colabInspect, colabDisconnect, colabLaunch, close }
}
