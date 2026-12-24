import { createHmac, randomBytes } from 'node:crypto'
import { isProfile, profileStore, requireValid, failure, codeOf } from '../accounts.ts'
import { listenImages } from './server.ts'
import type { ImageRequest, ImageStage, MusicRequest, VideoRequest } from './types.ts'
import { downloads } from './files.ts'

type Settings = {
  enabled: boolean, profile: string, binding: string, port: number, timeout: number,
  generation: 'auto'|'chat'|'task', editing: 'auto'|'task'
}
type Stage = ImageStage | 'opening' | 'verifying'
export type ImageRoute = { profile: string, binding: string, mode: 'task'|'chat', timeout: number }
export type ImageOwner = {
  binding(profile: string): string | undefined
  ready(profile: string, mode: 'task'|'chat'): boolean
  refresh(profile: string, binding: string, signal: AbortSignal): Promise<void>
  run(route: ImageRoute, input: ImageRequest, progress: (stage:Stage)=>void): Promise<Uint8Array>
  runVideo?(route: ImageRoute, input: VideoRequest, progress: (stage:Stage)=>void): Promise<Uint8Array>
  runMusic?(route: ImageRoute, input: MusicRequest, progress: (stage:Stage)=>void): Promise<Uint8Array>
}
const defaults: Settings = { enabled:false, profile:'', binding:'', port:17868, timeout:600, generation:'auto', editing:'auto' }
const aliases = ['gemini-web-image','gemini-web-hydrogen','gemini-web-spark']
const videoAlias = 'gemini-web-video'
const musicAlias = 'gemini-web-music'
const scope = 'alps-dsh/gemini-web-images'
function validate(value: any): Settings {
  const {enabled, profile, binding, port, timeout, generation, editing} = value
  requireValid(typeof enabled==='boolean' && (isProfile(profile) || (!enabled && profile==='')))
  requireValid(typeof binding==='string' && (/^[a-f0-9]{32}$/.test(binding) || (!enabled && binding==='')))
  requireValid(Number.isInteger(port) && port>=1024 && port<=65535)
  requireValid(Number.isInteger(timeout) && timeout>=60 && timeout<=1200)
  requireValid(['auto','chat','task'].includes(generation) && ['auto','task'].includes(editing))
  return {enabled,profile,binding,port,timeout,generation,editing}
}
export function imageStore(root:string) {
  return profileStore(root,'gemini-web-images.json','settings',validate,defaults)
}

// Only the account-specific bearer token is ever copied by the owner. The random
// seed stays in DSH Credentials and never enters the settings JSON or a log.
export function imageKeys(credentials:()=>any) {
  return async (binding:string, rotate=false) => {
    try {
      const store=credentials()
      const record=await store.modifyRecord(scope, async (prior:unknown)=>{
        if (prior && !rotate) return undefined
        return {kind:'grant',payload:{seed:randomBytes(32).toString('hex')}}
      })
      const seed=record?.payload?.seed
      requireValid(record?.kind==='grant' && typeof seed==='string' && /^[0-9a-f]{64}$/.test(seed))
      return createHmac('sha256',Buffer.from(seed,'hex')).update(`gemini-web-image/v1/${binding}`).digest('base64url')
    } catch { throw failure('STORAGE') }
  }
}

