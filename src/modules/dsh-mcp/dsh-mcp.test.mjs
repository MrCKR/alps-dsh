import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as dshMcpPlugin from './host.js'
import { createDshMcpRuntime } from './host.js'
import { sanitizeToolInputSchema } from './schema.js'
import { listenDshMcp } from './server.js'
import { buildTunnelArgs } from './tunnel.js'

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

function makeMockAgent(id, cwd, initialEvents = []) {
  const events = [...initialEvents]
  const preStepGuards = []
  return {
    id,
    status: 'idle',
    preStepGuards,
    model: { current: () => ({ provider: 'alps', model: 'demo-model' }) },
    ctx: {
      on(eventName, handler) {
        if (eventName === 'agent/pre-step') preStepGuards.push(handler)
        return () => {
          const idx = preStepGuards.indexOf(handler)
          if (idx >= 0) preStepGuards.splice(idx, 1)
        }
      },
    },
    session: {
      id,
      permission: 'workspace-write',
      get seq() { return events.length },
      header: { cwd, origin: 'user' },
      events,
      append(type, data, intent) {
        const entry = { seq: events.length, type, data, ...(intent || {}) }
        events.push(entry)
        return entry
      },
      async readEvents(from = 0, to = events.length) {
        return events.slice(from, to)
      },
    },
  }
}

