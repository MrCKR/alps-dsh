import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  BLOCKED_NATIVE_TOOLS,
  CORE_NATIVE_TOOL_SET,
  NATIVE_COMMAND_TOOLS,
  NATIVE_READ_TOOLS,
  NATIVE_WRITE_TOOLS,
} from './contract.js'
import { sanitizeToolInputSchema } from './schema.js'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__'])
const PREFIX_START = '<alps-message-prefix>\n'
const PREFIX_END = '\n</alps-message-prefix>'

// Per-session serialization queue & turn counter for clean DSH timeline mirroring.
const sessionQueues = new WeakMap()
const sessionTurns = new WeakMap()
const fallbackJobs = new Map() // jobId -> { id, command, cwd, status, exitCode, output, startedAt, child }

function normalizeCompare(p) {
  const resolved = resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function stripMessagePrefix(text) {
  if (typeof text !== 'string') return ''
  if (!text.startsWith(PREFIX_START)) return text
  const cut = text.indexOf(PREFIX_END, PREFIX_START.length)
  return cut < 0 ? text : text.slice(cut + PREFIX_END.length).trimStart()
}

function extractEventMessages(events, limit = 30) {
  const messages = []
  for (const ev of events) {
    if (ev?.surfaceOp && ev.surfaceOp !== 'append') continue
    if (ev?.type === 'user/message') {
      const msg = ev.data
      if (msg?.source?.kind !== 'user') continue
      const content = Array.isArray(msg.content) ? msg.content : []
      const text = content
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => stripMessagePrefix(b.text))
        .filter(Boolean)
        .join('\n')
        .trim()
      if (text) messages.push({ seq: ev.seq, role: 'user', text })
    } else if (ev?.type === 'assistant/message') {
      const msg = ev.data?.message ?? ev.data
      if (msg?.source?.kind && msg.source.kind !== 'model') continue
      const content = Array.isArray(msg?.content) ? msg.content : []
      const text = content
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .filter(Boolean)
        .join('\n')
        .trim()
      const tools = content
        .filter(b => b?.type === 'tool-call' && b.name)
        .map(b => b.name)
      if (text || tools.length > 0) {
        messages.push({ seq: ev.seq, role: 'assistant', ...(text ? { text } : {}), ...(tools.length ? { tools } : {}) })
      }
    }
  }
  return messages.slice(-limit)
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

async function sleep(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(resolvePromise, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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
  const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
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
      name: ws.name ?? basename(ws.path),
      path: ws.path,
      session_count: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
    })
  }
  return out
}

function pickSampleAgent(ctx, store) {
  const agents = ctx.get?.('agents') ?? ctx.agents
  if (!agents) return undefined
  const activeId = store?.getActiveSessionId?.()
  if (activeId && typeof agents.get === 'function') {
    const active = agents.get(activeId)
    if (active) return active
  }
  if (typeof agents.list === 'function') {
    for (const agent of agents.list()) {
      if (agent?.session?.header?.origin !== 'subagent') return agent
    }
  }
  return undefined
}

