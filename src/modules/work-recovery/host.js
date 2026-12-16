import { recoveryFiles, validId } from './storage.js'
import { createRuntime } from './runtime.js'

export const path = '/api/alps-dsh/work-recovery'
const send = (object, status = 200) => Response.json(object, { status, headers: { 'cache-control': 'no-store' } })

// The connection's exact fetch route is owner-only. Desktop requests also have
// to originate in the local GUI, including when network exposure is enabled.
export async function handleRecovery(request, runtime) {
  if (request.method !== 'POST') return send({}, 405)
  const url = new URL(request.url)
  const host = request.headers.get('host') ?? url.host
  const origin = request.headers.get('origin')
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host) || (origin && origin !== `${url.protocol}//${host}`)
      || !['same-origin', 'none', null].includes(request.headers.get('sec-fetch-site'))) return send({}, 403)
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '') || !request.body) return send({}, 415)
  let input
  try {
    const reader = request.body.getReader()
    const chunks = []
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 128 * 1024) { await reader.cancel(); return send({}, 413) }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!['status', 'resume', 'discard'].includes(input.action)
      || (input.action !== 'status' && !validId(input.ticket))
      || (input.ids !== undefined && (!Array.isArray(input.ids) || !input.ids.every(validId)))) return send({}, 400)
  } catch { return send({}, 400) }
  try {
    request.signal.throwIfAborted()
    return send(await runtime.handle(input, request.signal))
  } catch { return send({ error: 'Recovery state unavailable. Refresh to check it.' }, 409) }
}

export function recoveryPlugin(bridge, settings) {
  return {
    name: 'alps-dsh/work-recovery',
    inject: ['connection', 'profileContext', 'sessionController', 'workspaceRegistry', 'agents', 'sessions', 'jobs', 'permissionPresets', 'agentPresets'],
    apply(ctx) {
      const config = () => ({
        auto: true, checkpoints: true, sessions: true, children: true, subagents: true,
        links: settings.sessionMessagesEnabled.get(),
      })
      const runtime = createRuntime({ ctx, bridge, config, files: recoveryFiles(ctx.profileContext.dir) })
      ctx.effect(() => () => runtime.dispose(), 'work recovery: save and release')
      ctx.effect(() => ctx.connection.fetch.register({ path, methods: ['POST'], requestBody: 'streaming', fetch: request => handleRecovery(request, runtime) }), 'work recovery: local route')
      ctx.on('agent/status', runtime.changed)
      ctx.on('session/event', (_session, event) => {
        if (['turn/start', 'turn/end', 'tool/call', 'tool/result', 'approval/asked', 'approval/decided'].includes(event.type)) runtime.changed()
      })
      runtime.changed()
    },
  }
}