type Dependencies = {
  store:ReturnType<typeof imageStore>, key:ReturnType<typeof imageKeys>, listen?:typeof listenImages
}
export function createImages(owner:ImageOwner, {store,key,listen=listenImages}:Dependencies) {
  let settings=defaults, error:string|undefined, failedRead=false
  let listener:Awaited<ReturnType<typeof listenImages>>|undefined
  let stopped=false, epoch=0, currentKey=''
  let serial=Promise.resolve()
  const jobs=new Map<symbol,Stage|undefined>()
  const seen=new Map<string,number>()
  try { settings=store.read() } catch { error='STORAGE';failedRead=true }
  const bound=(s:Settings)=>s.enabled && s.binding===owner.binding(s.profile)
  const listModels=()=>[...aliases, ...(owner.runVideo?[videoAlias]:[]), ...(owner.runMusic?[musicAlias]:[])]
  function snapshot() {
    const {binding,...publicSettings}=settings
    const running = !!listener && !stopped && bound(settings)
    return {...publicSettings, running, error, queue:jobs.size,
      generationReady:running && owner.ready(settings.profile,settings.generation==='task'?'task':'chat'),
      editingReady:running && owner.ready(settings.profile,'task'),
      ...(owner.runVideo?{videoReady:running}:{}),
      ...(owner.runMusic?{musicReady:running}:{}),
      stage:[...jobs.values()].find(Boolean), models:listModels(), outputDir:downloads(),
      baseURL:`http://127.0.0.1:${settings.port}/v1`}
  }
  function reserveIdempotency(idempotencyKey?: string) {
    // Hold keys even after a disconnect: Google may have accepted the original.
    if (!idempotencyKey) return
    const now=Date.now()
    for (const [id,until] of seen) if (until<=now) seen.delete(id)
    requireValid(!seen.has(idempotencyKey) && seen.size<1024,'BUSY')
    seen.set(idempotencyKey,now+30*60000)
  }
  async function executeJob(
    version: number,
    idempotencyKey: string | undefined,
    validateInput: () => void,
    taskFn: (s: Settings, progress: (stage: Stage) => void) => Promise<Uint8Array>,
  ) {
    const s=settings
    requireValid(!stopped && version===epoch && !!listener && bound(s),'UNAVAILABLE')
    validateInput()
    reserveIdempotency(idempotencyKey)
    const ticket=Symbol()
    jobs.set(ticket,undefined)
    try {
      const data=await taskFn(s, stage=>{
        if (version===epoch && jobs.has(ticket)) jobs.set(ticket,stage)
      })
      requireValid(!stopped && version===epoch && bound(s),'ABORTED')
      error=undefined
      return data
    } catch(e) {
      if (version===epoch) error=codeOf(e)
      throw e
    } finally { jobs.delete(ticket) }
  }
  async function run(input:ImageRequest, version:number) {
    return executeJob(version, input.idempotencyKey, () => {
      requireValid(aliases.includes(input.model),'INVALID')
      const edit=input.images.length>0
      requireValid(!(edit && input.model===aliases[1]),'UNSUPPORTED')
    }, (s, progress) => {
      const edit=input.images.length>0
      const mode=edit || input.model===aliases[2] || (input.model===aliases[0] && s.generation==='task') ? 'task' : 'chat'
      return owner.run({profile:s.profile,binding:s.binding,mode,timeout:s.timeout},input,progress)
    })
  }
  async function runVideo(input:VideoRequest, version:number) {
    return executeJob(version, input.idempotencyKey, () => {
      requireValid(owner.runVideo,'UNAVAILABLE')
      requireValid(input.model===videoAlias,'INVALID')
    }, (s, progress) =>
      owner.runVideo!({profile:s.profile,binding:s.binding,mode:'task',timeout:s.timeout},input,progress))
  }
  async function runMusic(input:MusicRequest, version:number) {
    return executeJob(version, input.idempotencyKey, () => {
      requireValid(owner.runMusic,'UNAVAILABLE')
      requireValid(input.model===musicAlias,'INVALID')
    }, (s, progress) =>
      owner.runMusic!({profile:s.profile,binding:s.binding,mode:'chat',timeout:s.timeout},input,progress))
  }
  async function stop() {
    epoch++
    const prev=listener
    listener=undefined
    currentKey=''
    jobs.clear()
    await prev?.close()
  }
  async function launch(rotate=false) {
    await stop()
    error=undefined
    if (!settings.enabled || stopped) return
    if (!bound(settings)) { error='UNAVAILABLE';return }
    const version=epoch
    try {
      const secret=await key(settings.binding,rotate)
      if (stopped || !bound(settings)) return
      const opened=await listen({
        port:settings.port, key:secret, models:listModels,
        run:req=>run(req,version),
        ...(owner.runVideo?{runVideo:req=>runVideo(req,version)}:{}),
        ...(owner.runMusic?{runMusic:req=>runMusic(req,version)}:{}),
      })
      if (stopped || !bound(settings)) { await opened.close();return }
      listener=opened
      currentKey=secret
    } catch(e) { error=codeOf(e)==='STORAGE'?'STORAGE':'PORT' }
  }
  function exclusive<T>(fn:()=>Promise<T>):Promise<T> {
    const result=serial.then(fn)
    serial=result.then(()=>{},()=>{})
    return result
  }
  const start=exclusive(async()=>{ if(!failedRead) await launch() })
  async function handle(input:any,signal:AbortSignal) {
    if (input.action==='image-check') {
      signal.throwIfAborted()
      requireValid(Object.keys(input).length===1)
      requireValid(!stopped,'ABORTED')
      requireValid(!failedRead,'STORAGE')
      const current=settings
      if (bound(current)) await owner.refresh(current.profile,current.binding,signal)
      return snapshot()
    }
    return exclusive(async()=>{
      signal.throwIfAborted()
      requireValid(!stopped,'ABORTED')
      requireValid(!failedRead,'STORAGE')
      const {action,...fields}=input
      if (action==='image-settings') {
        requireValid(Object.keys(fields).every(k=>['enabled','profile','port','timeout','generation','editing'].includes(k)))
        const binding=owner.binding(fields.profile)
        if (fields.enabled) requireValid(binding,'UNAVAILABLE')
        const next=validate({...fields,binding:binding??''})
        store.save(next)
        settings=next
        await launch()
      } else {
        requireValid(!Object.keys(fields).length && ['image-key','image-rotate'].includes(action))
        requireValid(listener && bound(settings) && !!currentKey,'UNAVAILABLE')
        if (action==='image-key') return {...snapshot(),key:currentKey}
        await launch(true)
      }
      return snapshot()
    })
  }
  return {handle, snapshot, start,
    reconcile:()=>exclusive(async()=>{
      if (!stopped && settings.enabled && !!listener!==bound(settings)) await launch()
    }),
    dispose() { stopped=true; return exclusive(stop) },
  }
}
