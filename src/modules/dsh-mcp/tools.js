import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import {
  BLOCKED_NATIVE_TOOLS,
  CORE_NATIVE_TOOL_SET,
  NATIVE_COMMAND_TOOLS,
  NATIVE_READ_TOOLS,
  NATIVE_SESSION_TOOLS,
  NATIVE_WRITE_TOOLS,
  QUERY_SESSION_TOOLS,
} from './contract.js'
import { sanitizeToolInputSchema } from './schema.js'

// Per-session serialization queue & turn counter for clean DSH timeline mirroring.
const sessionQueues = new WeakMap()
const sessionTurns = new WeakMap()
// Track message_ids dispatched before MCP session activation so session_wait still resolves them after activation.
const standaloneMessageIds = new Set()

// Safe service lookup: on a Cordis Context (`typeof ctx.get === 'function'`), NEVER read `ctx[key]`
// directly when `ctx.get(key)` returns undefined, or Cordis's Proxy throws `cannot get property without inject`!
export function getService(ctx, key) {
  if (!ctx) return undefined
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
}

function normalizeCompare(p) {
  const resolved = resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return ''
  try {
    const text = JSON.stringify(args)
    return text.length > 180 ? text.slice(0, 177) + '...' : text
  } catch {
    return ''
  }
}

function hostHintPrefix(settings) {
  const hint = settings.customInstructions ? ` (${settings.customInstructions})` : ''
  return `[Host: ${settings.instanceName}]${hint}`
}

function enqueueOnSession(session, fn) {
  const prev = sessionQueues.get(session) ?? Promise.resolve()
  const next = prev.then(fn)
  sessionQueues.set(session, next.catch(() => {}))
  return next
}

async function allocateTurn(session) {
  if (sessionTurns.has(session)) {
    const next = sessionTurns.get(session) + 1
    sessionTurns.set(session, next)
    return next
  }
  let maxTurn = 0
  if (typeof session?.readEvents === 'function' && Number(session.seq) > 0) {
    try {
      const events = await session.readEvents(Math.max(0, Number(session.seq) - 200), Number(session.seq))
      for (const ev of events) {
        if (typeof ev?.data?.turn === 'number' && ev.data.turn > maxTurn) {
          maxTurn = ev.data.turn
        }
      }
    } catch {
      // Ignore read errors on lightweight mock sessions.
    }
  }
  const next = maxTurn + 1
  sessionTurns.set(session, next)
  return next
}

function appendSafe(session, type, data, intent) {
  if (typeof session?.append !== 'function') return null
  try {
    return intent ? session.append(type, data, intent) : session.append(type, data)
  } catch {
    return null
  }
}

async function appendTimelineNote(agent, instanceName, text) {
  const session = agent?.session
  if (!session || typeof session.append !== 'function') return
  await enqueueOnSession(session, async () => {
    const turn = await allocateTurn(session)
    const step = 1
    appendSafe(session, 'turn/start', { turn })
    try {
      appendSafe(session, 'step/start', { turn, step })
      appendSafe(session, 'user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `[MCP · ${instanceName}] ${text}` }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      appendSafe(session, 'step/end', { turn, step })
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    } catch {
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    }
  })
}

export async function getWorkspaces(ctx) {
  const registry = getService(ctx, 'workspaceRegistry')
  const list = registry?.list?.() ?? []
  const seen = new Set()
  const out = []
  for (const ws of list) {
    if (!ws?.path) continue
    const key = normalizeCompare(ws.path)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id: ws.id ?? null,
      name: ws.title ?? ws.name ?? basename(ws.path),
      path: ws.path,
      session_count: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
    })
  }
  return out
}

function pickActiveOrSampleScope(ctx, store, standaloneKey) {
  const agents = getService(ctx, 'agents')
  const activeId = store?.getActiveSessionId?.()
  if (activeId && typeof agents?.get === 'function') {
    const active = agents.get(activeId)
    if (active) return active
  }
  if (standaloneKey !== undefined) return standaloneKey
  if (typeof agents?.list === 'function') {
    for (const agent of agents.list()) {
      if (agent?.session?.header?.origin !== 'subagent') return agent
    }
  }
  return undefined
}

