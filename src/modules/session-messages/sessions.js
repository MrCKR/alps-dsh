// DSH 0.3.0-rc.3. Keep native Session/Agent access in this adapter.
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export const PERMISSIONS = ['default', 'inherit', 'read-only', 'workspace-write', 'danger-full-access']
const levels = ['read-only', 'workspace-write', 'danger-full-access']

function normalizePathKey(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const trimmed = value.trim().replace(/[\\/]+$/, '') || value.trim()
  return process.platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed
}

function samePath(a, b) {
  if (!a || !b) return false
  return a === b || normalizePathKey(a) === normalizePathKey(b)
}

function checkSourceAgent(ctx, agent) {
  if (!agent) return
  if (ctx.workspaceRegistry.archivedSessionIds.includes(agent.id) || agent.session.header.origin === 'subagent') {
    throw new Error('Use an active ordinary session for collaboration')
  }
}

function workspaceOf(ctx, agent) {
  checkSourceAgent(ctx, agent)
  const registry = ctx.workspaceRegistry
  const workspace = registry.list().find(item => item.sessionIds.includes(agent.id))
  const cwd = workspace?.path ?? agent.session.header.cwd
  if (!cwd) throw new Error('Cannot determine source workspace')
  return { workspace, cwd }
}

async function resolveTargetWorkspace(ctx, agent, requestedCwd, { createIfMissing = false } = {}) {
  if (requestedCwd === undefined) {
    if (!agent) throw new Error('cwd is required when no originating session is active')
    return workspaceOf(ctx, agent)
  }
  checkSourceAgent(ctx, agent)
  if (typeof requestedCwd !== 'string' || !requestedCwd.trim()) throw new Error('cwd must not be empty')
  const raw = requestedCwd.trim()
  if (!isAbsolute(raw) && !raw.startsWith('/')) throw new Error('cwd must be an absolute directory path')
  const canonical = await realpath(raw).catch(() => raw)
  const registry = ctx.workspaceRegistry
  let workspace = registry.list().find(item => samePath(item.path, raw) || samePath(item.path, canonical))
  if (!workspace && createIfMissing && typeof registry.create === 'function') {
    workspace = await registry.create(canonical)
  }
  return { workspace, cwd: workspace?.path ?? canonical }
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
  if (!agent) {
    const name = choice === 'default' || choice === 'inherit' ? service.defaultPreset : choice
    if (name === 'auto' || name === 'custom' || !levels.includes(service.resolve(name)?.sandbox)) {
      throw new Error('Select a regular DSH permission preset before delegating work')
    }
    return name
  }
  const name = choice === 'default' ? service.defaultPreset : choice === 'inherit' ? service.current(agent.session) : choice
  return checkPermission(ctx, agent.session, name)
}

async function resolveTarget(ctx, agent, target, signal) {
  checkSourceAgent(ctx, agent)
  const id = target?.trim()
  if (!id || (agent && id === agent.id)) throw new Error('Expected another session, not the originating session')
  if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
    throw new Error('Target session is archived')
  }
  const result = await ctx.sessionController.resolveAgent(id)
  signal.throwIfAborted()
  if (!result?.agent) throw new Error(result?.error?.message ?? `Target session "${id}" not found`)
  const session = result.agent.session
  if (session.header.origin === 'subagent') throw new Error('Expected an ordinary session')
  const effective = ctx.permissionPresets.current(session)
  if (agent) checkPermission(ctx, agent.session, effective)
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
  if (args.all_workspaces === true && args.cwd !== undefined) {
    throw new Error('Specify either all_workspaces or cwd, not both')
  }
  const includeArchived = args.include_archived === true
  const allWorkspaces = args.all_workspaces === true || (!exec.agent && args.cwd === undefined)
  let workspace
  let cwd
  if (allWorkspaces) {
    if (exec.agent) ({ cwd } = workspaceOf(ctx, exec.agent))
  } else {
    ({ workspace, cwd } = await resolveTargetWorkspace(ctx, exec.agent, args.cwd))
  }
  const limit = args.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be 1–100')
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset')
  const { items } = await ctx.sessionController.list({}, exec.signal)
  const registry = ctx.workspaceRegistry
  const archived = new Set(registry.archivedSessionIds)
  const memberCwd = new Map()
  for (const ws of registry.list()) {
    for (const sid of ws.sessionIds ?? []) {
      if (ws.path && !memberCwd.has(sid)) memberCwd.set(sid, ws.path)
    }
  }
  const members = workspace && new Set(workspace.sessionIds)
  const rows = []
  for (const row of items) {
    const id = row.sessionId
    const isArchived = archived.has(id)
    if (row.origin === 'subagent' || (!includeArchived && isArchived)) continue
    const rowCwd = row.cwd ?? memberCwd.get(id) ?? ctx.agents.get?.(id)?.session?.header?.cwd
    if (!allWorkspaces && (members ? !members.has(id) : !samePath(rowCwd, cwd))) continue
    const hints = row.projections?.values
    const title = hints?.title ?? ''
    const status = row.running ? 'running' : row.agentAvailable ? 'idle' : 'inactive'
    const relation = parents.get(id)
    const creator = relation?.creator === undefined ? relation?.source : relation.creator
    const searchable = allWorkspaces ? `${title} ${id} ${rowCwd ?? ''}` : `${title} ${id}`
    if (args.query && !searchable.toLowerCase().includes(args.query.toLowerCase())) continue
    if (args.status && args.status !== status) continue
    if (args.created_by && creator !== args.created_by) continue
    rows.push({
      session_id: id, title, status, updated_at: row.updatedAt, blank: row.blank,
      ...(rowCwd && { cwd: rowCwd }), ...(isArchived && { archived: true }),
      ...(creator && { created_by: creator }), ...(relation?.source && { parent_id: relation.source }),
      depth: relation?.depth ?? 0, ...(hints?.permissions && { permission: hints.permissions.currentValue }),
      ...modelFields(hints?.modelSelection?.next ?? ctx.agents.get?.(id)?.model.current()),
    })
  }
  const page = rows.slice(offset, offset + limit)
  const workspaces = allWorkspaces
    ? registry.list().filter(ws => ws?.path).map(ws => ({
      ...(ws.id && { workspace_id: ws.id }),
      cwd: ws.path,
      ...((ws.title ?? ws.name) && { title: ws.title ?? ws.name }),
      session_count: Array.isArray(ws.sessionIds) ? ws.sessionIds.filter(sid => !archived.has(sid)).length : 0,
    }))
    : undefined
  const source = exec.agent?.id ?? exec.sourceId
  return {
    ...(source && { source_session_id: source }),
    ...(cwd && { cwd }),
    ...(workspaces && { workspaces }),
    items: page,
    ...(rows.length > offset + limit && { next_offset: offset + limit }),
  }
}