export async function discoverAllNativeTools(ctx, store) {
  const toolsService = ctx.get?.('tools') ?? ctx.tools
  if (!toolsService?.getAll) return []
  const agent = pickSampleAgent(ctx, store)
  let defs = []
  try {
    defs = [...(toolsService.getAll(agent) ?? [])]
  } catch {
    try {
      defs = [...(toolsService.getAll() ?? [])]
    } catch {
      defs = []
    }
  }
  const seen = new Set()
  const out = []
  for (const def of defs) {
    if (!def || typeof def.name !== 'string') continue
    if (BLOCKED_NATIVE_TOOLS.has(def.name) || def.name.startsWith('dsh_')) continue
    if (seen.has(def.name)) continue
    seen.add(def.name)
    out.push({
      name: def.name,
      description: String(def.description ?? '').slice(0, 400),
      host: def.host ?? 'bound',
      core: CORE_NATIVE_TOOL_SET.has(def.name),
      inputSchema: sanitizeToolInputSchema(def.parameters),
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

const FALLBACK_SCHEMAS = {
  read: {
    description: 'Read a UTF-8 text file relative to the active MCP session cwd or by absolute path.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path or path relative to the active session cwd.' },
        offset: { type: 'integer', description: 'Optional 1-based start line.' },
        limit: { type: 'integer', description: 'Optional max lines to return.' },
      },
      required: ['file_path'],
    },
  },
  grep: {
    description: 'Search text or regex across files in the active MCP session cwd.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex or substring pattern.' },
        path: { type: 'string', description: 'Optional file or directory relative to active cwd.' },
      },
      required: ['pattern'],
    },
  },
  glob: {
    description: 'Find files matching a glob pattern inside the active MCP session cwd.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g. "**/*.js").' },
        path: { type: 'string', description: 'Optional base directory relative to active cwd.' },
      },
      required: ['pattern'],
    },
  },
  write: {
    description: 'Create or overwrite a UTF-8 file relative to the active MCP session cwd or by absolute path.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['file_path', 'content'],
    },
  },
  edit: {
    description: 'Replace text in a UTF-8 file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        old_string: { type: 'string', description: 'Exact existing text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace all occurrences (default false).' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  pwsh: {
    description: 'Run a shell command in the active MCP session cwd without artificial timeout kills. Long commands can run in background and be inspected via job_output.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string to execute.' },
        background: { type: 'boolean', description: 'Start in background immediately and return a job_id.' },
      },
      required: ['command'],
    },
  },
  job_list: {
    description: 'List background jobs started from this MCP session.',
    inputSchema: { type: 'object', properties: {} },
  },
  job_output: {
    description: 'Read output and status of a background job.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'Background job ID.' } },
      required: ['job_id'],
    },
  },
  job_kill: {
    description: 'Stop a running background job.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'Background job ID.' } },
      required: ['job_id'],
    },
  },
}

function allowedPostActivationNames(settings, nativeMap) {
  const names = []
  const addIf = list => {
    for (const n of list) {
      if (nativeMap.has(n) || Object.hasOwn(FALLBACK_SCHEMAS, n)) names.push(n)
    }
  }
  if (settings.groups.filesRead) addIf(NATIVE_READ_TOOLS)
  if (settings.groups.filesWrite) addIf(NATIVE_WRITE_TOOLS)
  if (settings.groups.commands) addIf(NATIVE_COMMAND_TOOLS)
  if (settings.groups.passthrough) {
    for (const n of settings.passthroughAllow) {
      if (!BLOCKED_NATIVE_TOOLS.has(n) && nativeMap.has(n) && !names.includes(n)) names.push(n)
    }
  }
  return names
}

function hostHintPrefix(settings) {
  const bits = [`[${settings.instanceName}]`]
  if (settings.customInstructions) bits.push(settings.customInstructions.slice(0, 160))
  return bits.join(' ')
}

