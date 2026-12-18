// DSH 0.3.0-rc.3. Keep native Session/Agent access in this adapter.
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

async function resolveTarget(ctx, agent, target, signal) {
  const { workspace, cwd } = workspaceOf(ctx, agent)
  if (!target?.trim() || target === agent.id) throw new Error('Expected another session, not the originating session')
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
  return { target: result.agent, permission: effective }
}

export async function verifyTarget(ctx, agent, target, signal) {
  return (await resolveTarget(ctx, agent, target, signal)).permission
}

function modelFields(selection) {
  if (!selection) return {}
  const { provider, model, reasoningEffort } = selection
  return { provider, model, ...(reasoningEffort && { reasoning_effort: reasoningEffort }) }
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
    const relation = parents.get(id)
    const creator = relation?.creator === undefined ? relation?.source : relation.creator
    if (args.query && !`${title} ${id}`.toLowerCase().includes(args.query.toLowerCase())) continue
    if (args.status && args.status !== status) continue
    if (args.created_by && creator !== args.created_by) continue
    rows.push({ session_id: id, title, status, updated_at: row.updatedAt, blank: row.blank,
      ...(creator && { created_by: creator }), ...(relation?.source && { parent_id: relation.source }),
      depth: relation?.depth ?? 0, ...(hints?.permissions && { permission: hints.permissions.currentValue }),
      ...modelFields(hints?.modelSelection?.next ?? ctx.agents.get?.(id)?.model.current()) })
  }
  const page = rows.slice(offset, offset + limit)
  return { source_session_id: exec.agent.id, cwd, items: page, ...(rows.length > offset + limit && { next_offset: offset + limit }) }
}

async function modelFor(ctx, agent, args, editing = false) {
  const current = agent.model.current()
  const changeRoute = args.provider !== undefined || (args.model !== undefined && (editing || args.model !== 'inherit'))
  if (!changeRoute && args.reasoning_effort === undefined) return current
  const { provider, model } = changeRoute ? args : current ?? {}
  if (!provider?.trim() || !model?.trim() || model === 'inherit') throw new Error('Specify both provider and model')
  const controller = typeof ctx.get === 'function' ? ctx.get('modelController') : ctx.modelController
  if (!controller?.catalog) throw new Error('Model catalog unavailable')
  const catalog = await controller.catalog()
  const entry = catalog.groups.find(group => group.id === provider)?.models.find(item => item.id === model)
  if (!entry || !catalog.routableProviders.includes(provider)) throw new Error('Model route unavailable')
  const efforts = entry.reasoning?.efforts.map(item => item.id) ?? []
  let effort = args.reasoning_effort
  if (effort === 'default') effort = undefined
  else if (effort !== undefined) {
    if (!efforts.includes(effort)) throw new Error(`Unsupported reasoning effort. Available: ${[...efforts, 'default'].join(', ')}`)
  } else if (editing && current?.provider === provider && current.model === model) effort = current.reasoningEffort
  else if (editing && efforts.includes(current?.reasoningEffort)) effort = current.reasoningEffort
  else effort = entry.reasoning?.defaultEffort
  return { provider, model, ...(effort && { reasoningEffort: effort }) }
}

function sameModel(a, b) {
  return a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort
}

export async function configureSession(ctx, args, exec, guard) {
  const { agent, signal } = exec
  const id = args.session_id
  const changeModel = args.provider !== undefined || args.model !== undefined || args.reasoning_effort !== undefined
  if (!changeModel && args.permission === undefined) throw new Error('Provide permission, provider and model, or reasoning_effort')
  const { target, permission: before } = await resolveTarget(ctx, agent, id, signal)
  if (target.status !== 'idle') throw new Error('Target session is busy')
  const permission = args.permission === undefined ? before : permissionFor(ctx, agent, args.permission)
  const previous = target.model.current()
  const selected = changeModel ? await modelFor(ctx, target, args, true) : previous
  if (changeModel) await ctx.llm.resolveCallConfig(selected)
  guard()
  // Claim idle only after asynchronous catalog checks. No global model setter,
  // no interruption of active turns and no interleaved prompts during writes.
  return target.runMaintenance(async maintenance => {
    maintenance.throwIfAborted()
    guard()
    const { workspace, cwd } = workspaceOf(ctx, agent)
    const permissions = ctx.permissionPresets
    const session = target.session
    if (ctx.agents.get(id) !== target || ctx.workspaceRegistry.archivedSessionIds.includes(id)
      || !workspace?.sessionIds.includes(id) || session.header.cwd !== cwd || session.header.origin === 'subagent'
      || permissions.current(session) !== before || !sameModel(previous, target.model.current())) {
      throw new Error('Target changed during validation. Refresh session_list and retry.')
    }
    checkPermission(ctx, agent.session, before)
    checkPermission(ctx, agent.session, permission)
    try {
      if (permission !== before) permissions.set(session, permission)
      if (permissions.current(session) !== permission) throw new Error('Permission verification failed')
      if (changeModel && !sameModel(previous, selected)) target.model.select(selected)
      if (!sameModel(target.model.current(), selected)) throw new Error('Model verification failed')
    } catch (error) {
      try {
        if (permissions.current(session) !== before) permissions.set(session, before)
        if (previous && !sameModel(target.model.current(), previous)) target.model.select(previous)
        if (permissions.current(session) !== before || !sameModel(target.model.current(), previous)) throw new Error('Verification failed')
      } catch { throw new Error(`Session ${id} may be partially configured. Check its settings. ${error.message}`) }
      throw error
    }
    return { session_id: id, permission, ...modelFields(selected) }
  })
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