async function createFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'alps-dsh-mcp-v2-'))
  const profileDir = join(root, 'profile')
  const workspaceDir = join(root, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(join(workspaceDir, 'src'), { recursive: true })
  await writeFile(join(workspaceDir, 'src', 'hello.js'), 'export const greeting = "hello v2"\n', 'utf8')
  t.after(() => rm(root, { recursive: true, force: true }))

  const prompts = []
  const createdSessions = []
  const nativeBatches = []
  const normalAgent = makeMockAgent('normal-1', workspaceDir, [
    { seq: 0, surfaceOp: 'append', type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '普通会话消息' }] } },
    { seq: 1, surfaceOp: 'append', type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '收到。' }] } } },
  ])
  const sessions = new Map([['normal-1', normalAgent]])

  const nativeDefs = [
    {
      name: 'read',
      description: 'Read a file',
      host: 'bound',
      parameters: { file_path: { type: 'string', required: true } },
    },
    {
      name: 'write',
      description: 'Write a file',
      host: 'bound',
      parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
    },
    {
      name: 'session_list',
      description: 'List ordinary sessions across workspaces',
      host: 'independent',
      parameters: { all_workspaces: { type: 'boolean' }, include_archived: { type: 'boolean' } },
      async execute() {
        return {
          items: [...sessions.values()].map(a => ({
            session_id: a.id,
            title: createdSessions.find(c => c.id === a.id)?.title ?? '普通演示会话',
            cwd: a.session.header.cwd,
            status: 'idle',
          })),
        }
      },
    },
    {
      name: 'session_send_message',
      description: 'Send a message to an ordinary session',
      host: 'independent',
      parameters: { session_id: { type: 'string', required: true }, message: { type: 'string', required: true } },
      async execute(args) {
        prompts.push(args)
        return { accepted: true, session_id: args.session_id, source_session_id: 'mcp' }
      },
    },
    {
      name: 'session_archive',
      description: 'Archive an ordinary session',
      host: 'independent',
      parameters: { session_id: { type: 'string', required: true } },
      async execute(args) {
        if (!services.workspaceRegistry.archivedSessionIds.includes(args.session_id)) {
          services.workspaceRegistry.archivedSessionIds.push(args.session_id)
        }
        return { session_id: args.session_id, archived: true, already_archived: false }
      },
    },
    {
      name: 'session_unarchive',
      description: 'Unarchive an ordinary session',
      host: 'independent',
      parameters: { session_id: { type: 'string', required: true } },
      async execute(args) {
        services.workspaceRegistry.archivedSessionIds = services.workspaceRegistry.archivedSessionIds.filter(x => x !== args.session_id)
        return { session_id: args.session_id, archived: false, was_archived: true }
      },
    },
    {
      name: 'global_todo_list',
      description: 'List global todos',
      host: 'independent',
      parameters: { tag: { type: 'string' }, tags: { type: 'array' } },
    },
    {
      name: 'run_code',
      description: 'Blocked internal tool',
      host: 'bound',
      parameters: {},
    },
  ]

  const services = {
    profileContext: { dir: profileDir },
    permissionPresets: {
      current: session => session.permission,
      set(session, preset) { session.permission = preset },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ id: 'ws-1', name: 'workspace', path: workspaceDir, sessionIds: [...sessions.keys()] }],
      async create(path) {
        return { id: 'ws-auto', name: 'auto', path, sessionIds: [] }
      },
    },
    agents: {
      get: id => sessions.get(id),
      list: () => [...sessions.values()],
    },
    sessionController: {
      async list() {
        return {
          items: [...sessions.values()].map(a => ({
            sessionId: a.id,
            cwd: a.session.header.cwd,
            running: a.status === 'running',
            agentAvailable: true,
            updatedAt: 1700000000000,
            projections: { values: { title: createdSessions.find(c => c.id === a.id)?.title ?? '普通演示会话' } },
          })),
        }
      },
      async resolveAgent(id) {
        const agent = sessions.get(id)
        return agent ? { agent } : { error: { message: 'not found' } }
      },
      async create(opts) {
        const id = `sess-created-${createdSessions.length + 1}`
        const cwd = opts.cwd || workspaceDir
        createdSessions.push({ id, cwd, ...opts })
        sessions.set(id, makeMockAgent(id, cwd))
        return { sessionId: id }
      },
      async rename(opts) {
        const entry = createdSessions.find(c => c.id === opts.sessionId)
        if (entry) entry.title = opts.title
      },
      async prompt(req) {
        prompts.push(req)
        return { accepted: true }
      },
    },
    tools: {
      get(name) {
        return nativeDefs.find(d => d.name === name)
      },
      getAll() {
        return nativeDefs
      },
      async execute({ calls, agent, log }) {
        nativeBatches.push({ calls, agentId: agent?.id, log })
        const results = []
        for (const c of calls) {
          const parsed = JSON.parse(c.arguments || '{}')
          const def = nativeDefs.find(d => d.name === c.name)
          let text
          if (c.name === 'write' && agent?.session?.header?.cwd) {
            const outPath = join(agent.session.header.cwd, parsed.file_path)
            await mkdir(join(outPath, '..'), { recursive: true })
            await writeFile(outPath, parsed.content, 'utf8')
            text = JSON.stringify({ written: true, path: outPath })
          } else if (typeof def?.execute === 'function') {
            text = JSON.stringify(await def.execute(parsed))
          } else {
            text = `native:${c.name}:${agent?.session?.header?.cwd ?? 'standalone'}:${JSON.stringify(parsed)}`
          }
          if (log && agent?.session) {
            const callSeq = agent.session.append('tool/call', {
              turn: log.turn, step: log.step, callId: c.id, name: c.name, arguments: c.arguments,
            }).seq
            agent.session.append('tool/result', {
              turn: log.turn, step: log.step,
              message: { id: 'res-' + c.id, role: 'tool', callId: c.id, content: [{ type: 'text', text }], isError: false },
            }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
          }
          results.push({
            callId: c.id,
            result: {
              content: [{ type: 'text', text }],
              isError: false,
            },
          })
        }
        return { results }
      },
    },
  }

  const ctx = { ...services, get: key => services[key] }
  return { root, profileDir, workspaceDir, ctx, sessions, prompts, createdSessions, nativeBatches }
}

test('schema sanitizer flattens $ref, nullable anyOf, DSH DSL and adds missing array items', () => {
  const sanitized = sanitizeToolInputSchema({
    $defs: { Tag: { type: 'string', enum: ['a', 'b'] } },
    type: 'object',
    properties: {
      tag: { anyOf: [{ $ref: '#/$defs/Tag' }, { type: 'null' }] },
      list: { type: 'array' },
      payload: { type: 'json' },
    },
    required: ['tag', 'missingKey'],
  })
  assert.equal(sanitized.type, 'object')
  assert.deepEqual(sanitized.properties.tag, { type: 'string', enum: ['a', 'b'] })
  assert.deepEqual(sanitized.properties.list, { type: 'array', items: { type: 'string' } })
  assert.deepEqual(sanitized.required, ['tag'])
})