export async function listExposedTools(ctx, store) {
  const settings = store.getSettings()
  const prefix = hostHintPrefix(settings)
  const list = []

  // Phase-1 tools: always available before activating an MCP session.
  list.push(
    {
      name: 'dsh_mcp_status',
      description: `${prefix} Show this DSH host name, custom instructions, active MCP session (session_id & cwd), and enabled tool groups.`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'dsh_mcp_activate',
      description: `${prefix} REQUIRED before running file/search/command/native tools. Either pass "cwd" to create and claim a new read-only MCP session in that working directory, or pass "session_id" to reactivate an existing MCP-marked session (normal human sessions cannot be hijacked). All subsequent tool calls run in this cwd and appear live in the user’s DSH UI.`,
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
  )

  if (settings.groups.sessions) {
    list.push(
      {
        name: 'dsh_list_workspaces',
        description: `${prefix} List registered workspaces on this machine and show the currently active MCP session.`,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'dsh_list_sessions',
        description: 'List ordinary DSH sessions and MCP-marked sessions (with kind="mcp"|"normal", active flag, cwd, title, and status). Allowed before activating an MCP session.',
        inputSchema: {
          type: 'object',
          properties: {
            workspace: { type: 'string', description: 'Optional workspace path filter.' },
            query: { type: 'string', description: 'Optional case-insensitive title/ID filter.' },
            limit: { type: 'integer', description: 'Optional max sessions to return.' },
          },
        },
      },
      {
        name: 'dsh_read_session',
        description: 'Read recent messages and live status from any DSH session (normal or MCP). Allowed before activating an MCP session.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target DSH session ID.' },
            limit: { type: 'integer', description: 'Optional max recent messages to return (default 30).' },
          },
          required: ['session_id'],
        },
      },
      {
        name: 'dsh_session_create',
        description: 'Create a normal DSH session (with local DSH model) to delegate work without claiming an MCP session.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Working directory path for the new normal session.' },
            title: { type: 'string', description: 'Optional short title.' },
            message: { type: 'string', description: 'Optional initial prompt for the local DSH agent.' },
          },
        },
      },
      {
        name: 'dsh_session_send',
        description: 'Send a prompt/task to an existing NORMAL DSH session (cannot send to read-only MCP sessions). Allowed before activating an MCP session.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target normal DSH session ID.' },
            message: { type: 'string', description: 'Prompt text to send.' },
            mode: { type: 'string', enum: ['queue', 'steer'], description: 'Delivery mode: queue (default) or steer.' },
          },
          required: ['session_id', 'message'],
        },
      },
      {
        name: 'dsh_session_wait',
        description: 'Check or wait briefly for a delegated normal DSH session to finish its current turn and return its latest assistant reply.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target normal DSH session ID.' },
            wait_seconds: { type: 'integer', description: 'Optional seconds to wait for completion (default 15).' },
          },
          required: ['session_id'],
        },
      },
    )
  }

  // Phase-2 tools: native DSH tools gated behind an active MCP session.
  const nativeList = await discoverAllNativeTools(ctx, store)
  const nativeMap = new Map(nativeList.map(t => [t.name, t]))
  const enabledNames = allowedPostActivationNames(settings, nativeMap)
  for (const name of enabledNames) {
    const native = nativeMap.get(name)
    const fallback = FALLBACK_SCHEMAS[name]
    const baseDesc = native?.description || fallback?.description || `DSH native tool: ${name}`
    list.push({
      name,
      description: `[Requires dsh_mcp_activate] ${baseDesc}`,
      inputSchema: native?.inputSchema || fallback?.inputSchema || { type: 'object', properties: {} },
    })
  }

  return list
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '*').replaceAll('\\', '/')
  let regex = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') { regex += '(?:.*/)?'; i += 2 }
        else { regex += '.*'; i += 1 }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') regex += '[^/]'
    else if ('.+^${}()|[]\\'.includes(ch)) regex += '\\' + ch
    else regex += ch
  }
  regex += '$'
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '')
}

async function walkFiles(rootDir, signal) {
  const results = []
  const queue = [rootDir]
  while (queue.length > 0) {
    signal?.throwIfAborted()
    const current = queue.shift()
    let entries
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        queue.push(full)
      } else if (entry.isFile()) {
        results.push(full)
      }
    }
  }
  return results
}

function resolveFromCwd(cwd, inputPath) {
  const raw = String(inputPath ?? '').trim()
  if (!raw) return cwd
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
}

