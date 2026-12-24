import { defineTool } from '@deepseek-ai/dsh-tools'
import { DELIVERY_MODES } from './send-message.js'
import { PERMISSIONS } from './sessions.js'
import { createTreeHost } from './tree-host.js'
import { createCollaboration, managementTools } from './collaboration.js'

const text = { type: 'string' }
const bool = { type: 'boolean' }
const integer = { type: 'integer' }
const strings = { type: 'array', items: text }
const choices = values => ({ type: 'string', enum: [...values] })
const object = properties => ({ type: 'object', properties, additionalProperties: false })
const array = properties => ({ type: 'array', items: object(properties) })
const requiredText = { type: 'string', required: true }
const sessionSettings = { permission: text, provider: text, model: text, reasoning_effort: text }
const receipt = { source_session_id: requiredText, session_id: requiredText, accepted: bool, message_id: text, tracked: bool }
const notify = { ...bool, description: 'Notify the sender on tracked task end if enabled. Default true for tasks.' }
const definitions = [
  {
    name: 'session_send_message',
    host: 'independent',
    description: 'Message another unarchived ordinary session across workspaces. Acceptance means queued (pending non-tracked notices auto-coalesce). Use track for a task and session_wait for its report. Pass mode="steer" only to urgently stop or redirect the target session\'s active turn.',
    parameters: {
      session_id: requiredText, message: requiredText,
      mode: { ...choices(DELIVERY_MODES), description: 'Default queue (waits for active turn end; pending non-tracked notices coalesce). Use steer only for urgent mid-turn stop/redirection.' },
      track: { ...bool, description: 'Request one report and a waitable message_id.' },
      notify_on_complete: notify, reply_to: { ...text, description: 'Task message_id from the sender. Report up to 4000 characters.' },
      outcome: choices(['completed', 'failed', 'blocked']),
    },
    result: { ...receipt, reply_to: text, status: text },
  },
  {
    name: 'session_create',
    host: 'independent',
    description: 'Create a separate background session in the current or specified cwd workspace (auto-registering new workspace directories). No copied history. Optional message starts a tracked task. Do not exceed sender permissions. Reuse the returned ID.',
    parameters: {
      cwd: { ...text, description: 'Optional absolute workspace directory path. Defaults to the caller workspace; registers a new workspace if needed.' },
      title: text, message: text, permission: { ...choices(PERMISSIONS), description: 'Omit for plugin preference. default uses DSH General. inherit copies current permission.' },
      provider: text, model: { ...text, description: 'Inherit by default. Specify provider with a model ID.' }, reasoning_effort: text,
      agent_preset: text, notify_on_complete: notify,
    },
    result: { ...receipt, cwd: text, title: text, permission: text, agent_preset: text, model: object({ provider: text, model: text, reasoningEffort: text }) },
  },
  {
    name: 'session_move',
    host: 'independent',
    description: 'Move a session and its descendants within their workspace tree. Depth updates immediately (max 2). Preserve creator and task recipients. Set exactly one of parent_id or to_root:true.',
    parameters: { session_id: requiredText, parent_id: text, to_root: bool },
    result: { session_id: requiredText, parent_id: text, depth: integer, previous_parent_id: text },
  },
  {
    name: 'session_configure',
    host: 'independent',
    description: 'Update another idle ordinary session across workspaces without sending a message. Never exceed caller permissions. Omitted fields stay unchanged where supported.',
    parameters: {
      session_id: requiredText, permission: choices(PERMISSIONS), provider: text,
      model: { ...text, description: 'Set provider and model together to switch routes.' },
      reasoning_effort: { ...text, description: 'May be set alone. Use default to reset.' },
    },
    result: { session_id: requiredText, ...sessionSettings },
  },
  {
    name: 'session_archive',
    host: 'independent',
    description: 'Archive another ordinary session across workspaces. Refuses busy sessions unless stop_activity is true. Never exceed caller permissions.',
    parameters: {
      session_id: requiredText,
      stop_activity: { ...bool, description: 'Stop active turns before archiving. Default false refuses busy sessions.' },
    },
    result: { session_id: requiredText, archived: bool, already_archived: bool },
  },
  {
    name: 'session_unarchive',
    host: 'independent',
    description: 'Restore an archived ordinary session back to its workspace across workspaces. Never exceed caller permissions.',
    parameters: { session_id: requiredText },
    result: { session_id: requiredText, archived: bool, was_archived: bool },
  },
  {
    name: 'session_list',
    host: 'independent',
    description: 'List ordinary sessions by recent activity. Defaults to the current workspace; pass cwd or all_workspaces:true for cross-workspace queries, and include_archived:true to include archived sessions.',
    parameters: {
      cwd: { ...text, description: 'Optional workspace directory path to inspect instead of the current workspace.' },
      all_workspaces: { ...bool, description: 'List sessions across all workspaces and include workspace summaries.' },
      include_archived: { ...bool, description: 'Include archived sessions (marked with archived:true). Default false.' },
      query: text, status: choices(['running', 'idle', 'inactive']), created_by: text, offset: integer,
      limit: { ...integer, description: '1–100, default 20.' },
    },
    result: {
      source_session_id: text, cwd: text, next_offset: integer,
      workspaces: array({ workspace_id: text, cwd: text, title: text, session_count: integer }),
      items: array({
        session_id: text, title: text, status: text, updated_at: { type: 'number' }, blank: bool,
        cwd: text, archived: bool, created_by: text, parent_id: text, depth: integer, ...sessionSettings,
      }),
    },
  },
  {
    name: 'session_wait',
    host: 'independent',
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
      const visible = active && (!managementTools.has(definition.name) || settings.canCreate())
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