function collectToolDefinitions(ctx, store, standaloneKey) {
  const toolsService = getService(ctx, 'tools')
  if (!toolsService?.getAll) return []
  const primaryScope = pickActiveOrSampleScope(ctx, store, standaloneKey)
  const candidates = []
  for (const scope of [primaryScope, standaloneKey, undefined]) {
    if (candidates.length > 0 && scope === undefined && standaloneKey !== undefined) continue
    try {
      const list = scope === undefined ? toolsService.getAll() : toolsService.getAll(scope)
      if (Array.isArray(list) && list.length > 0) {
        candidates.push(...list)
        if (scope === primaryScope && list.some(t => t?.name !== 'run_code')) break
      }
    } catch {
      // Try next scope fallback.
    }
  }
  return candidates
}

export async function discoverAllNativeTools(ctx, store, standaloneKey) {
  const defs = collectToolDefinitions(ctx, store, standaloneKey)
  const seen = new Set()
  const out = []
  for (const def of defs) {
    if (!def || typeof def.name !== 'string') continue
    if (BLOCKED_NATIVE_TOOLS.has(def.name) || def.name.startsWith('dsh_mcp_')) continue
    if (seen.has(def.name)) continue
    seen.add(def.name)
    out.push({
      name: def.name,
      description: String(def.description ?? '').slice(0, 400),
      host: def.host ?? 'bound',
      core: CORE_NATIVE_TOOL_SET.has(def.name),
      inputSchema: sanitizeToolInputSchema(def.parameters),
      definition: def,
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

function allowedPostActivationNames(settings, nativeMap) {
  const names = []
  if (settings.groups.filesRead) {
    for (const name of NATIVE_READ_TOOLS) {
      if (nativeMap.has(name)) names.push(name)
    }
  }
  if (settings.groups.filesWrite) {
    for (const name of NATIVE_WRITE_TOOLS) {
      if (nativeMap.has(name)) names.push(name)
    }
  }
  if (settings.groups.commands) {
    for (const name of NATIVE_COMMAND_TOOLS) {
      if (nativeMap.has(name)) names.push(name)
    }
  }
  if (settings.groups.passthrough) {
    for (const name of settings.passthroughAllow) {
      if (!CORE_NATIVE_TOOL_SET.has(name) && nativeMap.has(name)) names.push(name)
    }
  }
  return names
}

export async function listExposedTools(ctx, store, hooks = {}) {
  const settings = store.getSettings()
  const prefix = hostHintPrefix(settings)
  const standaloneKey = hooks.getToolScope?.()
  const nativeList = await discoverAllNativeTools(ctx, store, standaloneKey)
  const nativeMap = new Map(nativeList.map(t => [t.name, t]))
  const list = [
    {
      name: 'dsh_mcp_status',
      description: `${prefix} Show this DSH host name, custom instructions, registered workspaces, active MCP session (session_id & cwd), and enabled tool groups.`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'dsh_mcp_activate',
      description: `${prefix} REQUIRED before running file/search/command/native tools. Either pass "cwd" to create and claim a new read-only MCP session in that working directory, or pass "session_id" to reactivate an existing MCP-marked session (normal human sessions cannot be hijacked). All subsequent tool calls run natively in this cwd and appear live in the user’s DSH UI.`,
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Absolute working directory path to create a new MCP-marked session in.' },
          title: { type: 'string', description: 'Optional short task title shown in DSH sidebar.' },
          session_id: { type: 'string', description: 'Optional existing MCP-marked session ID to reactivate.' },
        },
      },
    },
    {
      name: 'dsh_mcp_deactivate',
      description: 'Release the currently active MCP session claim. The session stays permanently read-only in DSH for human review and can be reactivated later.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'dsh_mcp_note',
      description: '[Requires dsh_mcp_activate] Write a short visible intent/milestone note into the active MCP session timeline in DSH so the user can follow what you are doing.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Short note describing the current step or goal.' },
        },
        required: ['text'],
      },
    },
  ]

  // Shared DSH session collaboration & session query tools (usable before and after dsh_mcp_activate).
  if (settings.groups.sessions) {
    for (const name of NATIVE_SESSION_TOOLS) {
      const native = nativeMap.get(name)
      if (!native) continue
      const description = name === 'session_list'
        ? `${prefix} ${native.description}`
        : name === 'session_search'
          ? `[Requires dsh_mcp_activate] ${native.description}`
          : native.description
      list.push({
        name,
        description,
        inputSchema: native.inputSchema,
      })
    }
  }

  // Workspace, command, and passthrough native DSH tools (gated behind an active MCP session).
  for (const name of allowedPostActivationNames(settings, nativeMap)) {
    const native = nativeMap.get(name)
    if (!native) continue
    list.push({
      name,
      description: `[Requires dsh_mcp_activate] ${native.description || `DSH native tool: ${name}`}`,
      inputSchema: native.inputSchema,
    })
  }

  return list
}

