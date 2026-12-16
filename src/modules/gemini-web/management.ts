import { codeOf, failure } from './accounts.ts'
import type { createRuntime } from './runtime.ts'

export const path = '/api/alps-dsh/gemini-web'
const reply = (body: unknown, status=200) => Response.json(body,{status,headers:{'cache-control':'no-store'}})

// Exact DSH fetch routes require owner access. Also require a local browser origin
// and a JSON POST, including when the desktop is exposed to a remote client.
export async function manage(request:Request, runtime:Pick<ReturnType<typeof createRuntime>, 'handle'>) {
  if (request.method !== 'POST') return reply({error:'INVALID'},405)
  const url = new URL(request.url)
  const host = request.headers.get('host') ?? url.host
  const origin = request.headers.get('origin')
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) || !['http:','https:'].includes(url.protocol)
    || origin !== `${url.protocol}//${host}` || ![null,'same-origin'].includes(request.headers.get('sec-fetch-site'))) {
    return reply({error:'FORBIDDEN'},403)
  }
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '') || !request.body) return reply({error:'INVALID'},415)
  const isColabLaunch = request.headers.get('x-alps-colab-launch') === '1'
  const maxBytes = isColabLaunch ? 128 * 1024 : 4096
  const reader=request.body.getReader()
  const chunks:Uint8Array[]=[]
  const abort=()=>{ void reader.cancel().catch(()=>{}) }
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(10000)])
  signal.addEventListener('abort',abort,{once:true})
  let body:unknown
  try {
    let size=0
    while(true){
      signal.throwIfAborted()
      const {value,done}=await reader.read()
      if(done) break
      size+=value.byteLength
      if(size>maxBytes){abort();return reply({error:'INVALID'},413)}
      chunks.push(value)
    }
    if(signal.aborted) throw failure('ABORTED')
    body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {return reply({error:'INVALID'},400)}
  finally {signal.removeEventListener('abort',abort); reader.releaseLock()}
  if (isColabLaunch && (body as any)?.action !== 'colab-launch') return reply({error:'INVALID'},400)
  try {return reply(await runtime.handle(body,request.signal))}
  catch(e){
    const error=codeOf(e)
    return reply({error},error==='INVALID'?400:error==='BUSY'?409:503)
  }
}
