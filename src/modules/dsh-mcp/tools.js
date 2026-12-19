import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { BLOCKED_NATIVE_TOOLS } from './contract.js'
import { sanitizeToolInputSchema } from './schema.js'

const MAX_READ_BYTES = 48 * 1024
const MAX_WRITE_BYTES = 512 * 1024
const MAX_GREP_FILE_BYTES = 1024 * 1024
const MAX_CMD_OUTPUT_BYTES = 32 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__'])
const PREFIX_START = '<alps-message-prefix>\n'
const PREFIX_END = '\n</alps-message-prefix>'

function normalizeCompare(p) {
  const resolved = resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinRoot(targetPath, rootPath) {
  const target = normalizeCompare(targetPath)
  const root = normalizeCompare(rootPath)
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return target.startsWith(prefix)
}

async function resolveRealOrAncestor(targetPath) {
  const abs = resolve(targetPath)
  try {
    return await realpath(abs)
  } catch {
    const parent = dirname(abs)
    if (parent === abs) return abs
    const parentReal = await resolveRealOrAncestor(parent)
    return join(parentReal, basename(abs))
  }
}

export async function getAllowedRoots(ctx, settings) {
  const candidates = []
  if (Array.isArray(settings.allowedRoots) && settings.allowedRoots.length > 0) {
    candidates.push(...settings.allowedRoots)
  } else {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (registry?.list) {
      for (const ws of registry.list()) {
        if (typeof ws?.path === 'string' && ws.path) candidates.push(ws.path)
      }
    }
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (agents?.list) {
      for (const agent of agents.list()) {
        const cwd = agent?.session?.header?.cwd
        if (typeof cwd === 'string' && cwd) candidates.push(cwd)
      }
    }
  }
  const seen = new Set()
  const roots = []
  for (const dir of candidates) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) continue
    let resolved
    try {
      resolved = await realpath(dir)
    } catch {
      resolved = resolve(dir)
    }
    const key = normalizeCompare(resolved)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(resolved)
  }
  return roots
}

async function assertPathAllowed(ctx, settings, inputPath, { allowMissing = false } = {}) {
  const roots = await getAllowedRoots(ctx, settings)
  if (roots.length === 0) {
    throw new Error('当前没有允许访问的工作区目录。请先在 DSH 打开工作区或在设置中配置允许目录。')
  }
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
    throw new Error('路径参数无效。')
  }
  const raw = inputPath.trim()
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(roots[0], raw)
  const effective = allowMissing ? await resolveRealOrAncestor(candidate) : await realpath(candidate)
  if (!roots.some(root => isWithinRoot(effective, root))) {
    throw new Error(`路径超出允许的工作区范围：${raw}`)
  }
  return effective
}

function stripMessagePrefix(text) {
  if (typeof text !== 'string') return ''
  if (!text.startsWith(PREFIX_START)) return text
  const cut = text.indexOf(PREFIX_END, PREFIX_START.length)
  return cut < 0 ? text : text.slice(cut + PREFIX_END.length).trimStart()
}

function extractEventMessages(events, limit = 20) {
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
      if (text) messages.push({ seq: ev.seq, role: 'user', text: text.slice(0, 4000) })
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
      if (text) messages.push({ seq: ev.seq, role: 'assistant', text: text.slice(0, 4000) })
    }
  }
  return messages.slice(-limit)
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '*').replaceAll('\\', '/')
  let regex = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      regex += '\\' + ch
    } else {
      regex += ch
    }
  }
  regex += '$'
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '')
}