test('custom name, suffix, custom instructions, OAuth 2.1 + shared session_* tools & native timeline mirroring', async t => {
  const f = await createFixture(t)
  const runtime = createDshMcpRuntime(f.ctx)
  const store = runtime.store
  await store.updateSettings({
    instanceName: '公司电脑',
    endpointPath: 'office',
    customInstructions: '这是公司电脑，当用户说使用公司电脑时使用本 MCP。',
    publicUrl: 'https://dsh-mcp.example.com',
    passthroughAllow: ['global_todo_list'],
    groups: { sessions: true, filesRead: true, filesWrite: true, commands: true, passthrough: true },
  })
  const listener = await listenDshMcp({
    ctx: f.ctx,
    store,
    port: 0,
    onActivateSession: agent => runtime.guardMcpAgent(agent),
    getToolScope: () => runtime.getToolScope(),
  })
  t.after(async () => {
    await listener.close()
    await runtime.dispose()
  })
  const base = `http://127.0.0.1:${listener.port}`

  // 1. Custom suffix /office works; old /mcp returns 404.
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })).status, 404)
  const unauth = await fetch(`${base}/office`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get('www-authenticate') || '', /https:\/\/dsh-mcp\.example\.com\/\.well-known\/oauth-protected-resource\/office/)

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/office`)).json()
  assert.equal(prm.resource, 'https://dsh-mcp.example.com/office')

  // 2. OAuth DCR + PKCE + pairing code + CSP allows https callback redirects.
  const client = await (await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Gemini Web', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/cb'] }),
  })).json()
  const { verifier, challenge } = pkcePair()
  const authQuery = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/cb',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    scope: 'mcp:tools',
  })
  const formRes = await fetch(`${base}/oauth/authorize?${authQuery}`)
  assert.match(formRes.headers.get('content-security-policy') || '', /form-action 'self' https:/)
  const formHtml = await formRes.text()
  assert.match(formHtml, /公司电脑/)
  const csrf = formHtml.match(/name="csrf"\s+value="([^"]+)"/)[1]
  const { code: pairingCode } = store.generatePairingCode()

  const approved = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(authQuery), csrf, decision: 'approve', pairing_code: pairingCode }),
  })
  assert.equal(approved.status, 302)
  const authCode = new URL(approved.headers.get('location')).searchParams.get('code')

  const tokens = await (await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      client_id: client.client_id,
      redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/cb',
      code_verifier: verifier,
    }),
  })).json()
  assert.ok(tokens.access_token.startsWith('dshm_'))

  const rpc = async (body, sid) => {
    const res = await fetch(`${base}/office`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.access_token}`,
        ...(sid ? { 'Mcp-Session-Id': sid } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, headers: res.headers, json: res.status === 202 ? null : await res.json() }
  }

  // 3. Initialize includes custom instanceName and customInstructions, and tools/list uses unified session_* tools.
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  const sid = init.headers.get('mcp-session-id')
  assert.equal(init.json.result.serverInfo.name, '公司电脑')
  assert.match(init.json.result.instructions, /这是公司电脑，当用户说使用公司电脑时使用本 MCP。/)

  const listedTools = (await rpc({ jsonrpc: '2.0', id: 101, method: 'tools/list', params: {} }, sid)).json.result.tools
  const toolNames = listedTools.map(t => t.name)
  assert.ok(toolNames.includes('session_list'))
  assert.ok(toolNames.includes('session_send_message'))
  assert.ok(toolNames.includes('session_archive'))
  assert.ok(toolNames.includes('session_unarchive'))
  assert.equal(toolNames.some(n => n.startsWith('dsh_session_') || n === 'dsh_list_sessions' || n === 'dsh_read_session'), false)
  assert.equal(toolNames.includes('run_code'), false)

  // 4. Before activation: workspace/native tools are BLOCKED, shared session_* tools ALLOWED.
  const preRead = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'src/hello.js' } } }, sid)
  assert.equal(preRead.json.result.isError, true)
  assert.match(preRead.json.result.content[0].text, /dsh_mcp_activate/)

  const preDelegate = await rpc({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'session_send_message', arguments: { session_id: 'normal-1', message: '帮我查一下日志' } },
  }, sid)
  assert.equal(preDelegate.json.result.isError, false)
  assert.equal(f.prompts.length, 1)

  const preArchive = await rpc({
    jsonrpc: '2.0', id: 31, method: 'tools/call',
    params: { name: 'session_archive', arguments: { session_id: 'normal-1' } },
  }, sid)
  assert.equal(preArchive.json.result.isError, false)
  assert.ok(f.ctx.workspaceRegistry.archivedSessionIds.includes('normal-1'))

  const preUnarchive = await rpc({
    jsonrpc: '2.0', id: 32, method: 'tools/call',
    params: { name: 'session_unarchive', arguments: { session_id: 'normal-1' } },
  }, sid)
  assert.equal(preUnarchive.json.result.isError, false)
  assert.equal(f.ctx.workspaceRegistry.archivedSessionIds.includes('normal-1'), false)

  // Cannot hijack an ordinary human session via dsh_mcp_activate.
  const hijack = await rpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'dsh_mcp_activate', arguments: { session_id: 'normal-1' } },
  }, sid)
  assert.equal(hijack.json.result.isError, true)
  assert.match(hijack.json.result.content[0].text, /禁止占用普通人类会话/)

  // 5. Activate a dedicated MCP-marked session in workspaceDir.
  const act = await rpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'dsh_mcp_activate', arguments: { cwd: f.workspaceDir, title: '代码排查' } },
  }, sid)
  assert.equal(act.json.result.isError, false)
  const actData = JSON.parse(act.json.result.content[0].text)
  assert.equal(actData.activated, true)
  assert.equal(actData.read_only_for_humans, true)
  const mcpSid = actData.session_id
  assert.equal(store.isMcpSession(mcpSid), true)

  // Host pre-step guard permanently rejects human turns on the MCP session, and preset is danger-full-access.
  const mcpAgent = f.sessions.get(mcpSid)
  assert.equal(mcpAgent.preStepGuards.length, 1)
  assert.equal((await mcpAgent.preStepGuards[0]({ agent: mcpAgent }, () => ({ kind: 'continue' }))).kind, 'reject')
  assert.equal(mcpAgent.session.permission, 'danger-full-access')

  // Cannot send normal prompt into the MCP read-only session or archive the currently active MCP session.
  const sendToMcp = await rpc({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'session_send_message', arguments: { session_id: mcpSid, message: 'hi' } },
  }, sid)
  assert.equal(sendToMcp.json.result.isError, true)

  const archiveActiveMcp = await rpc({
    jsonrpc: '2.0', id: 61, method: 'tools/call',
    params: { name: 'session_archive', arguments: { session_id: mcpSid } },
  }, sid)
  assert.equal(archiveActiveMcp.json.result.isError, true)

  // session_list annotates MCP-marked sessions transparently over MCP.
  const listAfterAct = await rpc({
    jsonrpc: '2.0', id: 62, method: 'tools/call',
    params: { name: 'session_list', arguments: { all_workspaces: true } },
  }, sid)
  assert.equal(listAfterAct.json.result.isError, false)
  const parsedList = JSON.parse(listAfterAct.json.result.content[0].text)
  assert.equal(parsedList.active_mcp_session_id, mcpSid)
  assert.equal(parsedList.items.find(i => i.session_id === mcpSid)?.mcp_session, true)

  // 6. After activation: native tools run on the MCP agent with log:{turn,step} & mirror into session timeline!
  const noteRes = await rpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'dsh_mcp_note', arguments: { text: '准备读取 hello.js' } },
  }, sid)
  assert.equal(noteRes.json.result.isError, false)

  const readRes = await rpc({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'read', arguments: { file_path: 'src/hello.js' } },
  }, sid)
  assert.equal(readRes.json.result.isError, false)
  assert.match(readRes.json.result.content[0].text, /native:read:/)
  assert.equal(f.nativeBatches.some(b => b.agentId === mcpSid && b.log?.turn >= 1), true)

  // Verify the DSH session log received real mirrored events!
  const eventTypes = mcpAgent.session.events.map(e => e.type)
  assert.ok(eventTypes.includes('turn/start'))
  assert.ok(eventTypes.includes('assistant/message'))
  assert.ok(eventTypes.includes('tool/call'))
  assert.ok(eventTypes.includes('tool/result'))
  assert.ok(eventTypes.includes('turn/end'))

  const writeRes = await rpc({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'write', arguments: { file_path: 'src/out.txt', content: 'written-by-mcp' } },
  }, sid)
  assert.equal(writeRes.json.result.isError, false)
  assert.equal(await readFile(join(f.workspaceDir, 'src', 'out.txt'), 'utf8'), 'written-by-mcp')

  // 7. Deactivate releases claim, keeps permanent MCP read-only mark, and blocks workspace tools again.
  const deact = await rpc({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'dsh_mcp_deactivate', arguments: {} } }, sid)
  assert.equal(deact.json.result.isError, false)
  assert.equal(store.getActiveSessionId(), null)
  assert.equal(store.isMcpSession(mcpSid), true)

  const postDeactRead = await rpc({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'src/hello.js' } } }, sid)
  assert.equal(postDeactRead.json.result.isError, true)

  // Reactivating the existing MCP-marked session succeeds!
  const react = await rpc({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'dsh_mcp_activate', arguments: { session_id: mcpSid } },
  }, sid)
  assert.equal(react.json.result.isError, false)
  assert.equal(store.getActiveSessionId(), mcpSid)
})

