import { prefixText } from './contract.js'

function combined(rules, position) {
  return rules.filter(rule => rule.position === position).map(rule => rule.text).join('\n\n')
}

function human(message) {
  return message.role === 'user' && message.source?.kind === 'user' && !message.source.alpsPrefix
}

// DSH 0.3.0-rc.3 commits the returned batch once, before request retries.
// Keep the user's id, source/rpcId, attachments and all other pre-step decisions.
export function registerInjection(ctx, store) {
  const queued = new WeakMap()
  const current = session => combined(store.rules(session.id), 'prefix')
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'alps-dsh:session-rules', order: 10300, interpolate: false,
    text: ({ session }) => session ? combined(store.rules(session.id), 'system') : '',
  }))
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!human(message)) return
    const session = agent.session
    let entries = queued.get(session)
    if (!entries) queued.set(session, entries = new Map())
    entries.set(message.id, current(session))
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => queued.get(agent.session)?.delete(message.id))
  ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message') queued.get(session)?.delete(event.data.id)
  })
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const { session } = agent
    const entries = queued.get(session)
    const prefixes = new Map()
    for (const message of messages) {
      if (!human(message)) continue
      const prefix = entries?.get(message.id) ?? current(session)
      if (prefix) prefixes.set(message.id, prefix)
    }
    const decision = await next()
    if (!prefixes.size || decision.kind !== 'enter') return decision
    return { ...decision, messages: decision.messages.map(message => {
      const prefix = prefixes.get(message.id)
      if (!prefix || !human(message)) return message
      const block = { type: 'text', text: prefixText(prefix) }
      if (message.content[0]?.type === 'text' && message.content[0].text.startsWith(block.text)) return message
      return { ...message, source: { ...message.source, alpsPrefix: 1 }, content: [block, ...message.content] }
    }) }
  })
}