async function walkFiles(rootDir, { maxFiles = 2000, signal } = {}) {
  const results = []
  const queue = [rootDir]
  while (queue.length > 0 && results.length < maxFiles) {
    signal?.throwIfAborted()
    const current = queue.shift()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break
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

function pickAgentForPassthrough(ctx, allowedRoots, preferredSessionId) {
  const agents = ctx.get?.('agents') ?? ctx.agents
  if (!agents) return undefined
  if (preferredSessionId && typeof agents.get === 'function') {
    const target = agents.get(preferredSessionId)
    if (target && target.session?.header?.origin !== 'subagent') {
      const cwd = target.session?.header?.cwd
      if (!cwd || allowedRoots.some(r => isWithinRoot(cwd, r))) return target
    }
  }
  if (typeof agents.list === 'function') {
    for (const agent of agents.list()) {
      if (agent?.session?.header?.origin === 'subagent') continue
      const cwd = agent?.session?.header?.cwd
      if (!cwd || allowedRoots.some(r => isWithinRoot(cwd, r))) return agent
    }
  }
  return undefined
}

export async function discoverNativeTools(ctx, settings) {
  const toolsService = ctx.get?.('tools') ?? ctx.tools
  if (!toolsService?.getAll) return []
  const roots = await getAllowedRoots(ctx, settings)
  const agent = pickAgentForPassthrough(ctx, roots)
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
      inputSchema: sanitizeToolInputSchema(def.parameters),
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

function buildBuiltinDefinitions(settings) {
  const list = []

  if (settings.groups.sessions) {
    list.push(
      {
        name: 'dsh_list_workspaces',
        description: 'List allowed DSH workspaces currently available on this local machine.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'dsh_list_sessions',
        description: 'List active non-archived DSH sessions with their title, status, workspace cwd, and model.',
        inputSchema: {
          type: 'object',
          properties: {
            workspace: { type: 'string', description: 'Optional workspace path filter.' },
            query: { type: 'string', description: 'Optional case-insensitive title/ID filter.' },
            limit: { type: 'integer', description: 'Max sessions to return (1-50, default 20).' },
          },
        },
      },
      {
        name: 'dsh_read_session',
        description: 'Read recent user and assistant messages and live status from a specific DSH session.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target DSH session ID.' },
            limit: { type: 'integer', description: 'Max recent messages to return (1-50, default 20).' },
          },
          required: ['session_id'],
        },
      },
      {
        name: 'dsh_create_session',
        description: 'Create a new DSH session in an allowed workspace, optionally with a title and initial prompt.',
        inputSchema: {
          type: 'object',
          properties: {
            workspace: { type: 'string', description: 'Allowed workspace directory path (defaults to the first allowed workspace).' },
            title: { type: 'string', description: 'Optional short title for the new session.' },
            message: { type: 'string', description: 'Optional initial prompt to start the session working immediately.' },
          },
        },
      },
      {
        name: 'dsh_send_message',
        description: 'Send a prompt/task to an existing DSH session. Returns immediately after dispatch by default so long tasks do not hit cloud MCP timeouts; use dsh_read_session to inspect progress.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target DSH session ID.' },
            message: { type: 'string', description: 'Prompt text to send to the DSH session.' },
            mode: { type: 'string', enum: ['queue', 'steer'], description: 'Delivery mode: queue (default) or steer.' },
            wait_seconds: { type: 'integer', description: 'Optional seconds (0-25, default 0) to wait for a quick reply before returning.' },
          },
          required: ['session_id', 'message'],
        },
      },
    )
  }

  if (settings.groups.filesRead) {
    list.push(
      {
        name: 'dsh_list_dir',
        description: 'List files and subdirectories inside an allowed local workspace directory.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path or path relative to the primary allowed workspace.' },
            max_entries: { type: 'integer', description: 'Maximum entries to return (1-300, default 100).' },
          },
        },
      },
      {
        name: 'dsh_read_file',
        description: 'Read a UTF-8 text file inside an allowed workspace with 1-based line numbers.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path or path relative to the primary allowed workspace.' },
            start_line: { type: 'integer', description: '1-based start line (default 1).' },
            max_lines: { type: 'integer', description: 'Number of lines to read (1-500, default 200).' },
          },
          required: ['path'],
        },
      },
      {
        name: 'dsh_glob',
        description: 'Find files matching a glob pattern (e.g. "**/*.js" or "src/**/*.tsx") inside an allowed workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Glob pattern relative to base path.' },
            path: { type: 'string', description: 'Optional base directory inside an allowed workspace.' },
            limit: { type: 'integer', description: 'Max matching files (1-200, default 100).' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'dsh_grep',
        description: 'Search text or regular expression across UTF-8 files in an allowed workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Search text or regex pattern.' },
            path: { type: 'string', description: 'Optional file or directory inside an allowed workspace.' },
            regex: { type: 'boolean', description: 'Treat pattern as JavaScript RegExp (default false).' },
            case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default false).' },
            limit: { type: 'integer', description: 'Max matching lines (1-100, default 50).' },
          },
          required: ['pattern'],
        },
      },
    )
  }

  if (settings.groups.filesWrite) {
    list.push(
      {
        name: 'dsh_write_file',
        description: 'Create or overwrite a UTF-8 text file inside an allowed workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Target file path inside an allowed workspace.' },
            content: { type: 'string', description: 'Full UTF-8 file content to write.' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'dsh_edit_file',
        description: 'Perform an exact string replacement in a UTF-8 file inside an allowed workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Target file path inside an allowed workspace.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            replacement: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match (default false).' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    )
  }

  if (settings.groups.commands) {
    list.push({
      name: 'dsh_run_command',
      description: 'Execute a short shell command inside an allowed workspace directory (max 45s timeout). For long tasks, prefer dsh_send_message.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command string to execute.' },
          cwd: { type: 'string', description: 'Working directory inside an allowed workspace (defaults to primary workspace).' },
          timeout_seconds: { type: 'integer', description: 'Timeout in seconds (1-45, default 20).' },
        },
        required: ['command'],
      },
    })
  }

  return list
}

