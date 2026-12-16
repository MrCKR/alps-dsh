import { describeSubagent, resumeSubagent } from './subagents.js'
import { validId } from './storage.js'

const safeReads = new Set(['read', 'glob', 'grep', 'read_image', 'session_list', 'session_search', 'session_wait', 'list_agents', 'job_list', 'session_event_read'])
export const eligible = row => row.state === 'running' || row.state === 'waiting'
const hold = (state, reason) => ({ state, reason })
const uncertain = reason => hold('uncertain', reason)
const skip = reason => hold('skipped', reason)

// Only inspect the current turn. Never store prompts, tool arguments or tool output here.
export function assess(events, item, afterRestart) {
  const calls = new Map()
  const approvals = new Set()
  let end, message, unsafe
  for (const { type, data, seq } of events) {
    if (type === 'turn/start' && data.turn > item.turn) return skip('已有新的会话轮次')
    if (seq < item.start) continue
    if (type === 'user/message') {
      if (afterRestart && seq >= item.seq) return skip('已有后续输入')
      message = true
    }
    if (type === 'approval/asked') approvals.add(data.id)
    if (type === 'approval/decided') approvals.delete(data.id)
    if (type === 'tool/call') calls.set(data.callId, data.name)
    if (type === 'tool/result') {
      const id = data.message?.source?.callId ?? data.message?.toolCallId
      if (calls.has(id) && !safeReads.has(calls.get(id)) && data.message?.isError && afterRestart && seq >= item.seq) unsafe = true
      calls.delete(id)
    }
    if (type === 'turn/end' && data.turn === item.turn) end = data.reason
  }
  const shutdown = end?.kind === 'aborted' && (end.reason?.kind === 'disposed' || (item.kind === 'subagent' && end.reason?.kind === 'parent'))
  if (end && end.kind !== 'interrupted' && !shutdown) {
    return skip(end.kind === 'completed' ? '原轮次已经结束' : '已取消或已停止')
  }
  if (approvals.size || [...calls.values()].some(name => ['ask_user_question', 'exit_plan_mode'].includes(name))) return hold('pending', '需本人处理审批或问题')
  if (unsafe || [...calls.values()].some(name => !safeReads.has(name))) return uncertain('工具执行结果待核实，避免重复操作')
  if (!message && !item.queued) return uncertain('没有找到已提交的原始请求')
  if (afterRestart && !end && !item.queued && !events.some(event => event.type === 'turn/start' && event.seq === item.start)) return uncertain('无法确认原轮次边界')
  return null
}

function address(item) {
  return item.kind === 'subagent'
    ? { kind: 'subagent', parentSessionId: item.parentId, childSessionId: item.id, mode: 'continuable' }
    : { kind: 'session', sessionId: item.id }
}
async function tail(ctx, item, signal) {
  const query = { address: address(item), maxMessages: 64, turnWindow: { minMessages: 1, minTurns: 1 } }
  let page = await ctx.sessionController.events(query, signal)
  const throughSeq = page.cursor
  const events = page.records.map(row => row.event)
  // Bound the amount of work for pathological histories. Never splice over a gap
  // or omit the original input when it falls outside the most recent page.
  for (let n = 1; page.hasMore && events[0]?.seq > item.start; ++n) {
    if (n >= 16) throw new Error('轮次过长，需手动检查')
    const beforeSeq = events[0].seq
    page = await ctx.sessionController.events({ ...query, throughSeq, beforeSeq }, signal)
    const previous = page.records.map(row => row.event)
    if (previous.at(-1)?.seq !== beforeSeq - 1) throw new Error('会话历史不连续')
    events.unshift(...previous)
  }
  return events
}
function modelOf(agent) {
  const value = agent.model.current()
  return value && { provider: value.provider, model: value.model, reasoningEffort: value.reasoningEffort }
}
function queueIds(inbox) { return [...inbox.nextTurn, ...inbox.nextStep].map(message => message.id) }
function project(ctx, id) { return ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(id))?.id }
function flags(item, config) {
  if (item.kind === 'subagent' && (!item.supported || !config.subagents)) return uncertain(item.reason || '当前子代理不支持恢复')
  if (item.kind === 'child' && !config.children) return uncertain('协作子会话恢复已关闭')
  if (item.kind === 'session' && !config.sessions) return uncertain('普通会话恢复已关闭')
}