function extractBatchOutcome(name, batch) {
  const first = batch?.results?.[0] ?? batch?.outcomes?.[0]
  if (!first) throw new Error(`工具 "${name}" 未返回结果。`)
  const result = first.result ?? first
  const blocks = result.content ?? []
  const text = Array.isArray(blocks)
    ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') || JSON.stringify(blocks)
    : typeof result === 'string' ? result : JSON.stringify(result)
  const isError = Boolean(first.isError || result.isError || first.error || result.error)
  return { content: [{ type: 'text', text }], isError }
}

async function resolveActiveMcpAgent(ctx, store, hooks = {}) {
  const activeId = store.getActiveSessionId()
  if (!activeId) {
    throw new Error('尚未激活 MCP 占位会话：在调用工作区/文件/命令行工具前，必须先调用 dsh_mcp_activate（传入 cwd 创建专属只读 MCP 会话，或传入已有 MCP 会话的 session_id 重新激活）。未激活前仅可使用 session_* 会话查询与协作指挥工具。')
  }
  const controller = getService(ctx, 'sessionController')
  if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持解析活动会话。')
  const resolved = await controller.resolveAgent(activeId)
  const agent = resolved?.agent
  if (!agent) {
    await store.releaseActiveSession()
    throw new Error(`当前占位的 MCP 会话（${activeId}）已不可用，请重新调用 dsh_mcp_activate。`)
  }
  await hooks.onActivateSession?.(agent)
  return agent
}

async function executeDefinitionStandalone(ctx, definition, { name, args, agent, signal, toolContext }) {
  const pipelineCtx = toolContext ?? ctx
  const toolsService = getService(pipelineCtx, 'tools') ?? getService(ctx, 'tools')
  const callId = `dsh-mcp-${randomUUID()}`
  const callBlock = {
    type: 'tool-call',
    id: callId,
    name,
    arguments: JSON.stringify(args ?? {}),
  }
  if (typeof pipelineCtx.waterfall === 'function' && typeof toolsService?.checkGuards === 'function' && typeof definition?.output?.render === 'function') {
    const pipeline = new ToolExecutionPipeline(pipelineCtx, {
      get: requested => (requested === name ? definition : undefined),
    })
    const batch = await executeToolBatch({
      calls: [callBlock],
      ...(agent ? { agent } : {}),
      signal,
    }, pipeline)
    return extractBatchOutcome(name, batch)
  }
  if (typeof definition?.execute === 'function') {
    const raw = await definition.execute(args, {
      callId,
      name,
      arguments: args,
      ...(agent ? { agent } : {}),
      signal,
      deferContext() {},
      concludeTurn() {},
    })
    if (typeof definition.output?.render === 'function') {
      const blocks = definition.output.render(args, raw)
      const text = Array.isArray(blocks)
        ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
        : JSON.stringify(raw)
      return { content: [{ type: 'text', text }], isError: false }
    }
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)
    return { content: [{ type: 'text', text }], isError: false }
  }
  if (typeof toolsService?.execute === 'function') {
    const batch = await toolsService.execute({
      calls: [callBlock],
      ...(agent ? { agent } : {}),
      signal,
    })
    return extractBatchOutcome(name, batch)
  }
  throw new Error(`工具 "${name}" 当前不可执行。`)
}

async function executeMirroredTool(ctx, store, agent, { name, args, signal }) {
  const session = agent.session
  const settings = store.getSettings()
  const toolsService = getService(ctx, 'tools')
  if (!toolsService?.execute) throw new Error('当前 DSH 环境未就绪原生工具执行服务。')
  const callId = `dsh-mcp-${randomUUID()}`
  const callBlock = {
    type: 'tool-call',
    id: callId,
    name,
    arguments: JSON.stringify(args ?? {}),
  }

  return enqueueOnSession(session, async () => {
    const turn = await allocateTurn(session)
    const step = 1
    appendSafe(session, 'turn/start', { turn })
    try {
      appendSafe(session, 'step/start', { turn, step })
      appendSafe(session, 'assistant/message', {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [callBlock],
          source: { kind: 'model', provider: 'dsh-mcp', model: settings.instanceName },
        },
        stream: [],
      }, { surfaceOp: 'append' })

      const batch = await toolsService.execute({
        calls: [callBlock],
        agent,
        signal,
        log: { turn, step },
      })
      const outcome = extractBatchOutcome(name, batch)

      appendSafe(session, 'step/end', { turn, step })
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      await store.touchMcpSession(agent.id)
      return outcome
    } catch (error) {
      appendSafe(session, 'step/end', { turn, step })
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      throw error
    }
  })
}

