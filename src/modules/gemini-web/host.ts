import { createAdapter, providerHeaders } from './adapter/index.ts'
import { createBridge } from './browser/index.ts'
import { accountStore } from './accounts.ts'
import { manage, path } from './management.ts'
import { createRuntime } from './runtime.ts'
import { imageKeys, imageStore } from './images/service.ts'
import { colabKeys, colabStore } from './colab/service.ts'
import { registerColabTools } from './colab/tools.ts'

export const name = 'alps-dsh/gemini-web'
export const inject = ['llm', 'connection', 'profileContext']

export function apply(ctx: any) {
  const runtime = createRuntime({
    bridge: createBridge(),
    store: accountStore(ctx.profileContext.dir),
    images: {store:imageStore(ctx.profileContext.dir),key:imageKeys(() => ctx.get('credentials'))},
    colab: {store:colabStore(ctx.profileContext.dir),key:colabKeys(() => ctx.get('credentials'))},
    headers: providerHeaders,
    changed: () => ctx.emit('llm/models-updated', 'gemini-web'),
  })
  ctx.effect(() => () => runtime.dispose(), 'gemini-web: stop requests and release tabs')
  ctx.llm.registerAdapter(['gemini-web'], createAdapter(runtime.backend))
  ctx.effect(() => ctx.connection.fetch.register({
    path, methods: ['POST'], requestBody: 'streaming',
    fetch: (request: Request) => manage(request, runtime),
  }), 'gemini-web: owner settings')
  ctx.inject?.(['tools'], (scope: any) => scope.effect(() => registerColabTools(scope, runtime), 'gemini-web: colab tools'))
  ctx.effect(() => {
    const refresh = () => { void runtime.sync().catch(() => ctx.logger.warn('Gemini Web catalog sync failed')) }
    const timer = setInterval(refresh, 15 * 60_000)
    timer.unref()
    refresh()
    return () => clearInterval(timer)
  }, 'gemini-web: sync bound accounts')
}