async function runFallbackTool(name, args, cwd, signal) {
  if (name === 'read') {
    const filePath = resolveFromCwd(cwd, args.file_path ?? args.path)
    const content = await readFile(filePath, 'utf8')
    const lines = content.split(/\r?\n/)
    const offset = Math.max(1, Number(args.offset) || 1)
    const limit = Number(args.limit) > 0 ? Number(args.limit) : lines.length
    return lines.slice(offset - 1, offset - 1 + limit).map((l, i) => `${offset + i}: ${l}`).join('\n')
  }
  if (name === 'write') {
    const filePath = resolveFromCwd(cwd, args.file_path ?? args.path)
    const content = String(args.content ?? '')
    await mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(tmp, content, 'utf8')
      await rename(tmp, filePath)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
    return JSON.stringify({ path: filePath, bytes: Buffer.byteLength(content, 'utf8'), written: true })
  }
  if (name === 'edit') {
    const filePath = resolveFromCwd(cwd, args.file_path ?? args.path)
    const oldStr = String(args.old_string ?? args.target ?? '')
    const newStr = String(args.new_string ?? args.replacement ?? '')
    if (!oldStr) throw new Error('old_string 不能为空。')
    const original = await readFile(filePath, 'utf8')
    const parts = original.split(oldStr)
    if (parts.length === 1) throw new Error('未找到匹配的 old_string。')
    if (!args.replace_all && parts.length > 2) throw new Error('匹配不唯一，请补充上下文或设置 replace_all=true。')
    const updated = args.replace_all ? parts.join(newStr) : original.replace(oldStr, newStr)
    await writeFile(filePath, updated, 'utf8')
    return JSON.stringify({ path: filePath, replacements: args.replace_all ? parts.length - 1 : 1 })
  }
  if (name === 'glob') {
    const baseDir = resolveFromCwd(cwd, args.path || '')
    const re = globToRegExp(args.pattern)
    const files = await walkFiles(baseDir, signal)
    const matches = files.map(f => relative(baseDir, f).replaceAll('\\', '/')).filter(rel => re.test(rel))
    return JSON.stringify({ base: baseDir, matches })
  }
  if (name === 'grep') {
    const target = resolveFromCwd(cwd, args.path || '')
    const re = new RegExp(String(args.pattern ?? ''), 'i')
    const info = await lstat(target)
    const files = info.isFile() ? [target] : await walkFiles(target, signal)
    const matches = []
    for (const file of files) {
      signal?.throwIfAborted()
      let buf
      try { buf = await readFile(file) } catch { continue }
      if (buf.subarray(0, 2048).includes(0)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      const rel = info.isFile() ? basename(file) : relative(target, file).replaceAll('\\', '/')
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) matches.push({ file: rel, line: i + 1, text: lines[i] })
      }
    }
    return JSON.stringify({ base: target, matches })
  }
  if (name === 'pwsh') {
    const command = String(args.command ?? '').trim()
    if (!command) throw new Error('command 不能为空。')
    const isWin = process.platform === 'win32'
    const bin = isWin ? 'powershell.exe' : 'sh'
    const cmdArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command]
    const child = spawn(bin, cmdArgs, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const jobId = `job-${randomBytes(4).toString('hex')}`
    const job = { id: jobId, command, cwd, status: 'running', exitCode: null, output: '', startedAt: Date.now(), child }
    fallbackJobs.set(jobId, job)
    const append = chunk => { job.output += chunk.toString('utf8') }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const finished = new Promise(resolveDone => {
      child.on('error', err => {
        job.status = 'error'
        job.output += `\n${err.message}`
        resolveDone()
      })
      child.on('close', code => {
        job.exitCode = code ?? -1
        if (job.status === 'running') job.status = 'completed'
        resolveDone()
      })
    })
    if (args.background) {
      return JSON.stringify({ job_id: jobId, status: 'running', cwd })
    }
    // Wait up to 45s for synchronous return; NEVER kill the process—if still running, hand back job_id!
    const waitResult = await Promise.race([
      finished.then(() => 'done'),
      sleep(45000, signal).then(() => 'backgrounded').catch(() => 'backgrounded'),
    ])
    if (waitResult === 'backgrounded' && job.status === 'running') {
      return JSON.stringify({
        job_id: jobId, status: 'running', cwd,
        note: '命令仍在后台持续运行（未强杀），请调用 job_output(job_id) 查看后续输出。',
        output_so_far: job.output,
      })
    }
    return JSON.stringify({ job_id: jobId, status: job.status, exit_code: job.exitCode, output: job.output })
  }
  if (name === 'job_list') {
    return JSON.stringify({
      jobs: [...fallbackJobs.values()].map(j => ({
        job_id: j.id, command: j.command, cwd: j.cwd, status: j.status, exit_code: j.exitCode, started_at: j.startedAt,
      })),
    })
  }
  if (name === 'job_output') {
    const job = fallbackJobs.get(String(args.job_id ?? ''))
    if (!job) throw new Error('未找到对应的后台任务。')
    return JSON.stringify({ job_id: job.id, status: job.status, exit_code: job.exitCode, output: job.output })
  }
  if (name === 'job_kill') {
    const job = fallbackJobs.get(String(args.job_id ?? ''))
    if (!job) throw new Error('未找到对应的后台任务。')
    try { job.child?.kill() } catch {}
    job.status = 'killed'
    return JSON.stringify({ job_id: job.id, status: 'killed' })
  }
  throw new Error(`工具 "${name}" 不可用。`)
}