function enrichSessionListOutcome(outcome, store) {
  if (outcome.isError || !outcome.content?.[0]?.text) return outcome
  try {
    const parsed = JSON.parse(outcome.content[0].text)
    if (!parsed || !Array.isArray(parsed.items)) return outcome
    const activeId = store.getActiveSessionId()
    const enriched = {
      ...parsed,
      active_mcp_session_id: activeId,
      items: parsed.items.map(item => {
        const isMcp = Boolean(item?.session_id && store.isMcpSession(item.session_id))
        if (!isMcp) return item
        return {
          ...item,
          mcp_session: true,
          read_only_for_humans: true,
          ...(item.session_id === activeId && { active_mcp: true }),
        }
      }),
    }
    return { content: [{ type: 'text', text: JSON.stringify(enriched) }], isError: false }
  } catch {
    return outcome
  }
}

function recordStandaloneReceipt(outcome) {
  if (outcome.isError || !outcome.content?.[0]?.text) return
  try {
    const parsed = JSON.parse(outcome.content[0].text)
    if (typeof parsed?.message_id === 'string' && parsed.message_id) {
      if (standaloneMessageIds.size >= 512) {
        standaloneMessageIds.delete(standaloneMessageIds.values().next().value)
      }
      standaloneMessageIds.add(parsed.message_id)
    }
  } catch {}
}

function prepareSessionToolArgs(store, name, args) {
  const targetId = typeof args.session_id === 'string' ? args.session_id.trim() : ''
  if (name === 'session_send_message' && args.reply_to === undefined) {
    if (targetId && store.isMcpSession(targetId)) {
      throw new Error('该会话为远端 MCP 专属只读占位会话，不能作为普通会话发送对话消息；请使用 dsh_mcp_activate 激活它。')
    }
    return {
      ...args,
      ...(args.notify_on_complete === true && args.track === undefined ? { track: true } : {}),
      notify_on_complete: false,
    }
  }
  if (name === 'session_configure') {
    if (targetId && store.isMcpSession(targetId)) {
      throw new Error('该会话为远端 MCP 专属只读占位会话，不支持作为普通会话修改配置。')
    }
    return args
  }
  if (name === 'session_archive' && targetId && targetId === store.getActiveSessionId()) {
    throw new Error('不能归档当前正在占位的 MCP 会话，请先调用 dsh_mcp_deactivate 释放占位。')
  }
  if (name === 'session_create' && args.message !== undefined) {
    return { ...args, notify_on_complete: false }
  }
  return args
}