test('real Cordis + PTC global root: NativeToolRegistry discovers and executes registered tools before and after activation', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'alps-dsh-mcp-cordis-'))
  const profileDir = join(rootDir, 'profile')
  const workspaceDir = join(rootDir, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', {
    tools() {},
    section: () => () => {},
    getSectionOrder: () => 0,
  })
  await ctx.plugin(Tools)

  // Simulate real DSH Desktop unscoped PTC root that hides individual tools behind run_code.
  const runCodeDef = {
    name: 'run_code',
    description: 'PTC entry',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ptc' },
  }
  ctx.tools.setRoot({
    register: () => () => {},
    include: () => () => {},
    get: name => (name === 'run_code' ? runCodeDef : undefined),
    getAll: () => [runCodeDef],
  })

  // Register real defineTool definitions on ctx.tools (just like DSH native tools & alps-dsh session-messages).
  ctx.tools.register(defineTool({
    name: 'session_list',
    host: 'independent',
    description: 'Real registered session_list',
    parameters: { all_workspaces: { type: 'boolean' } },
    output: {
      schema: { type: 'object', properties: { items: { type: 'array' } }, additionalProperties: true },
      render: (_args, val) => [{ type: 'text', text: JSON.stringify(val) }],
    },
    async execute() {
      return { items: [{ session_id: 'ord-1', title: 'Ordinary', cwd: workspaceDir, status: 'idle' }] }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'read',
    host: 'bound',
    description: 'Real registered read tool',
    parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, val) => [{ type: 'text', text: val }] },
    async execute(args, exec) {
      return `real-cordis-read:${exec.agent?.id}:${args.file_path}`
    },
  }))

  // Unscoped ctx.tools.getAll() only sees run_code, proving PTC root is active.
  assert.deepEqual(ctx.tools.getAll().map(d => d.name), ['run_code'])

  const liveAgents = new Map()
  ctx.provide('profileContext', { dir: profileDir })
  ctx.provide('permissionPresets', {
    current: s => s.permission,
    set(s, p) { s.permission = p },
  })
  ctx.provide('workspaceRegistry', {
    archivedSessionIds: [],
    list: () => [{ id: 'ws-1', path: workspaceDir, sessionIds: [...liveAgents.keys()] }],
    create: async path => ({ id: 'ws-1', path, sessionIds: [] }),
  })
  ctx.provide('agents', {
    get: id => liveAgents.get(id),
    list: () => [...liveAgents.values()],
  })
  ctx.provide('sessionController', {
    async create() {
      const id = 'mcp-cordis-1'
      const events = []
      const agent = { id, status: 'idle' }
      const agentScope = createScope(ctx, agent)
      t.after(() => agentScope.dispose())
      agent.ctx = agentScope.ctx
      // Simulate @deepseek-ai/dsh-agent installModelSelection prepended waterfall listener!
      agent.ctx.on('agent/pre-step', async (_payload, next) => next(), { prepend: true })
      agent.session = {
        id,
        permission: 'read-only',
        get seq() { return events.length },
        header: { cwd: workspaceDir, origin: 'user' },
        events,
        append(type, data, intent) {
          const entry = { seq: events.length, type, data, ...(intent || {}) }
          events.push(entry)
          return entry
        },
        async readEvents(from = 0, to = events.length) { return events.slice(from, to) },
      }
      liveAgents.set(id, agent)
      return { sessionId: id }
    },
    async resolveAgent(id) {
      return { agent: liveAgents.get(id) }
    },
    async rename() { return {} },
  })

  const runtime = createDshMcpRuntime(ctx, {
    listen: async ({ ctx: c, store, onActivateSession, getDynamicOrigin, getToolScope, getToolContext }) =>
      listenDshMcp({ ctx: c, store, port: 0, onActivateSession, getDynamicOrigin, getToolScope, getToolContext }),
    tunnel: { sync() {}, stop() {}, dispose() {}, snapshot: () => ({ status: 'stopped', error: '', installed: true }) },
  })
  t.after(() => runtime.dispose())
  await runtime.start()

  const status = await runtime.handleAction({
    action: 'save',
    settings: {
      instanceName: 'Cordis主机',
      endpointPath: 'cordis',
      groups: { sessions: true, filesRead: true, filesWrite: false, commands: false, passthrough: false },
    },
  })
  assert.equal(status.running, true)

  // Issue an access token through DCR + PKCE + pairing code.
  const base = `http://127.0.0.1:${status.port}`
  const client = await (await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'CordisTest', redirect_uris: ['https://cb.example.com/oauth'] }),
  })).json()
  const { verifier, challenge } = pkcePair()
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'https://cb.example.com/oauth',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  const html = await (await fetch(`${base}/oauth/authorize?${q}`)).text()
  const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)[1]
  const { code: pair } = runtime.store.generatePairingCode()
  const redir = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf, decision: 'approve', pairing_code: pair }),
  })
  const authCode = new URL(redir.headers.get('location')).searchParams.get('code')
  const { access_token } = await (await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      client_id: client.client_id,
      redirect_uri: 'https://cb.example.com/oauth',
      code_verifier: verifier,
    }),
  })).json()

  const callRpc = async (id, method, params) => (await fetch(`${base}/cordis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })).json()

  // Before activation: NativeToolRegistry discovers real session_list & read despite PTC root, and executes session_list via ToolExecutionPipeline!
  const listToolsRes = await callRpc(1, 'tools/list', {})
  const discoveredNames = listToolsRes.result.tools.map(t => t.name)
  assert.ok(discoveredNames.includes('session_list'))
  assert.ok(discoveredNames.includes('read'))
  assert.equal(discoveredNames.includes('run_code'), false)

  const preSessionList = await callRpc(2, 'tools/call', { name: 'session_list', arguments: {} })
  assert.equal(preSessionList.result.isError, false)
  assert.equal(JSON.parse(preSessionList.result.content[0].text).items[0].session_id, 'ord-1')

  // Activate MCP session -> mounts NativeToolRegistry on agent.ctx and executes real read tool via ctx.tools.execute!
  const activated = await callRpc(3, 'tools/call', { name: 'dsh_mcp_activate', arguments: { cwd: workspaceDir } })
  assert.equal(activated.result.isError, false)

  const postRead = await callRpc(4, 'tools/call', { name: 'read', arguments: { file_path: 'README.md' } })
  assert.equal(postRead.result.isError, false)
  assert.equal(postRead.result.content[0].text, 'real-cordis-read:mcp-cordis-1:README.md')
  const mcpAgent = liveAgents.get('mcp-cordis-1')
  assert.equal(mcpAgent.session.permission, 'danger-full-access')
  assert.ok(mcpAgent.session.events.some(e => e.type === 'tool/call' && e.data.name === 'read'))
  assert.ok(mcpAgent.session.events.some(e => e.type === 'tool/result'))

  // Regression for 22:35 host-runtime crash: real Cordis `agent/pre-step` waterfall dispatch rejects MCP turns cleanly
  // while admitting ordinary sessions (no `TypeError: next is not a function`).
  const mcpDecision = await mcpAgent.ctx.waterfall(
    'agent/pre-step',
    { agent: mcpAgent, messages: [], step: 1, signal: new AbortController().signal, modelSelection: {} },
    () => Promise.resolve({ kind: 'continue', messages: [] }),
  )
  assert.deepEqual(mcpDecision, { kind: 'reject' })

  const normalSessionAgent = { id: 'normal-cordis-1' }
  const normalDecision = await ctx.waterfall(
    'agent/pre-step',
    { agent: normalSessionAgent, messages: [], step: 1, signal: new AbortController().signal, modelSelection: {} },
    () => Promise.resolve({ kind: 'continue', messages: [] }),
  )
  assert.deepEqual(normalDecision, { kind: 'continue', messages: [] })
})

test('regression for host-boot crash: inject-restricted dshMcp plugin boots cleanly before agents/tools mount', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'alps-dsh-mcp-boot-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let registeredRoute = null
  ctx.provide('profileContext', { dir: rootDir })
  ctx.provide('connection', {
    fetch: {
      register(route) {
        registeredRoute = route
        return () => { registeredRoute = null }
      },
    },
  })

  // Boot dshMcp when ONLY connection and profileContext exist (neither `agents` nor `tools` is mounted yet!).
  const fiber = ctx.plugin(dshMcpPlugin)
  await fiber
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(registeredRoute)

  //Owner status request before `agents`/`tools`/`workspaceRegistry` exist must also succeed without inject trap errors.
  const statusReq = new Request(`http://127.0.0.1:57127${registeredRoute.path}`, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:57127',
      origin: 'http://127.0.0.1:57127',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ action: 'status' }),
  })
  const res = await registeredRoute.fetch(statusReq)
  assert.equal(res.status, 200)
  const payload = await res.json()
  assert.equal(payload.running, false)

  await fiber.dispose()
  assert.equal(registeredRoute, null)
})