async function modelFor(ctx, agent, args, editing = false) {
  const current = agent?.model?.current?.()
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
    checkSourceAgent(ctx, agent)
    const permissions = ctx.permissionPresets
    const session = target.session
    if (ctx.agents.get(id) !== target || ctx.workspaceRegistry.archivedSessionIds.includes(id)
      || session.header.origin === 'subagent'
      || permissions.current(session) !== before || !sameModel(previous, target.model.current())) {
      throw new Error('Target changed during validation. Refresh session_list and retry.')
    }
    if (agent) {
      checkPermission(ctx, agent.session, before)
      checkPermission(ctx, agent.session, permission)
    }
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

async function inspectArchiveTarget(ctx, agent, target, signal) {
  checkSourceAgent(ctx, agent)
  const id = target?.trim()
  if (!id || (agent && id === agent.id)) throw new Error('Expected another session, not the originating session')
  const live = ctx.agents.get?.(id)
  if (live) {
    if (live.session.header.origin === 'subagent') throw new Error('Expected an ordinary session')
    if (agent) checkPermission(ctx, agent.session, ctx.permissionPresets.current(live.session))
    return id
  }
  const { items } = await ctx.sessionController.list({}, signal)
  signal.throwIfAborted()
  const row = items.find(item => item.sessionId === id)
  if (!row) throw new Error(`Target session "${id}" not found`)
  if (row.origin === 'subagent') throw new Error('Expected an ordinary session')
  const effective = row.projections?.values?.permissions?.currentValue ?? ctx.permissionPresets.defaultPreset
  if (agent && effective) checkPermission(ctx, agent.session, effective)
  return id
}

export async function archiveSession(ctx, args, exec, guard) {
  const id = await inspectArchiveTarget(ctx, exec.agent, args.session_id, exec.signal)
  const registry = ctx.workspaceRegistry
  if (typeof registry.archiveSession !== 'function') throw new Error('Workspace archive service unavailable')
  guard()
  if (registry.archivedSessionIds.includes(id)) return { session_id: id, archived: true, already_archived: true }
  await registry.archiveSession(id, args.stop_activity === true ? { stopActivity: true } : {})
  return { session_id: id, archived: true, already_archived: false }
}

export async function unarchiveSession(ctx, args, exec, guard) {
  const id = await inspectArchiveTarget(ctx, exec.agent, args.session_id, exec.signal)
  const registry = ctx.workspaceRegistry
  if (typeof registry.unarchiveSession !== 'function') throw new Error('Workspace unarchive service unavailable')
  guard()
  const wasArchived = registry.archivedSessionIds.includes(id)
  if (wasArchived) await registry.unarchiveSession(id)
  return { session_id: id, archived: false, was_archived: wasArchived }
}

export async function createSession(ctx, args, exec, record, guard, send) {
  const { agent } = exec
  const source = agent?.id ?? exec.sourceId
  if (args.message !== undefined && !args.message.trim()) throw new Error('Message must not be empty')
  if (args.title !== undefined && !args.title.trim()) throw new Error('Title must not be empty')
  const { workspace, cwd } = await resolveTargetWorkspace(ctx, agent, args.cwd, { createIfMissing: true })
  const permission = permissionFor(ctx, agent, args.permission)
  const model = await modelFor(ctx, agent, args)
  if (model) await ctx.llm.resolveCallConfig(model)
  const preset = args.agent_preset ?? (agent ? ctx.agentPresets?.presetForSession(agent.session) : undefined)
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
    if (agent) checkPermission(ctx, agent.session, permission)
    if (permissions.current(child.session) !== permission) permissions.set(child.session, permission)
    if (permissions.current(child.session) !== permission) throw new Error('Permission verification failed')
    // Controller.selectModel also persists the global default. Only change the child's selection.
    if (model) child.model.select(model)
    const named = args.title && await ctx.sessionController.rename({ sessionId: id, title: args.title })
    guard()
    if (permissions.current(child.session) !== permission) throw new Error('Permission changed before delivery')
    const receipt = args.message && await send({ session_id: id, message: args.message, mode: 'queue', track: true, notify_on_complete: args.notify_on_complete ?? true }, permission)
    return {
      session_id: id, source_session_id: source, cwd, permission, ...(named && { title: named.title }),
      ...(created.agentPreset && { agent_preset: created.agentPreset }), ...(model && { model }), accepted: false, ...receipt,
    }
  } catch (error) {
    throw new Error(`Session ${id} was created. Check it before retrying. ${error.message}`, { cause: error })
  }
}