export async function callExposedTool(ctx, store, name, rawArgs, signal, hooks = {}) {
  const started = Date.now()
  const settings = store.getSettings()
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const standaloneKey = hooks.getToolScope?.()

  try {
    let outcome

    if (name === 'dsh_mcp_status') {
      const summary = store.sessionsSummary()
      const workspaces = await getWorkspaces(ctx)
      const result = {
        instance_name: settings.instanceName,
        endpoint_path: settings.endpointPath,
        custom_instructions: settings.customInstructions,
        active_session: summary.activeSession,
        mcp_sessions: summary.sessions,
        workspaces,
        groups: settings.groups,
      }
      outcome = { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false }
    } else if (name === 'dsh_mcp_activate') {
      const controller = getService(ctx, 'sessionController')
      if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持会话管理。')
      const requestedId = typeof args.session_id === 'string' ? args.session_id.trim() : ''
      let claimed
      let agent

      if (requestedId) {
        if (!store.isMcpSession(requestedId)) {
          throw new Error('只能激活已被标记为 MCP 专属的会话，禁止占用普通人类会话。请传 cwd 创建新的 MCP 占位会话，或传已有 MCP 会话 ID。')
        }
        const resolved = await controller.resolveAgent(requestedId)
        signal?.throwIfAborted()
        agent = resolved?.agent
        if (!agent) throw new Error(resolved?.error?.message || `未找到 MCP 会话：${requestedId}`)
        const rec = store.getMcpSession(requestedId)
        claimed = await store.claimMcpSession({
          sessionId: requestedId,
          cwd: agent.session?.header?.cwd || rec?.cwd || '',
          title: rec?.title || '',
          instanceName: settings.instanceName,
        })
        await hooks.onActivateSession?.(agent)
        await appendTimelineNote(agent, settings.instanceName, '远端 MCP 已重新激活占位此会话。')
      } else {
        const rawCwd = typeof args.cwd === 'string' ? args.cwd.trim() : ''
        if (!rawCwd || !isAbsolute(rawCwd)) {
          throw new Error('请提供有效的绝对路径 cwd（或提供已有 MCP 会话的 session_id）。')
        }
        const dirInfo = await stat(rawCwd).catch(() => null)
        if (!dirInfo?.isDirectory()) throw new Error(`目标目录不存在或不是文件夹：${rawCwd}`)
        const canonicalCwd = await realpath(rawCwd).catch(() => resolve(rawCwd))
        if (!controller.create) throw new Error('当前 DSH 环境不支持创建会话。')
        const registry = getService(ctx, 'workspaceRegistry')
        const workspaces = await getWorkspaces(ctx)
        let matchWs = workspaces.find(w => normalizeCompare(w.path) === normalizeCompare(canonicalCwd))
        if (!matchWs?.id && typeof registry?.create === 'function') {
          const createdWs = await registry.create(canonicalCwd)
          if (createdWs?.id) matchWs = createdWs
        }
        const created = await controller.create(matchWs?.id ? { workspaceId: matchWs.id } : { cwd: canonicalCwd })
        const sessionId = created.sessionId
        const shortTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 80) : basename(canonicalCwd)
        const fullTitle = `[MCP · ${settings.instanceName}] ${shortTitle}`
        if (typeof controller.rename === 'function') {
          await controller.rename({ sessionId, title: fullTitle }).catch(() => {})
        }
        const resolved = await controller.resolveAgent(sessionId)
        agent = resolved?.agent
        claimed = await store.claimMcpSession({
          sessionId,
          cwd: canonicalCwd,
          title: fullTitle,
          instanceName: settings.instanceName,
        })
        if (agent) {
          await hooks.onActivateSession?.(agent)
          await appendTimelineNote(agent, settings.instanceName, `已创建并激活 MCP 占位会话（cwd: ${canonicalCwd}）。`)
        }
      }

      const nativeList = await discoverAllNativeTools(ctx, store, standaloneKey)
      const nativeMap = new Map(nativeList.map(t => [t.name, t]))
      const sessionTools = settings.groups.sessions ? NATIVE_SESSION_TOOLS.filter(n => nativeMap.has(n)) : []
      const result = {
        activated: true,
        instance_name: settings.instanceName,
        session_id: claimed.sessionId,
        cwd: claimed.cwd,
        title: claimed.title,
        read_only_for_humans: true,
        unlocked_tools: ['dsh_mcp_note', ...sessionTools, ...allowedPostActivationNames(settings, nativeMap)],
      }
      outcome = { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false }
    } else if (name === 'dsh_mcp_deactivate') {
      const prevId = store.getActiveSessionId()
      if (prevId) {
        const controller = getService(ctx, 'sessionController')
        const resolved = await controller?.resolveAgent?.(prevId).catch(() => null)
        if (resolved?.agent) {
          await appendTimelineNote(resolved.agent, settings.instanceName, '远端 MCP 已释放占位（本会话保持永久只读供查看）。')
        }
      }
      await store.releaseActiveSession()
      outcome = {
        content: [{ type: 'text', text: JSON.stringify({ deactivated: true, previous_session_id: prevId }, null, 2) }],
        isError: false,
      }
    } else if (name === 'dsh_mcp_note') {
      const text = String(args.text ?? '').trim()
      if (!text) throw new Error('text 不能为空。')
      const agent = await resolveActiveMcpAgent(ctx, store, hooks)
      await appendTimelineNote(agent, settings.instanceName, text)
      await store.touchMcpSession(agent.id)
      outcome = {
        content: [{ type: 'text', text: JSON.stringify({ recorded: true, session_id: agent.id }, null, 2) }],
        isError: false,
      }
    } else {
      if (BLOCKED_NATIVE_TOOLS.has(name)) {
        throw new Error(`工具 "${name}" 属于内部受限工具，禁止通过远端 MCP 调用。`)
      }
      const isSessionTool = NATIVE_SESSION_TOOLS.includes(name)
      const isRead = NATIVE_READ_TOOLS.includes(name)
      const isWrite = NATIVE_WRITE_TOOLS.includes(name)
      const isCmd = NATIVE_COMMAND_TOOLS.includes(name)

      if (isSessionTool) {
        if (!settings.groups.sessions) throw new Error('会话协作与会话查询工具组未启用。')
      } else if (isRead) {
        if (!settings.groups.filesRead) throw new Error('原生文件读取与检索工具组未启用。')
      } else if (isWrite) {
        if (!settings.groups.filesWrite) throw new Error('原生文件写入与编辑工具组未启用。')
      } else if (isCmd) {
        if (!settings.groups.commands) throw new Error('原生命令行与后台任务工具组未启用。')
      } else if (!settings.groups.passthrough || !settings.passthroughAllow.includes(name)) {
        throw new Error(`工具 "${name}" 未在 DSH 远端 MCP 白名单中启用。`)
      }

      const activeId = store.getActiveSessionId()
      if (!activeId && (!isSessionTool || name === 'session_search')) {
        throw new Error('尚未激活 MCP 占位会话：在调用工作区/文件/命令行工具前，必须先调用 dsh_mcp_activate（传入 cwd 创建专属只读 MCP 会话，或传入已有 MCP 会话的 session_id 重新激活）。未激活前仅可使用 session_* 会话查询与协作指挥工具。')
      }

      // Resolve active MCP agent first when claimed so agent-scoped native tools are discovered accurately.
      const activeAgent = activeId ? await resolveActiveMcpAgent(ctx, store, hooks) : null
      const nativeList = await discoverAllNativeTools(ctx, store, standaloneKey)
      const nativeEntry = nativeList.find(t => t.name === name)
      if (!nativeEntry) {
        throw new Error(
          isSessionTool
            ? `当前未注册会话工具 "${name}"（请确认“设置 → alps-dsh → 会话协作”已开启）。`
            : `当前 DSH 环境未注册工具 "${name}"。`,
        )
      }

      const effectiveArgs = isSessionTool ? prepareSessionToolArgs(store, name, args) : args
      const useStandaloneWait = name === 'session_wait'
        && Array.isArray(effectiveArgs.message_ids)
        && effectiveArgs.message_ids.length > 0
        && effectiveArgs.message_ids.every(id => standaloneMessageIds.has(id))

      if (!activeAgent || useStandaloneWait) {
        let queryAgent
        if (QUERY_SESSION_TOOLS.includes(name)) {
          const targetSessionId = typeof effectiveArgs.session_id === 'string' ? effectiveArgs.session_id.trim() : ''
          if (!targetSessionId) {
            throw new Error(`未激活 MCP 占位会话前调用 "${name}" 须显式提供 session_id，或先调用 dsh_mcp_activate。`)
          }
          const controller = getService(ctx, 'sessionController')
          const resolved = await controller?.resolveAgent?.(targetSessionId)
          if (!resolved?.agent) throw new Error(resolved?.error?.message || `未找到会话：${targetSessionId}`)
          queryAgent = resolved.agent
        }
        outcome = await executeDefinitionStandalone(ctx, nativeEntry.definition, {
          name,
          args: effectiveArgs,
          agent: queryAgent,
          signal,
          toolContext: hooks.getToolContext?.(),
        })
        if (name === 'session_send_message' || name === 'session_create') {
          recordStandaloneReceipt(outcome)
        }
      } else {
        outcome = await executeMirroredTool(ctx, store, activeAgent, {
          name,
          args: effectiveArgs,
          signal,
        })
      }

      if (name === 'session_list') {
        outcome = enrichSessionListOutcome(outcome, store)
      }
    }

    store.recordAudit({
      tool: name,
      ok: !outcome.isError,
      durationMs: Date.now() - started,
      summary: summarizeArgs(args),
      ...(outcome.isError ? { error: outcome.content?.[0]?.text?.slice(0, 200) || 'Tool error' } : {}),
    })
    return outcome
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    store.recordAudit({
      tool: name,
      ok: false,
      durationMs: Date.now() - started,
      summary: summarizeArgs(args),
      error: message,
    })
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
  }
}