test('runtime management actions save V2 settings, pair, deactivate, and dispose cleanly', async t => {
  const f = await createFixture(t)
  let closed = false
  let tunnelSynced = null
  const runtime = createDshMcpRuntime(f.ctx, {
    listen: async ({ port }) => ({
      port: port || 17870,
      async close() { closed = true },
    }),
    tunnel: {
      sync(s) { tunnelSynced = s },
      stop() { tunnelSynced = 'stopped' },
      snapshot: () => ({ status: 'stopped', error: '' }),
    },
  })
  await runtime.start()
  // Default has no endpointPath; server must stay stopped and empty suffix save must fail.
  const initial = await runtime.handleAction({ action: 'status' })
  assert.equal(initial.running, false)
  assert.equal(initial.mcpUrl, '')
  await assert.rejects(() => runtime.handleAction({
    action: 'save',
    settings: { instanceName: '家里电脑', endpointPath: '' },
  }), /路径后缀/)

  const saved = await runtime.handleAction({
    action: 'save',
    settings: {
      instanceName: '家里电脑',
      endpointPath: 'home',
      customInstructions: '这是家里电脑。',
      port: 17871,
      publicUrl: 'https://dsh-mcp.example.com/',
      tunnelEnabled: true,
      tunnelName: 'dsh-mcp',
    },
  })
  assert.equal(saved.running, true)
  assert.equal(saved.settings.instanceName, '家里电脑')
  assert.equal(saved.settings.endpointPath, '/home')
  assert.equal(saved.mcpUrl, 'https://dsh-mcp.example.com/home')
  assert.equal(tunnelSynced.tunnelName, 'dsh-mcp')

  const paired = await runtime.handleAction({ action: 'pair' })
  assert.match(paired.pairingCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)

  await runtime.store.claimMcpSession({ sessionId: 'mcp-x', cwd: f.workspaceDir, title: '[MCP · 家里电脑] test' })
  const afterDeact = await runtime.handleAction({ action: 'deactivate' })
  assert.equal(afterDeact.mcpSessions.activeSessionId, null)
  assert.equal(runtime.store.isMcpSession('mcp-x'), true)

  await runtime.dispose()
  assert.equal(closed, true)
  assert.equal(tunnelSynced, 'stopped')
})

