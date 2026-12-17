import { defineTool } from '@deepseek-ai/dsh-tools'
import { DELIVERY_MODES } from './send-message.js'
import { PERMISSIONS } from './sessions.js'
import { createTreeHost } from './tree-host.js'
import { createCollaboration } from './collaboration.js'

const text = { type: 'string' }
const bool = { type: 'boolean' }
const integer = { type: 'integer' }
const strings = { type: 'array', items: text }
const choices = values => ({ type: 'string', enum: [...values] })
const object = properties => ({ type: 'object', properties, additionalProperties: false })
const array = properties => ({ type: 'array', items: object(properties) })
const requiredText = { type: 'string', required: true }
const receipt = { source_session_id: requiredText, session_id: requiredText, accepted: bool, message_id: text, tracked: bool }
const notify = { ...bool, description: 'Notify the sender on tracked task end if enabled. Default true for tasks.' }
const definitions = [
  {
    name: 'session_send_message',
    description: 'Message another ordinary session in this workspace. Acceptance means queued. Use track for a task and session_wait for its report. A reply_to records one final report.',
    parameters: {
      session_id: requiredText, message: requiredText,
      mode: { ...choices(DELIVERY_MODES), description: 'Default steer for notes, queue for tracked tasks.' },
      track: { ...bool, description: 'Request one report and a waitable message_id.' },
      notify_on_complete: notify, reply_to: { ...text, description: 'Task message_id from the sender. Report up to 4000 characters.' },
      outcome: choices(['completed', 'failed', 'blocked']),
    },
    result: { ...receipt, reply_to: text, status: text },
  },
  {
    name: 'session_create',
    description: 'Create a separate background session in this workspace. No copied history. Optional message starts a tracked task. Do not exceed sender permissions. Reuse the returned ID.',
    parameters: {
      title: text, message: text, permission: { ...choices(PERMISSIONS), description: 'Omit for plugin preference. default uses DSH General. inherit copies current permission.' },
      provider: text, model: { ...text, description: 'Inherit by default. Specify provider with a model ID.' }, reasoning_effort: text,
      agent_preset: text, notify_on_complete: notify,
    },
    result: { ...receipt, cwd: text, title: text, permission: text, agent_preset: text, model: object({ provider: text, model: text, reasoningEffort: text }) },
  },
  {
    name: 'session_list',
    description: 'List ordinary sessions in this workspace by recent activity. Filter by title or ID, status, or creator in this Host lifetime. Idle does not imply success.',
    parameters: { query: text, status: choices(['running', 'idle', 'inactive']), created_by: text, offset: integer, limit: { ...integer, description: '1–100, default 20.' } },
    result: { source_session_id: text, cwd: text, next_offset: integer, items: array({ session_id: text, title: text, status: text, updated_at: { type: 'number' }, blank: bool, created_by: text, permission: text }) },
  },
  {
    name: 'session_wait',
    description: 'Wait for tracked messages sent by this session, including restored tasks. Reuse the original message_ids after recovery. turn_ended means no explicit report. Timeout returns progress. Use 0 for a snapshot.',
    parameters: { message_ids: { ...strings, required: true }, condition: choices(['any', 'all']), timeout_ms: { ...integer, description: '0–60000 ms, default 30000.' } },
    result: { timed_out: bool, tasks: array({ message_id: text, session_id: text, status: text, done: bool, result: text }) },
  },
]

export function registerSessionMessages(ctx, enabled, settings) {
  let tree
  ctx.inject?.(['connection', 'profileContext', 'workspaceRegistry'], scope => {
    const owner = createTreeHost(scope, enabled)
    tree = owner
    return () => {
      if (tree === owner) tree = undefined
      return owner.dispose()
    }
  })
  const service = createCollaboration(ctx, enabled, { ...settings, tree: () => tree })
  const tools = definitions.map(({ result, ...tool }) => defineTool({
    ...tool,
    output: { schema: object(result), render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => service.execute(tool.name, args, exec),
  }))
  const registered = new Map()
  let unsubscribe
  const sync = () => {
    const active = enabled()
    if (active) unsubscribe ??= ctx.on('session/event', service.observe)
    else {
      unsubscribe?.()
      unsubscribe = undefined
      service.reset()
    }
    for (const definition of tools) {
      const visible = active && (definition.name !== 'session_create' || settings.canCreate())
      if (visible && !registered.has(definition.name)) registered.set(definition.name, ctx.tools.register(definition))
      else if (!visible && registered.has(definition.name)) {
        registered.get(definition.name)()
        registered.delete(definition.name)
      }
    }
  }
  sync()
  const off = settings.subscribe(sync)
  return () => {
    off()
    unsubscribe?.()
    service.dispose()
    for (const dispose of registered.values()) dispose()
    registered.clear()
  }
}