export async function listExposedTools(ctx, settings) {
  const tools = buildBuiltinDefinitions(settings)
  if (settings.groups.passthrough && settings.passthroughAllow.length > 0) {
    const allowedSet = new Set(settings.passthroughAllow)
    const native = await discoverNativeTools(ctx, settings)
    for (const def of native) {
      if (!allowedSet.has(def.name)) continue
      tools.push({
        name: def.name,
        description: def.description || `DSH native tool: ${def.name}`,
        inputSchema: def.inputSchema,
      })
    }
  }
  return tools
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

async function runShellCommand(command, cwd, timeoutMs, signal) {
  const isWin = process.platform === 'win32'
  const bin = isWin ? 'powershell.exe' : 'sh'
  const args = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command]
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let truncated = false
    const append = (chunk, isErr) => {
      const piece = chunk.toString('utf8')
      const total = Buffer.byteLength(out) + Buffer.byteLength(err)
      if (total + Buffer.byteLength(piece) > MAX_CMD_OUTPUT_BYTES) {
        truncated = true
        const remaining = Math.max(0, MAX_CMD_OUTPUT_BYTES - total)
        if (remaining > 0) {
          if (isErr) err += piece.slice(0, remaining)
          else out += piece.slice(0, remaining)
        }
        return
      }
      if (isErr) err += piece
      else out += piece
    }
    child.stdout?.on('data', c => append(c, false))
    child.stderr?.on('data', c => append(c, true))

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch {}
    }, timeoutMs)
    const onAbort = () => {
      try { child.kill() } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', error => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', exitCode => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: exitCode ?? -1, timedOut, truncated, stdout: out, stderr: err })
    })
  })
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

