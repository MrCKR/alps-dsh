import { execute, repoRoot } from './engine.js'
import { diffRequest } from './diff-host.js'
import { generate } from './ai-host.js'
import { route } from './model.js'

export const name = 'my-dsh/git-sidebar'
export const inject = ['connection', 'sessionController', 'sandboxPolicy']
const reads = new Set(['discover', 'status', 'refs', 'graph', 'detail', 'diff', 'generate'])

async function payload(request) {
  const url = new URL(request.url)
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  const local = new URL(`${url.protocol}//${request.headers.get('host') || url.host}`)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(local.hostname) || (origin && origin !== local.origin)
      || (site && !['same-origin', 'none'].includes(site)) || !request.body
      || request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw Error('Invalid Git request')
  const parts = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.length
    if (size > 1024 * 1024) throw Error('Git request exceeds 1 MiB')
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts).toString())
}

export function apply(ctx) {
  const busy = new Set()
  let ai
  ctx.inject(['llm', 'modelController'], scope => scope.effect(() => {
    ai = scope
    return () => { ai = undefined }
  }))
  ctx.effect(() => {
    const lifetime = new AbortController()
    const dispose = ctx.connection.fetch.register({
      path: route, methods: ['POST'], requestBody: 'streaming',
      async fetch(request) {
        const respond = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
        try {
          const { sessionId, cwd, operation } = await payload(request)
          if (typeof sessionId !== 'string' || !sessionId || typeof operation?.op !== 'string') throw Error('Invalid Git request')
          const { agent } = await ctx.sessionController.resolveAgent(sessionId)
          const session = agent?.session
          if (!cwd || session?.header?.cwd !== cwd) throw Error('Workspace changed. Reopen Source Control.')
          const policy = ctx.sandboxPolicy.resolve({ session })
          const write = !reads.has(operation.op)
          if (write && !['workspace-write', 'danger-full-access'].includes(policy.mode)) throw Error('Read-only session')
          if (write && busy.has(cwd)) throw Error('Another Git operation is running')
          if (write) busy.add(cwd)
          try {
            const signal = AbortSignal.any([request.signal, lifetime.signal])
            signal.throwIfAborted()
            if (['generate', 'diff', 'patch'].includes(operation.op)) {
              const dir = await repoRoot(cwd, operation.repo)
              signal.throwIfAborted()
              if (operation.op === 'generate') {
                if (!ai) throw Error('LLM unavailable')
                return respond(await generate(ai, session, dir, { ...operation, signal }))
              }
              return respond(await diffRequest(dir, operation))
            }
            if (['discard','undoCommit','resolve','abortMerge','deleteBranch','deleteTag','stashDrop','removeRemote'].includes(operation.op) && operation.confirmed !== true) throw Error('Confirmation required')
            return respond(await execute(cwd, operation))
          } finally { if (write) busy.delete(cwd) }
        } catch (error) {
          return respond({ error: String(error.message || error).slice(0, 4096) }, 400)
        }
      },
    })
    return () => { lifetime.abort(); dispose() }
  }, 'git-sidebar: session Git route')
}