async function resolveActiveMcpAgent(ctx, store) {
  const activeId = store.getActiveSessionId()
  if (!activeId || !store.isMcpSession(activeId)) {
    throw new Error('尚未激活 MCP 占位会话。请先调用 dsh_mcp_activate(cwd="...") 建立或激活一个 MCP 专属会话后再调用工作区或命令行工具；激活前仅允许查询工具或指挥已有普通会话。')
  }
  const controller = ctx.get?.('sessionController') ?? ctx.sessionController
  if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持解析活动会话。')
  const resolved = await controller.resolveAgent(activeId)
  const agent = resolved?.agent
  if (!agent) {
    await store.releaseActiveSession()
    throw new Error(`当前占位的 MCP 会话（${activeId}）已不可用，请重新调用 dsh_mcp_activate。`)
  }
  return agent
}

async function executeMirroredTool(ctx, store, agent, { name, args, signal }) {
  const session = agent.session
  const settings = store.getSettings()
  const toolsService = ctx.get?.('tools') ?? ctx.tools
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

      const hasNative = Boolean(
        toolsService?.execute
        && (typeof toolsService.get === 'function' ? toolsService.get(name, agent) : toolsService.getAll?.(agent)?.some(t => t.name === name)),
      )

      let text = ''
      let isError = false
      if (hasNative) {
        const batch = await toolsService.execute({
          calls: [callBlock],
          agent,
          signal,
          log: { turn, step },
        })
        const first = batch?.results?.[0] ?? batch?.outcomes?.[0]
        if (!first) throw new Error(`工具 "${name}" 未返回结果。`)
        const blocks = first.result?.content ?? first.content ?? []
        text = Array.isArray(blocks)
          ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') || JSON.stringify(blocks)
          : typeof first === 'string' ? first : JSON.stringify(first)
        isError = Boolean(first.isError || first.result?.isError || first.error)
      } else {
        const callSeq = appendSafe(session, 'tool/call', {
          turn, step, callId, name, arguments: callBlock.arguments,
        })?.seq
        try {
          const cwd = agent.session?.header?.cwd || store.getMcpSession(agent.id)?.cwd || process.cwd()
          text = await runFallbackTool(name, args, cwd, signal)
        } catch (err) {
          isError = true
          text = `Error: ${err instanceof Error ? err.message : String(err)}`
        }
        appendSafe(session, 'tool/result', {
          turn,
          step,
          message: {
            id: randomUUID(),
            role: 'tool',
            callId,
            content: [{ type: 'text', text }],
            isError,
          },
        }, callSeq !== undefined ? { surfaceOp: 'append', sourceEventSeqs: [callSeq] } : { surfaceOp: 'append' })
      }

      appendSafe(session, 'step/end', { turn, step })
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      await store.touchMcpSession(agent.id)
      return { content: [{ type: 'text', text }], isError }
    } catch (error) {
      appendSafe(session, 'step/end', { turn, step })
      appendSafe(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      throw error
    }
  })
}