export async function capture(ctx, links, config, signal, flush = false) {
  const collaboration = config.links ? links?.snapshot() : undefined
  const waiting = new Set(collaboration?.waits?.map(wait => wait.source))
  const items = []
  for (const agent of ctx.agents.list()) {
    signal.throwIfAborted()
    const { id, session } = agent
    if (!validId(id) || ctx.workspaceRegistry.archivedSessionIds.includes(id)) continue
    const jobs = ctx.jobs.list(id).some(job => ['running', 'stopping'].includes(job.status))
    const queue = queueIds(agent.inbox)
    if (agent.status !== 'running' && !jobs && !queue.length) continue
    const boundary = ctx.agents.turnBoundaryOf(session)
    const parentId = links?.parentOf(id)
    const item = { id, parentId, kind: parentId ? 'child' : 'session', turn: boundary.lastTurn, start: boundary.openTurnStartSeq ?? session.seq,
      seq: session.seq, createdAt: session.header.createdAt, cwd: session.header.cwd, state: waiting.has(id) ? 'waiting' : 'running',
      queue, queued: boundary.openTurnStartSeq == null && queue.length > 0 }
    try {
      if (session.header.origin === 'subagent') {
        item.kind = 'subagent'
        Object.assign(item, describeSubagent(ctx, agent))
      }
      item.workspace = project(ctx, item.rootId ?? id)
      item.permission = ctx.permissionPresets.current(session)
      item.model = modelOf(agent)
      item.preset = ctx.agentPresets.presetForSession(session)
      if (flush && !await ctx.sessions.flush(session)) throw new Error('Missing durability service')
      const blocked = flags(item, config)
      if (blocked) Object.assign(item, blocked)
      else if (jobs) Object.assign(item, uncertain('后台进程可能中断，需检查实际结果'))
      else if (item.queued && item.kind === 'subagent') Object.assign(item, uncertain('需核实子代理队列'))
      else {
        const state = await ctx.sessionController.state({ sessionId: id }, signal)
        if (state.pendingInput.length) Object.assign(item, hold('pending', '有待确认的问题或审批'))
        else if (!item.queued) Object.assign(item, assess(await tail(ctx, item, signal), item, false))
      }
      const projections = await ctx.sessionController.projections({ sessionId: id }, signal)
      const title = projections?.values?.title
      if (typeof title === 'string') item.title = title.slice(0, 180)
    } catch {
      signal.throwIfAborted()
      Object.assign(item, uncertain('当前无法验证会话或保存日志'))
    }
    if (item.state !== 'skipped') items.push(item)
  }
  return { items, collaboration }
}

export async function resumeOne(ctx, item, links, ticket, config, signal) {
  const id = item.id
  const root = item.rootId ?? id
  const blocked = flags(item, config)
  if (blocked) return blocked
  if (ctx.workspaceRegistry.archivedSessionIds.some(key => key === id || key === root) || project(ctx, root) !== item.workspace) return skip('工作区已改变或会话已归档')
  if (ctx.agents.get(id)?.status === 'running') return skip('已经在运行')
  const snapshot = await ctx.sessionController.projections({ sessionId: id }, signal)
  if (snapshot?.kind !== 'sequenced' || snapshot.asOfSeq + 1 < item.seq) return uncertain('原会话已回退或不可用')
  if (snapshot.values.permissions?.currentValue !== item.permission) return uncertain('权限已经变化')
  const inbox = snapshot.values.inbox
  if (!inbox) return uncertain('无法核实消息队列')
  const pending = [...inbox['next-turn'], ...inbox['next-step']].map(message => message.id)
  if (pending.some(key => !item.queue.includes(key))) return skip('已有新消息等待处理')
  const events = await tail(ctx, item, signal)
  if (!item.queued) {
    const issue = assess(events, item, true)
    if (issue) return issue
  }
  signal.throwIfAborted()
  const { agent } = await ctx.sessionController.resolveAgent(root)
  if (!agent) return uncertain('无法恢复原会话')
  signal.throwIfAborted()
  const requestId = `alps-resume-${ticket}-${id}`
  let text = '[DSH 工作恢复通知] DSH 重启后继续本会话被中断的任务。先核实当前文件、工具结果和已完成进度，只推进未完成工作。不要重复启动已经派发的任务、执行结果不明的外部操作或代替用户批准。已有结果不确定时先向用户确认。此通知不授予额外权限。'
  if (item.kind === 'subagent') {
    if (pending.length) return skip('子代理有待处理的输入')
    const receipt = await resumeSubagent(ctx, { ...item, sessionId: id }, text, signal)
    return receipt?.accepted ? hold('resumed', '子代理已收到续行请求') : uncertain('未确认子代理是否收到请求')
  }
  if (agent.session.header.createdAt !== item.createdAt || agent.session.header.cwd !== item.cwd || agent.session.header.origin === 'subagent'
    || ctx.permissionPresets.current(agent.session) !== item.permission || ctx.agentPresets.presetForSession(agent.session) !== item.preset
    || JSON.stringify(modelOf(agent)) !== JSON.stringify(item.model)) return uncertain('会话身份、权限、模型或预设已变化')
  if (pending.length || item.queued || agent.status === 'running' || queueIds(agent.inbox).length) return skip('沿用原生收件箱，不重复投递')
  if (ctx.agents.turnBoundaryOf(agent.session).lastTurn !== item.turn) return skip('已进入新的轮次')
  const hint = links?.prepareResume(id, requestId)
  if (hint) text += `\n${hint}`
  const receipt = await ctx.sessionController.prompt({ sessionId: id, requestId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
  return receipt?.accepted ? hold('resumed', '已提交续行请求') : uncertain('未确认是否收到请求')
}
