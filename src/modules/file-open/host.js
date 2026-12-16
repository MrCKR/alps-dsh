import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { win32 as path } from 'node:path'
import { pathToFileURL } from 'node:url'
import { route, isHtml } from './model.js'

export const name = 'my-dsh/file-open'
export const inject = ['connection', 'sessionController', 'fs']
const programs = {
  edge: 'Microsoft/Edge/Application/msedge.exe', chrome: 'Google/Chrome/Application/chrome.exe',
  firefox: 'Mozilla Firefox/firefox.exe', brave: 'BraveSoftware/Brave-Browser/Application/brave.exe',
  vivaldi: 'Vivaldi/Application/vivaldi.exe', opera: 'Opera/launcher.exe', chromium: 'Chromium/Application/chrome.exe',
}
function drive(file) { return typeof file === 'string' && /^[a-z]:[\\/]/i.test(file) }
function valid(file) {
  if (!drive(file) || /[\x00-\x1f]/.test(file) || file.length > 32000) return false
  return file.slice(3).split(/[\\/]/).every(part => part && !/[<>:"|?*]|[ .]$|^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}
function inside(root,file) {
  const relative = path.relative(root,file)
  return relative && !path.isAbsolute(relative) && !relative.startsWith('..\\') && relative !== '..'
}
async function executable(file) {
  try { return (await lstat(file)).isFile() && !path.relative(file,await realpath(file)) } catch { return false }
}
export async function installed(env = process.env, exists = executable) {
  const paths = new Map()
  const locations = [...new Set([env.ProgramW6432,env.ProgramFiles,env['ProgramFiles(x86)'],env.LOCALAPPDATA].filter(drive))]
  for (const [key, suffix] of Object.entries(programs)) {
    for (const root of locations) {
      const file = path.join(root,suffix)
      if (await exists(file)) { paths.set(key,file); break }
    }
  }
  if (drive(env.SystemRoot)) {
    const file = path.join(env.SystemRoot,'System32','OpenWith.exe')
    if (await exists(file)) paths.set('choose',file)
  }
  return paths
}
export function launch(exe,file,chooser,start = spawn) {
  const env = {}
  for (const key of ['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','ProgramFiles','ProgramFiles(x86)','ProgramData','HOMEDRIVE','HOMEPATH','USERNAME','USERDOMAIN']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return new Promise((resolve,reject) => {
    const child = start(exe,[chooser ? file : pathToFileURL(file,{windows:true}).href], {
      shell:false, stdio:'ignore', detached:true, windowsHide:false, cwd:path.dirname(exe), env,
    })
    child.once('error',reject)
    child.once('spawn',() => { child.unref(); resolve() })
  })
}

export async function operate(ctx, body, signal, adapters = {}) {
  const { sessionId, path: file, action } = body ?? {}
  if (!valid(file) || typeof action !== 'string' || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 ||
      (action !== 'list' && action !== 'choose' && !Object.hasOwn(programs,action))) throw Error('Invalid request')
  signal.throwIfAborted()
  if (!ctx.sessionController.canOpenWorkspacePath()) throw Error('Unavailable')
  const {agent} = await ctx.sessionController.resolveAgent(sessionId)
  const root = agent?.session?.header?.cwd
  if (!drive(root) || !inside(root,file)) throw Error('Not in workspace')
  // Mirror DSH 0.2.2-rc.5 SessionController.verifyDesktopPath using the public fs methods.
  const normal = path.resolve(file)
  const mapped = ctx.fs.processPathFromHostPath(normal)
  if (mapped === undefined || ctx.fs.processPath(await ctx.fs.resolve(mapped,{signal})) !== normal) throw Error('Mapping failed')
  const canonical = adapters.realpath ?? realpath
  const target = await canonical(normal)
  if (!valid(target) || !inside(await canonical(root),target) || path.relative(normal,target) || !(await (adapters.lstat ?? lstat)(normal)).isFile()) throw Error('Invalid target')
  const catalog = await (adapters.installed ?? installed)()
  signal.throwIfAborted()
  if (action === 'list') return {available:[...catalog.keys()].filter(key => key === 'choose' || isHtml(target))}
  if (action !== 'choose' && !isHtml(target)) throw Error('HTML only')
  if (!catalog.has(action)) throw Error('Unavailable')
  await (adapters.launch ?? launch)(catalog.get(action),target,action === 'choose')
  return {ok:true}
}

async function parse(request) {
  const url = new URL(request.url)
  const host = new URL(`${url.protocol}//${request.headers.get('host') ?? url.host}`)
  if (request.method !== 'POST' || !['localhost','127.0.0.1','[::1]'].includes(host.hostname) ||
      request.headers.get('origin') !== host.origin || ![null,'same-origin'].includes(request.headers.get('sec-fetch-site')) ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) throw Error('Local client required')
  const parts = []
  let bytes = 0
  for await (const chunk of request.body) {
    if ((bytes += chunk.byteLength) > 128 * 1024) throw Error('Too large')
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}
export function apply(ctx) {
  if (process.platform !== 'win32') return
  ctx.effect(() => {
    const lifetime = new AbortController()
    const dispose = ctx.connection.fetch.register({ path:route, methods:['POST'], requestBody:'streaming', async fetch(request) {
      try {
        const result = await operate(ctx,await parse(request),AbortSignal.any([request.signal,lifetime.signal]))
        return Response.json(result,{headers:{'cache-control':'no-store'}})
      } catch { return Response.json({ok:false},{status:400}) }
    } })
    return () => { lifetime.abort(); dispose() }
  },'file-open: local browser choices')
}
