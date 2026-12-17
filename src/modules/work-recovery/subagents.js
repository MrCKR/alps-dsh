// DSH 0.2.2-rc.5: subagent/manager.ts uses the child's own descriptor,
// its creator's durable catalog and the exact live root as ownership evidence.
const validId = id => typeof id === 'string' && id.trim() !== ''
const service = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]

/** Snapshot a live agent before shutdown. An ordinary fork may inherit a descriptor. */
export function describeSubagent(ctx, agent) {
  const session = agent.session
  const header = session.header
  const parentId = header.parentSession
  const native = header.origin === 'subagent'
  if (!native && parentId === undefined) return undefined
  const child = { kind: 'subagent', ...(validId(parentId) && { parentId }) }
  const unsupported = reason => ({ ...child, supported: false, reason })
  try {
    const projections = service(ctx, 'sessionProjections')
    const identity = (projections?.getProjections ? projections.getProjections(session, ['subagent']) : projections?.snapshot?.(session, ['subagent']))?.values.subagent
    const own = Number.isSafeInteger(identity?.seq) && identity.seq >= 0 && session.isOwnSeq(identity.seq)
    if (!native && !own) return undefined
    if (!own || identity.mode !== 'continuable') return unsupported('子代理缺少自身的可继续身份记录')
    if (!validId(parentId) || parentId === agent.id) return unsupported('子代理创建者无效')
    const runtime = service(ctx, 'subagents')
    const root = runtime?.rootOf(agent)
    if (!validId(root?.id) || root.id === agent.id || root.session.header.origin === 'subagent') {
      return unsupported('无法确认子代理的根会话')
    }
    child.rootId = root.id
    if (!runtime.listDescendants || !runtime.sendMessage || !service(ctx, 'sessionQuery')?.observeSession) {
      return unsupported('当前宿主不支持子代理冷恢复')
    }
    return { ...child, supported: true }
  } catch {
    return unsupported('子代理身份或运行归属不可用')
  }
}

/** The caller restores the ordinary root first, and checks interruption and pending work. */
export async function resumeSubagent(ctx, item, text, signal) {
  signal.throwIfAborted()
  const { sessionId, parentId, rootId } = item
  if (item.kind !== 'subagent' || item.supported !== true || ![sessionId, parentId, rootId].every(validId)
    || sessionId === parentId || sessionId === rootId || typeof text !== 'string' || !text.trim()) {
    throw new Error('缺少有效的子代理恢复记录或续行消息')
  }
  const runtime = service(ctx, 'subagents')
  const agents = service(ctx, 'agents')
  const query = service(ctx, 'sessionQuery')
  if (!runtime?.rootOf || !runtime.listDescendants || !runtime.sendMessage || !query?.observeSession || !agents?.get) {
    throw new Error('当前宿主不支持子代理冷恢复')
  }
  const root = agents.get(rootId)
  function checkOwner() {
    signal.throwIfAborted()
    if (root?.id !== rootId || root.session.header.origin === 'subagent' || agents.get(rootId) !== root || runtime.rootOf(root) !== root) {
      throw new Error('子代理根会话未就绪或已变更')
    }
    if (agents.get(sessionId)) throw new Error('子代理已在线，跳过重复唤醒')
  }
  checkOwner()
  const rows = await runtime.listDescendants(rootId, signal)
  signal.throwIfAborted()
  const row = rows.find(entry => entry.id === sessionId)
  // activity describes residency, not task success. Diagnostics never grant access.
  if (row?.kind !== 'child' || row.parentId !== parentId || row.mode !== 'continuable' || row.activity !== 'inactive') {
    throw new Error('子代理目录无法确认归属、可继续状态或离线状态')
  }
  const observation = await query.observeSession(sessionId, { signal })
  try {
    signal.throwIfAborted()
    const { header, inheritedEventCount, projections } = observation
    const identity = projections?.values.subagent
    if (observation.source !== 'prepared' || header.id !== sessionId || header.parentSession !== parentId
      || identity?.mode !== 'continuable' || !Number.isSafeInteger(identity.seq)
      || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || identity.seq < inheritedEventCount) {
      throw new Error('无法核实子代理的持久化身份')
    }
  } finally {
    observation[Symbol.dispose]()
  }
  checkOwner()
  // Native sendMessage restores only the target and checks the entire path again.
  // It has no requestId. Never retry an ambiguous receipt or reclassify it after abort.
  const messageId = await runtime.sendMessage(root, sessionId, [{ type: 'text', text }], { signal })
  if (!validId(messageId)) throw new Error('子代理唤醒回执不明，请核对后再继续')
  return { accepted: true, messageId }
}