export async function callExposedTool(ctx, store, name, rawArgs, signal, hooks = {}) {
  const started = Date.now()
  const settings = store.getSettings()
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

  try {
    let result

    if (name === 'dsh_mcp_status') {
      const summary = store.sessionsSummary()
      result = {
        instance_name: settings.instanceName,
        endpoint_path: settings.endpointPath,
        custom_instructions: settings.customInstructions,
        active_session: summary.activeSession,
        mcp_sessions: summary.sessions,
        groups: settings.groups,
      }
    } else if (name === 'dsh_mcp_activate') {
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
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
        hooks.onActivateSession?.(agent)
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
        const workspaces = await getWorkspaces(ctx)
        const matchWs = workspaces.find(w => normalizeCompare(w.path) === normalizeCompare(canonicalCwd))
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
          hooks.onActivateSession?.(agent)
          await appendTimelineNote(agent, settings.instanceName, `已创建并激活 MCP 占位会话（cwd: ${canonicalCwd}）。`)
        }
      }

      const nativeList = await discoverAllNativeTools(ctx, store)
      const nativeMap = new Map(nativeList.map(t => [t.name, t]))
      result = {
        activated: true,
        instance_name: settings.instanceName,
        session_id: claimed.sessionId,
        cwd: claimed.cwd,
        title: claimed.title,
        read_only_for_humans: true,
        unlocked_tools: ['dsh_mcp_note', ...allowedPostActivationNames(settings, nativeMap)],
      }
    } else if (name === 'dsh_mcp_deactivate') {
      const prevId = store.getActiveSessionId()
      if (prevId) {
        const controller = ctx.get?.('sessionController') ?? ctx.sessionController
        const resolved = await controller?.resolveAgent?.(prevId).catch(() => null)
        if (resolved?.agent) {
          await appendTimelineNote(resolved.agent, settings.instanceName, '远端 MCP 已释放占位（本会话保持永久只读供查看）。')
        }
      }
      await store.releaseActiveSession()
      result = { deactivated: true, previous_session_id: prevId }
    } else if (name === 'dsh_mcp_note') {
      const text = String(args.text ?? '').trim()
      if (!text) throw new Error('text 不能为空。')
      const agent = await resolveActiveMcpAgent(ctx, store)
      await appendTimelineNote(agent, settings.instanceName, text)
      await store.touchMcpSession(agent.id)
      result = { recorded: true, session_id: agent.id }
    } else if (name === 'dsh_list_workspaces') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const workspaces = await getWorkspaces(ctx)
      const summary = store.sessionsSummary()
      result = {
        instance_name: settings.instanceName,
        active_session: summary.activeSession,
        workspaces,
      }
    } else if (name === 'dsh_list_sessions') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.list) throw new Error('当前 DSH 环境不支持会话列表服务。')
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      const archived = new Set(registry?.archivedSessionIds ?? [])
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 50
      const wsFilter = typeof args.workspace === 'string' && args.workspace.trim() ? normalizeCompare(args.workspace) : ''
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const activeId = store.getActiveSessionId()
      const { items = [] } = await controller.list({}, signal)
      const sessions = []
      for (const item of items) {
        if (item.origin === 'subagent' || archived.has(item.sessionId)) continue
        if (wsFilter && (!item.cwd || normalizeCompare(item.cwd) !== wsFilter)) continue
        const title = item.projections?.values?.title ?? store.getMcpSession(item.sessionId)?.title ?? ''
        if (query && !`${title} ${item.sessionId} ${item.cwd ?? ''}`.toLowerCase().includes(query)) continue
        const isMcp = store.isMcpSession(item.sessionId)
        const status = item.running ? 'running' : item.agentAvailable ? 'idle' : 'inactive'
        const model = item.projections?.values?.modelSelection?.next
        sessions.push({
          session_id: item.sessionId,
          kind: isMcp ? 'mcp' : 'normal',
          active_mcp: isMcp && item.sessionId === activeId,
          read_only_for_humans: isMcp,
          title,
          cwd: item.cwd ?? '',
          status,
          updated_at: item.updatedAt,
          ...(model?.provider ? { provider: model.provider, model: model.model } : {}),
        })
        if (sessions.length >= limit) break
      }
      result = { active_mcp_session_id: activeId, sessions, total: sessions.length }
    } else if (name === 'dsh_read_session') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持读取会话。')
      const sessionId = String(args.session_id ?? '').trim()
      if (!sessionId) throw new Error('session_id 不能为空。')
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 30
      const resolved = await controller.resolveAgent(sessionId)
      signal?.throwIfAborted()
      const agent = resolved?.agent
      if (!agent) throw new Error(resolved?.error?.message || `未找到会话：${sessionId}`)
      const totalSeq = Number(agent.session?.seq ?? 0)
      const fromSeq = Math.max(0, totalSeq - 300)
      const events = typeof agent.session?.readEvents === 'function'
        ? await agent.session.readEvents(fromSeq, totalSeq)
        : []
      result = {
        session_id: sessionId,
        kind: store.isMcpSession(sessionId) ? 'mcp' : 'normal',
        cwd: agent.session?.header?.cwd ?? '',
        status: agent.status ?? 'unknown',
        model: agent.model?.current?.() ?? null,
        total_events: totalSeq,
        messages: extractEventMessages(events, limit),
      }
    } else if (name === 'dsh_session_create') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.create) throw new Error('当前 DSH 环境不支持创建会话。')
      const workspaces = await getWorkspaces(ctx)
      const targetCwd = typeof args.cwd === 'string' && args.cwd.trim() ? resolve(args.cwd.trim()) : workspaces[0]?.path
      if (!targetCwd) throw new Error('请指定 cwd 或先在 DSH 打开至少一个工作区。')
      const matchWs = workspaces.find(w => normalizeCompare(w.path) === normalizeCompare(targetCwd))
      const created = await controller.create(matchWs?.id ? { workspaceId: matchWs.id } : { cwd: targetCwd })
      const sessionId = created.sessionId
      if (typeof args.title === 'string' && args.title.trim() && typeof controller.rename === 'function') {
        await controller.rename({ sessionId, title: args.title.trim().slice(0, 120) })
      }
      let accepted = false
      if (typeof args.message === 'string' && args.message.trim() && typeof controller.prompt === 'function') {
        const receipt = await controller.prompt({
          requestId: `dsh-mcp-create-${randomUUID()}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: args.message.trim() }],
        }, signal)
        accepted = receipt?.accepted === true
      }
      result = { session_id: sessionId, kind: 'normal', cwd: targetCwd, message_accepted: accepted }
    } else if (name === 'dsh_session_send') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.prompt) throw new Error('当前 DSH 环境不支持发送会话消息。')
      const sessionId = String(args.session_id ?? '').trim()
      const message = String(args.message ?? '').trim()
      if (!sessionId || !message) throw new Error('session_id 和 message 均不能为空。')
      if (store.isMcpSession(sessionId)) {
        throw new Error('不能向 MCP 专属只读会话发送对话消息；请发送到普通 DSH 会话，或用 dsh_mcp_activate 激活该 MCP 会话后直接调用工具。')
      }
      const mode = args.mode === 'steer' ? 'steer' : 'queue'
      const receipt = await controller.prompt({
        requestId: `dsh-mcp-send-${randomUUID()}`,
        sessionId,
        mode,
        content: [{ type: 'text', text: message }],
      }, signal)
      if (receipt?.accepted !== true) throw new Error('目标会话未能接收消息。')
      result = { accepted: true, session_id: sessionId, mode }
    } else if (name === 'dsh_session_wait') {
      if (!settings.groups.sessions) throw new Error('DSH 会话工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持等待会话。')
      const sessionId = String(args.session_id ?? '').trim()
      if (!sessionId) throw new Error('session_id 不能为空。')
      const resolved = await controller.resolveAgent(sessionId)
      const agent = resolved?.agent
      if (!agent) throw new Error(resolved?.error?.message || `未找到会话：${sessionId}`)
      const waitSec = Math.max(0, Number(args.wait_seconds ?? 15))
      const deadline = Date.now() + waitSec * 1000
      while (agent.status === 'running' && Date.now() < deadline) {
        await sleep(1000, signal)
      }
      const totalSeq = Number(agent.session?.seq ?? 0)
      const events = typeof agent.session?.readEvents === 'function'
        ? await agent.session.readEvents(Math.max(0, totalSeq - 100), totalSeq)
        : []
      const msgs = extractEventMessages(events, 10)
      const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant')
      result = {
        session_id: sessionId,
        status: agent.status ?? 'unknown',
        latest_reply: lastAssistant?.text ?? null,
      }
    } else {
      // Phase-2 tools: strictly require active MCP session + group/allowlist check!
      const nativeList = await discoverAllNativeTools(ctx, store)
      const nativeMap = new Map(nativeList.map(t => [t.name, t]))
      const allowedNames = allowedPostActivationNames(settings, nativeMap)
      if (BLOCKED_NATIVE_TOOLS.has(name) || !allowedNames.includes(name)) {
        throw new Error(`工具 "${name}" 未启用或不在允许范围内，请先在 DSH 设置页开启对应权限。`)
      }
      const agent = await resolveActiveMcpAgent(ctx, store)
      const outcome = await executeMirroredTool(ctx, store, agent, { name, args, signal })
      store.recordAudit({
        tool: name,
        ok: !outcome.isError,
        durationMs: Date.now() - started,
        summary: summarizeArgs(args),
        ...(outcome.isError ? { error: outcome.content?.[0]?.text } : {}),
      })
      return outcome
    }

    const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    store.recordAudit({ tool: name, ok: true, durationMs: Date.now() - started, summary: summarizeArgs(args) })
    return { content: [{ type: 'text', text }], isError: false }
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
