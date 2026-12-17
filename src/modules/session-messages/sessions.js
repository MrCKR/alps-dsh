// DSH 0.2.2-rc.5. Keep native Session/Agent access in this adapter.
export const PERMISSIONS = ['default', 'inherit', 'read-only', 'workspace-write', 'danger-full-access']
const levels = ['read-only', 'workspace-write', 'danger-full-access']

function workspaceOf(ctx, agent) {
  const registry = ctx.workspaceRegistry
  if (registry.archivedSessionIds.includes(agent.id) || agent.session.header.origin === 'subagent') {
    throw new Error('Use an active ordinary session for collaboration')
  }
  const workspace = registry.list().find(item => item.sessionIds.includes(agent.id))
  const cwd = workspace?.path ?? agent.session.header.cwd
  if (!cwd) throw new Error('Cannot determine source workspace')
  return { workspace, cwd }
}

function checkPermission(ctx, source, name) {
  const service = ctx.permissionPresets
  const current = service.current(source)
  if (current === 'custom' || current === 'auto' || name === 'auto' || name === 'custom') {
    throw new Error('Select a regular DSH permission preset before delegating work')
  }
  const from = service.resolve(current)
  const to = service.resolve(name)
  const level = levels.indexOf(to.sandbox)
  if (level < 0 || level > levels.indexOf(from.sandbox) || (from.approval === 'ask' && to.approval === 'never' && level === levels.indexOf(from.sandbox))) {
    throw new Error(`Cannot delegate from ${current} to ${name}. Choose inherit or a more restricted permission.`)
  }
  return name
}

export function permissionFor(ctx, agent, choice = 'default') {
  if (!PERMISSIONS.includes(choice)) throw new Error('Invalid permission')
  const service = ctx.permissionPresets
  const name = choice === 'default' ? service.defaultPreset : choice === 'inherit' ? service.current(agent.session) : choice
  return checkPermission(ctx, agent.session, name)
}

export async function verifyTarget(ctx, agent, target, signal) {
  const { workspace, cwd } = workspaceOf(ctx, agent)
  if (target === agent.id) throw new Error('Cannot message the originating session')
  if (ctx.workspaceRegistry.archivedSessionIds.includes(target) || (workspace && !workspace.sessionIds.includes(target))) {
    throw new Error('Target is archived or outside this workspace')
  }
  const result = await ctx.sessionController.resolveAgent(target)
  signal.throwIfAborted()
  if (!result.agent) throw new Error(result.error.message)
  const session = result.agent.session
  if (session.header.cwd !== cwd || session.header.origin === 'subagent') throw new Error('Expected an ordinary session in this workspace')
  const effective = ctx.permissionPresets.current(session)
  checkPermission(ctx, agent.session, effective)
  return effective
}

export async function listSessions(ctx, args, exec, parents) {
  const { workspace, cwd } = workspaceOf(ctx, exec.agent)
  const limit = args.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be 1–100')
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset')
  const { items } = await ctx.sessionController.list({}, exec.signal)
  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
  const members = workspace && new Set(workspace.sessionIds)
  const rows = []
  for (const row of items) {
    const id = row.sessionId
    if (row.origin === 'subagent' || archived.has(id) || (members ? !members.has(id) : row.cwd !== cwd)) continue
    const hints = row.projections?.values
    const title = hints?.title ?? ''
    const status = row.running ? 'running' : row.agentAvailable ? 'idle' : 'inactive'
    const creator = parents.get(id)?.source
    if (args.query && !`${title} ${id}`.toLowerCase().includes(args.query.toLowerCase())) continue
    if (args.status && args.status !== status) continue
    if (args.created_by && creator !== args.created_by) continue
    rows.push({ session_id: id, title, status, updated_at: row.updatedAt, blank: row.blank,
      ...(creator && { created_by: creator }), ...(hints?.permissions && { permission: hints.permissions.currentValue }) })
  }
  const page = rows.slice(offset, offset + limit)
  return { source_session_id: exec.agent.id, cwd, items: page, ...(rows.length > offset + limit && { next_offset: offset + limit }) }
}

async function modelFor(ctx, agent, args) {
  if (args.provider !== undefined || (args.model !== undefined && args.model !== 'inherit')) {
    if (!args.provider?.trim() || !args.model?.trim() || args.model === 'inherit') throw new Error('Specify both provider and model')
    const modelController = typeof ctx.get === 'function' ? ctx.get('modelController') : ctx.modelController
    if (!modelController?.catalog) throw new Error('Model catalog unavailable')
    const catalog = await modelController.catalog()
    const model = catalog.groups.find(group => group.id === args.provider)?.models.find(item => item.id === args.model)
    if (!model || !catalog.routableProviders.includes(args.provider)) throw new Error('Model route unavailable')
    if (args.reasoning_effort && !model.reasoning?.efforts.some(item => item.id === args.reasoning_effort)) throw new Error('Unsupported reasoning effort')
    const effort = args.reasoning_effort ?? model.reasoning?.defaultEffort
    return { provider: args.provider, model: args.model, ...(effort && { reasoningEffort: effort }) }
  }
  if (args.reasoning_effort !== undefined) throw new Error('Specify provider and model with reasoning_effort')
  return agent.model.current()
}

export async function createSession(ctx, args, exec, record, guard, send) {
  const { agent } = exec
  const { workspace, cwd } = workspaceOf(ctx, agent)
  if (args.message !== undefined && !args.message.trim()) throw new Error('Message must not be empty')
  if (args.title !== undefined && !args.title.trim()) throw new Error('Title must not be empty')
  const permission = permissionFor(ctx, agent, args.permission)
  const model = await modelFor(ctx, agent, args)
  if (model) await ctx.llm.resolveCallConfig(model)
  const preset = args.agent_preset ?? ctx.agentPresets?.presetForSession(agent.session)
  guard()
  const created = await ctx.sessionController.create({ ...(workspace ? { workspaceId: workspace.id } : { cwd }), ...(preset && { agentPreset: preset }) })
  const id = created.sessionId
  try {
    await record(id)
    guard()
    const { agent: child, error } = await ctx.sessionController.resolveAgent(id)
    if (!child) throw new Error(error.message)
    guard()
    const permissions = ctx.permissionPresets
    checkPermission(ctx, agent.session, permission)
    if (permissions.current(child.session) !== permission) permissions.set(child.session, permission)
    if (permissions.current(child.session) !== permission) throw new Error('Permission verification failed')
    // Controller.selectModel also persists the global default. Only change the child's selection.
    if (model) child.model.select(model)
    const named = args.title && await ctx.sessionController.rename({ sessionId: id, title: args.title })
    guard()
    if (permissions.current(child.session) !== permission) throw new Error('Permission changed before delivery')
    const receipt = args.message && await send({ session_id: id, message: args.message, mode: 'queue', track: true, notify_on_complete: args.notify_on_complete ?? true }, permission)
    return { session_id: id, source_session_id: agent.id, cwd, permission, ...(named && { title: named.title }),
      ...(created.agentPreset && { agent_preset: created.agentPreset }), ...(model && { model }), accepted: false, ...receipt }
  } catch (error) {
    throw new Error(`Session ${id} was created. Check it before retrying. ${error.message}`, { cause: error })
  }
}
