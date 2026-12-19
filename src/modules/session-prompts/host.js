import { route } from './contract.js'
import { registerInjection } from './injection.js'
import { openStore } from './store.js'
import { suggest } from './suggest.js'
import { registerRuleTool } from './rule-tool.js'

export const name = 'my-dsh/session-prompts'
export const inject = ['connection', 'sessionController', 'profileContext', 'systemPrompt', 'llm']

async function payload(request) {
  const { headers } = request
  const url = new URL(request.url)
  const local = new URL(`${url.protocol}//${headers.get('host') || url.host}`)
  const origin = headers.get('origin')
  const site = headers.get('sec-fetch-site')
  if (request.method !== 'POST' || !['localhost', '127.0.0.1', '[::1]'].includes(local.hostname)
    || (origin && origin !== local.origin) || (site && !['same-origin', 'none'].includes(site))
    || !request.body || headers.get('content-type')?.split(';')[0] !== 'application/json') {
    throw Object.assign(new Error('Invalid request'), { status: 403 })
  }
  const parts = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > 64 * 1024) throw new Error('Request too large')
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts).toString())
}

function respond(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

export function apply(ctx) {
  const store = openStore(ctx.profileContext.dir)
  registerInjection(ctx, store)
  ctx.inject(['tools', 'agents', 'userQuestions'], scope => registerRuleTool(scope, store))
  ctx.effect(() => {
    const lifetime = new AbortController()
    const dispose = ctx.connection.fetch.register({
      path: route, methods: ['POST'], requestBody: 'streaming',
      async fetch(request) {
        try {
          const signal = AbortSignal.any([lifetime.signal, request.signal])
          const cmd = await payload(request)
          signal.throwIfAborted()
          const current = store.snapshot(cmd.sessionId)
          // Displaying the card must not resume a cold session.
          if (cmd.action === 'get') return respond(current)
          if (!['suggest', 'saveRule', 'deleteRule', 'addFavorite', 'deleteFavorite', 'setMode', 'undo'].includes(cmd.action)) {
            throw new Error('Unknown action')
          }
          const { agent } = await ctx.sessionController.resolveAgent(cmd.sessionId)
          signal.throwIfAborted()
          if (agent.session.id !== cmd.sessionId) throw new Error('Session changed')
          if (cmd.action === 'suggest') {
            const text = await suggest(ctx, agent, { position: cmd.position, text: cmd.text, signal })
            return respond({ text })
          }
          return respond(await store.write(cmd, signal))
        } catch (error) {
          const message = error.code || error instanceof SyntaxError ? '无法处理会话规则请求。' : error.message
          return respond({ error: message }, [403, 409].includes(error.status) ? error.status : 400)
        }
      },
    })
    return async () => {
      lifetime.abort()
      await Promise.all([dispose(), store.settled()])
    }
  }, 'session-prompts: local rule operations')
}