test('Quick Tunnel dynamic origin, buildTunnelArgs, and one-click named tunnel wizard actions', async t => {
  const f = await createFixture(t)
  assert.deepEqual(
    buildTunnelArgs({ tunnelMode: 'quick', port: 17870 }),
    ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:17870'],
  )

  let installed = false
  let loggedIn = false
  let quickUrl = ''
  const fakeTunnel = {
    sync(s) {
      quickUrl = s.tunnelMode === 'quick' ? 'https://demo-try.trycloudflare.com' : ''
    },
    stop() { quickUrl = '' },
    dispose() { quickUrl = '' },
    async install() { installed = true; return { installed: true, path: 'cloudflared' } },
    startLogin() { loggedIn = true; return { loginState: 'done', loginUrl: '' } },
    async setupNamed({ tunnelName, hostname }) {
      return {
        tunnelId: '11111111-2222-3333-4444-555555555555',
        tunnelName,
        hostname,
        publicUrl: `https://${hostname}`,
      }
    },
    snapshot: () => ({
      mode: quickUrl ? 'quick' : 'named',
      status: quickUrl ? 'running' : 'stopped',
      error: '',
      quickUrl,
      installed,
      binPath: 'cloudflared',
      installing: false,
      loggedIn,
      loginState: loggedIn ? 'done' : 'idle',
      loginUrl: '',
      loginError: '',
    }),
  }

  const runtime = createDshMcpRuntime(f.ctx, {
    listen: async ({ ctx, store, onActivateSession, getDynamicOrigin, getToolScope }) =>
      listenDshMcp({ ctx, store, port: 0, onActivateSession, getDynamicOrigin, getToolScope }),
    tunnel: fakeTunnel,
  })
  t.after(() => runtime.dispose())
  await runtime.start()

  // Switch to Quick Tunnel (zero domain, zero account) -> mcpUrl & OAuth metadata use dynamic quickUrl!
  const quickStatus = await runtime.handleAction({
    action: 'save',
    settings: { endpointPath: 'demo', tunnelMode: 'quick' },
  })
  assert.equal(quickStatus.mcpUrl, 'https://demo-try.trycloudflare.com/demo')
  const prm = await (await fetch(`http://127.0.0.1:${quickStatus.port}/.well-known/oauth-protected-resource/demo`)).json()
  assert.equal(prm.resource, 'https://demo-try.trycloudflare.com/demo')

  // One-click install -> login -> setupNamedTunnel wizard flow.
  const afterInstall = await runtime.handleAction({ action: 'installCloudflared' })
  assert.equal(afterInstall.tunnel.installed, true)
  const afterLogin = await runtime.handleAction({ action: 'loginCloudflared' })
  assert.equal(afterLogin.tunnel.loggedIn, true)
  const afterWizard = await runtime.handleAction({
    action: 'setupNamedTunnel',
    tunnelName: 'office-tun',
    hostname: 'office.example.com',
    endpointPath: 'office',
  })
  assert.equal(afterWizard.settings.tunnelMode, 'named')
  assert.equal(afterWizard.settings.tunnelName, '11111111-2222-3333-4444-555555555555')
  assert.equal(afterWizard.mcpUrl, 'https://office.example.com/office')
})