export async function callExposedTool(ctx, store, name, rawArgs, signal) {
  const started = Date.now()
  const settings = store.getSettings()
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

  try {
    let result
    if (name === 'dsh_list_workspaces') {
      if (!settings.groups.sessions) throw new Error('DSH 会话编排工具组未启用。')
      const roots = await getAllowedRoots(ctx, settings)
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      const regList = registry?.list?.() ?? []
      const workspaces = roots.map(root => {
        const match = regList.find(w => w?.path && normalizeCompare(w.path) === normalizeCompare(root))
        return {
          id: match?.id ?? null,
          name: match?.name ?? basename(root),
          path: root,
          session_count: Array.isArray(match?.sessionIds) ? match.sessionIds.length : 0,
        }
      })
      result = { workspaces }
    } else if (name === 'dsh_list_sessions') {
      if (!settings.groups.sessions) throw new Error('DSH 会话编排工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.list) throw new Error('当前 DSH 环境不支持会话列表服务。')
      const roots = await getAllowedRoots(ctx, settings)
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      const archived = new Set(registry?.archivedSessionIds ?? [])
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20))
      const wsFilter = args.workspace ? await assertPathAllowed(ctx, settings, args.workspace) : null
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const { items = [] } = await controller.list({}, signal)
      const sessions = []
      for (const item of items) {
        if (item.origin === 'subagent' || archived.has(item.sessionId)) continue
        if (item.cwd && !roots.some(r => isWithinRoot(item.cwd, r))) continue
        if (wsFilter && (!item.cwd || !isWithinRoot(item.cwd, wsFilter))) continue
        const title = item.projections?.values?.title ?? ''
        if (query && !`${title} ${item.sessionId} ${item.cwd ?? ''}`.toLowerCase().includes(query)) continue
        const status = item.running ? 'running' : item.agentAvailable ? 'idle' : 'inactive'
        const model = item.projections?.values?.modelSelection?.next
        sessions.push({
          session_id: item.sessionId,
          title,
          cwd: item.cwd ?? '',
          status,
          updated_at: item.updatedAt,
          ...(model?.provider ? { provider: model.provider, model: model.model } : {}),
        })
        if (sessions.length >= limit) break
      }
      result = { sessions, total: sessions.length }
    } else if (name === 'dsh_read_session') {
      if (!settings.groups.sessions) throw new Error('DSH 会话编排工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.resolveAgent) throw new Error('当前 DSH 环境不支持读取会话。')
      const sessionId = String(args.session_id ?? '').trim()
      if (!sessionId) throw new Error('session_id 不能为空。')
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20))
      const resolved = await controller.resolveAgent(sessionId)
      signal?.throwIfAborted()
      const agent = resolved?.agent
      if (!agent) throw new Error(resolved?.error?.message || `未找到会话：${sessionId}`)
      const roots = await getAllowedRoots(ctx, settings)
      const cwd = agent.session?.header?.cwd ?? ''
      if (cwd && !roots.some(r => isWithinRoot(cwd, r))) {
        throw new Error('目标会话不在允许访问的工作区范围内。')
      }
      const totalSeq = Number(agent.session?.seq ?? 0)
      const fromSeq = Math.max(0, totalSeq - 200)
      const events = typeof agent.session?.readEvents === 'function'
        ? await agent.session.readEvents(fromSeq, totalSeq)
        : []
      result = {
        session_id: sessionId,
        cwd,
        status: agent.status ?? 'unknown',
        model: agent.model?.current?.() ?? null,
        total_events: totalSeq,
        messages: extractEventMessages(events, limit),
      }
    } else if (name === 'dsh_create_session') {
      if (!settings.groups.sessions) throw new Error('DSH 会话编排工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.create) throw new Error('当前 DSH 环境不支持创建会话。')
      const roots = await getAllowedRoots(ctx, settings)
      const targetCwd = args.workspace
        ? await assertPathAllowed(ctx, settings, args.workspace)
        : roots[0]
      if (!targetCwd) throw new Error('没有可用的允许工作区目录。')
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      const matchWs = registry?.list?.().find(w => w?.path && normalizeCompare(w.path) === normalizeCompare(targetCwd))
      const created = await controller.create(matchWs ? { workspaceId: matchWs.id } : { cwd: targetCwd })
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
      result = { session_id: sessionId, cwd: targetCwd, message_accepted: accepted }
    } else if (name === 'dsh_send_message') {
      if (!settings.groups.sessions) throw new Error('DSH 会话编排工具组未启用。')
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller?.resolveAgent || !controller?.prompt) throw new Error('当前 DSH 环境不支持发送会话消息。')
      const sessionId = String(args.session_id ?? '').trim()
      const message = String(args.message ?? '').trim()
      if (!sessionId || !message) throw new Error('session_id 和 message 均不能为空。')
      const mode = args.mode === 'steer' ? 'steer' : 'queue'
      const resolved = await controller.resolveAgent(sessionId)
      signal?.throwIfAborted()
      const agent = resolved?.agent
      if (!agent) throw new Error(resolved?.error?.message || `未找到会话：${sessionId}`)
      const roots = await getAllowedRoots(ctx, settings)
      const cwd = agent.session?.header?.cwd ?? ''
      if (cwd && !roots.some(r => isWithinRoot(cwd, r))) {
        throw new Error('目标会话不在允许访问的工作区范围内。')
      }
      const beforeSeq = Number(agent.session?.seq ?? 0)
      const receipt = await controller.prompt({
        requestId: `dsh-mcp-msg-${randomUUID()}`,
        sessionId,
        mode,
        content: [{ type: 'text', text: message }],
      }, signal)
      if (receipt?.accepted !== true) throw new Error('目标会话未能接收消息。')
      const waitSec = Math.min(25, Math.max(0, Number(args.wait_seconds) || 0))
      let reply = null
      if (waitSec > 0) {
        const deadline = Date.now() + waitSec * 1000
        while (Date.now() < deadline) {
          await sleep(1000, signal)
          const nowSeq = Number(agent.session?.seq ?? 0)
          if (nowSeq > beforeSeq && agent.status === 'idle' && typeof agent.session?.readEvents === 'function') {
            const events = await agent.session.readEvents(beforeSeq, nowSeq)
            const msgs = extractEventMessages(events, 5).filter(m => m.role === 'assistant')
            if (msgs.length > 0) {
              reply = msgs.at(-1).text
              break
            }
          }
        }
      }
      result = {
        accepted: true,
        session_id: sessionId,
        mode,
        status: agent.status ?? 'unknown',
        ...(reply ? { reply } : { note: '已派发任务，可稍后调用 dsh_read_session 查看结果。' }),
      }
    } else if (name === 'dsh_list_dir') {
      if (!settings.groups.filesRead) throw new Error('工作区只读工具组未启用。')
      const roots = await getAllowedRoots(ctx, settings)
      const dirPath = await assertPathAllowed(ctx, settings, args.path || roots[0])
      const maxEntries = Math.min(300, Math.max(1, Number(args.max_entries) || 100))
      const rawEntries = await readdir(dirPath, { withFileTypes: true })
      const entries = rawEntries.slice(0, maxEntries).map(e => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : 'file',
      }))
      result = { path: dirPath, entries, truncated: rawEntries.length > maxEntries }
    } else if (name === 'dsh_read_file') {
      if (!settings.groups.filesRead) throw new Error('工作区只读工具组未启用。')
      const filePath = await assertPathAllowed(ctx, settings, args.path)
      const info = await stat(filePath)
      if (!info.isFile()) throw new Error('目标路径不是普通文件。')
      const buf = await readFile(filePath)
      if (buf.subarray(0, 4096).includes(0)) throw new Error('目标文件似乎是二进制文件，无法按 UTF-8 文本读取。')
      const allLines = buf.toString('utf8').split(/\r?\n/)
      const startLine = Math.max(1, Number(args.start_line) || 1)
      const maxLines = Math.min(500, Math.max(1, Number(args.max_lines) || 200))
      const selected = allLines.slice(startLine - 1, startLine - 1 + maxLines)
      let text = selected.map((line, idx) => `${startLine + idx}: ${line}`).join('\n')
      let truncated = startLine - 1 + maxLines < allLines.length
      if (Buffer.byteLength(text, 'utf8') > MAX_READ_BYTES) {
        text = text.slice(0, MAX_READ_BYTES)
        truncated = true
      }
      result = { path: filePath, start_line: startLine, total_lines: allLines.length, truncated, content: text }
    } else if (name === 'dsh_glob') {
      if (!settings.groups.filesRead) throw new Error('工作区只读工具组未启用。')
      const roots = await getAllowedRoots(ctx, settings)
      const baseDir = await assertPathAllowed(ctx, settings, args.path || roots[0])
      const pattern = String(args.pattern ?? '').trim()
      if (!pattern) throw new Error('pattern 不能为空。')
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 100))
      const re = globToRegExp(pattern)
      const files = await walkFiles(baseDir, { maxFiles: 4000, signal })
      const matches = []
      for (const file of files) {
        const rel = relative(baseDir, file).replaceAll('\\', '/')
        if (re.test(rel)) {
          matches.push(rel)
          if (matches.length >= limit) break
        }
      }
      result = { base: baseDir, pattern, matches, truncated: matches.length >= limit }
    } else if (name === 'dsh_grep') {
      if (!settings.groups.filesRead) throw new Error('工作区只读工具组未启用。')
      const roots = await getAllowedRoots(ctx, settings)
      const target = await assertPathAllowed(ctx, settings, args.path || roots[0])
      const pattern = String(args.pattern ?? '')
      if (!pattern) throw new Error('pattern 不能为空。')
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 50))
      const caseSensitive = Boolean(args.case_sensitive)
      let matcher
      if (args.regex) {
        matcher = new RegExp(pattern, caseSensitive ? '' : 'i')
      } else {
        const needle = caseSensitive ? pattern : pattern.toLowerCase()
        matcher = { test: line => (caseSensitive ? line : line.toLowerCase()).includes(needle) }
      }
      const targetStat = await lstat(target)
      const files = targetStat.isFile() ? [target] : await walkFiles(target, { maxFiles: 2500, signal })
      const matches = []
      for (const file of files) {
        signal?.throwIfAborted()
        if (matches.length >= limit) break
        let fileInfo
        try { fileInfo = await stat(file) } catch { continue }
        if (!fileInfo.isFile() || fileInfo.size > MAX_GREP_FILE_BYTES) continue
        let buf
        try { buf = await readFile(file) } catch { continue }
        if (buf.subarray(0, 2048).includes(0)) continue
        const lines = buf.toString('utf8').split(/\r?\n/)
        const rel = targetStat.isFile() ? basename(file) : relative(target, file).replaceAll('\\', '/')
        for (let i = 0; i < lines.length; i++) {
          if (matcher.test(lines[i])) {
            matches.push({ file: rel, line: i + 1, text: lines[i].slice(0, 300) })
            if (matches.length >= limit) break
          }
        }
      }
      result = { base: target, pattern, matches, truncated: matches.length >= limit }
    } else if (name === 'dsh_write_file') {
      if (!settings.groups.filesWrite) throw new Error('工作区写入工具组默认关闭，请先在 DSH 设置页开启。')
      const content = String(args.content ?? '')
      if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
        throw new Error(`写入内容超过上限（${MAX_WRITE_BYTES} 字节）。`)
      }
      const filePath = await assertPathAllowed(ctx, settings, args.path, { allowMissing: true })
      await mkdir(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(tmp, content, 'utf8')
        await rename(tmp, filePath)
      } catch (error) {
        await unlink(tmp).catch(() => {})
        throw error
      }
      result = { path: filePath, bytes: Buffer.byteLength(content, 'utf8'), written: true }
    } else if (name === 'dsh_edit_file') {
      if (!settings.groups.filesWrite) throw new Error('工作区写入工具组默认关闭，请先在 DSH 设置页开启。')
      const target = String(args.target ?? '')
      const replacement = String(args.replacement ?? '')
      if (!target) throw new Error('target 不能为空。')
      const filePath = await assertPathAllowed(ctx, settings, args.path)
      const original = await readFile(filePath, 'utf8')
      const parts = original.split(target)
      if (parts.length === 1) throw new Error('未在目标文件中找到精确匹配的 target 内容。')
      if (!args.replace_all && parts.length > 2) {
        throw new Error(`target 在文件中出现了 ${parts.length - 1} 次，请补充上下文或设置 replace_all=true。`)
      }
      const updated = args.replace_all ? parts.join(replacement) : original.replace(target, replacement)
      if (Buffer.byteLength(updated, 'utf8') > MAX_WRITE_BYTES) throw new Error('替换后文件超出写入大小上限。')
      const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(tmp, updated, 'utf8')
        await rename(tmp, filePath)
      } catch (error) {
        await unlink(tmp).catch(() => {})
        throw error
      }
      result = { path: filePath, replacements: args.replace_all ? parts.length - 1 : 1 }
    } else if (name === 'dsh_run_command') {
      if (!settings.groups.commands) throw new Error('终端命令工具组默认关闭，请先在 DSH 设置页开启。')
      const command = String(args.command ?? '').trim()
      if (!command) throw new Error('command 不能为空。')
      const roots = await getAllowedRoots(ctx, settings)
      const cwd = await assertPathAllowed(ctx, settings, args.cwd || roots[0])
      const timeoutSec = Math.min(45, Math.max(1, Number(args.timeout_seconds) || 20))
      result = await runShellCommand(command, cwd, timeoutSec * 1000, signal)
    } else {
      // Dynamic passthrough to an allowlisted native DSH tool.
      if (!settings.groups.passthrough || BLOCKED_NATIVE_TOOLS.has(name) || !settings.passthroughAllow.includes(name)) {
        throw new Error(`工具 "${name}" 未启用或不在白名单中。`)
      }
      const toolsService = ctx.get?.('tools') ?? ctx.tools
      if (!toolsService?.execute) throw new Error('当前 DSH 环境不支持原生工具执行服务。')
      const roots = await getAllowedRoots(ctx, settings)
      const agent = pickAgentForPassthrough(ctx, roots)
      const batch = await toolsService.execute({
        calls: [{ type: 'tool-call', id: `dsh-mcp-${randomUUID()}`, name, input: args }],
        agent,
        signal,
      })
      const first = batch?.results?.[0] ?? batch?.outcomes?.[0]
      if (!first) throw new Error(`工具 "${name}" 未返回结果。`)
      const blocks = first.result?.content ?? first.content ?? []
      const text = Array.isArray(blocks)
        ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') || JSON.stringify(blocks)
        : typeof first === 'string' ? first : JSON.stringify(first)
      const isError = Boolean(first.isError || first.result?.isError || first.error)
      if (isError) throw new Error(text || String(first.error?.message ?? '工具执行失败'))
      store.recordAudit({ tool: name, ok: true, durationMs: Date.now() - started, summary: summarizeArgs(args) })
      return { content: [{ type: 'text', text }], isError: false }
    }

    const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    store.recordAudit({ tool: name, ok: true, durationMs: Date.now() - started, summary: summarizeArgs(args) })
    return { content: [{ type: 'text', text }], isError: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    store.recordAudit({
      tool: name, ok: false, durationMs: Date.now() - started,
      summary: summarizeArgs(args), error: message,
    })
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
  }
}
