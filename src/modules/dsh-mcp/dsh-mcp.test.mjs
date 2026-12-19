import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDshMcpRuntime } from './host.js'
import { sanitizeToolInputSchema } from './schema.js'
import { listenDshMcp } from './server.js'
import { openDshMcpStore } from './store.js'

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function createFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'alps-dsh-mcp-'))
  const profileDir = join(root, 'profile')
  const workspaceDir = join(root, 'workspace')
  const outsideDir = join(root, 'outside')
  await mkdir(profileDir, { recursive: true })
  await mkdir(join(workspaceDir, 'src'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(workspaceDir, 'src', 'hello.js'), 'export const greeting = "hello world"\n', 'utf8')
  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
  t.after(() => rm(root, { recursive: true, force: true }))

  const prompts = []
  const createdSessions = []
  const nativeCalls = []
  const sessions = new Map([
    ['sess-1', {
      id: 'sess-1',
      status: 'idle',
      model: { current: () => ({ provider: 'alps', model: 'demo-model' }) },
      session: {
        id: 'sess-1',
        seq: 2,
        header: { cwd: workspaceDir, origin: 'user' },
        async readEvents() {
          return [
            { seq: 0, surfaceOp: 'append', type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<alps-message-prefix>\nrule\n</alps-message-prefix>\n帮我看下代码' }] } },
            { seq: 1, surfaceOp: 'append', type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '已经检查完毕。' }] } } },
          ]
        },
      },
    }],
  ])

  const services = {
    profileContext: { dir: profileDir },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ id: 'ws-1', name: 'demo', path: workspaceDir, sessionIds: ['sess-1'] }],
    },
    agents: {
      get: id => sessions.get(id),
      list: () => [...sessions.values()],
    },
    sessionController: {
      async list() {
        return {
          items: [{
            sessionId: 'sess-1',
            cwd: workspaceDir,
            running: false,
            agentAvailable: true,
            updatedAt: 1700000000000,
            projections: { values: { title: '演示会话' } },
          }],
        }
      },
      async resolveAgent(id) {
        const agent = sessions.get(id)
        return agent ? { agent } : { error: { message: 'not found' } }
      },
      async create(opts) {
        const id = `sess-new-${createdSessions.length + 1}`
        createdSessions.push({ id, ...opts })
        sessions.set(id, {
          id, status: 'idle',
          session: { id, seq: 0, header: { cwd: workspaceDir, origin: 'user' }, async readEvents() { return [] } },
        })
        return { sessionId: id }
      },
      async rename(opts) {
        createdSessions.at(-1).title = opts.title
      },
      async prompt(req) {
        prompts.push(req)
        return { accepted: true }
      },
    },
    tools: {
      getAll() {
        return [
          {
            name: 'global_todo_list',
            description: 'List global todos',
            host: 'independent',
            parameters: {
              tag: { type: 'string', description: 'Filter tag' },
              tags: { type: 'array' },
            },
          },
          {
            name: 'run_code',
            description: 'Must be blocked',
            host: 'bound',
            parameters: {},
          },
        ]
      },
      async execute({ calls }) {
        nativeCalls.push(calls)
        return {
          results: calls.map(c => ({
            callId: c.id,
            result: { content: [{ type: 'text', text: `native:${c.name}:${JSON.stringify(c.input)}` }] },
          })),
        }
      },
    },
  }

  const ctx = {
    ...services,
    get: key => services[key],
  }

  return { root, profileDir, workspaceDir, outsideDir, ctx, prompts, createdSessions, nativeCalls }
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

  const dsl = sanitizeToolInputSchema({
    query: { type: 'string', required: true, description: 'Search query' },
    limit: { type: 'integer' },
  })
  assert.deepEqual(dsl.required, ['query'])
  assert.equal(dsl.properties.query.type, 'string')
  assert.equal(dsl.properties.limit.type, 'integer')
})

test('full OAuth 2.1 + PKCE + DCR + pairing code + MCP Streamable HTTP flow', async t => {
  const f = await createFixture(t)
  const store = openDshMcpStore(f.profileDir)
  await store.updateSettings({
    publicUrl: 'https://dsh-mcp.alpsckr.top',
    passthroughAllow: ['global_todo_list'],
  })
  const listener = await listenDshMcp({ ctx: f.ctx, store, port: 0 })
  t.after(() => listener.close())
  const base = `http://127.0.0.1:${listener.port}`

  // 1. Unauthenticated /mcp returns 401 + RFC 9728 WWW-Authenticate pointing to publicUrl.
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get('www-authenticate') || '', /https:\/\/dsh-mcp\.alpsckr\.top\/\.well-known\/oauth-protected-resource/)

  // 2. OAuth discovery metadata uses configured publicUrl.
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()
  assert.equal(prm.resource, 'https://dsh-mcp.alpsckr.top/mcp')
  const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
  assert.equal(asMeta.registration_endpoint, 'https://dsh-mcp.alpsckr.top/oauth/register')

  // 3. Dynamic Client Registration (RFC 7591).
  const regRes = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Gemini Web',
      redirect_uris: ['https://gemini.google.com/oauth/callback'],
    }),
  })
  assert.equal(regRes.status, 201)
  const client = await regRes.json()
  assert.ok(client.client_id.startsWith('dsh-mcp-'))

  // 4. GET /oauth/authorize renders form with CSRF token.
  const { verifier, challenge } = pkcePair()
  const authQuery = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'https://gemini.google.com/oauth/callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    scope: 'mcp:tools',
  })
  const formRes = await fetch(`${base}/oauth/authorize?${authQuery}`)
  assert.match(formRes.headers.get('content-security-policy') || '', /form-action 'self' https:/)
  const formHtml = await formRes.text()
  const csrfMatch = formHtml.match(/name="csrf"\s+value="([^"]+)"/)
  assert.ok(csrfMatch)

  // 5. Reject wrong pairing code; accept real one-time pairing code.
  const { code: pairingCode } = store.generatePairingCode()
  const badSubmit = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...Object.fromEntries(authQuery),
      csrf: csrfMatch[1],
      decision: 'approve',
      pairing_code: 'WRONG-CODE',
    }),
  })
  assert.equal(badSubmit.status, 400)
  const retryHtml = await badSubmit.text()
  const csrf2 = retryHtml.match(/name="csrf"\s+value="([^"]+)"/)[1]

  const goodSubmit = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...Object.fromEntries(authQuery),
      csrf: csrf2,
      decision: 'approve',
      pairing_code: pairingCode,
    }),
  })
  assert.equal(goodSubmit.status, 302)
  const redirectUrl = new URL(goodSubmit.headers.get('location'))
  assert.equal(redirectUrl.searchParams.get('state'), 'st-123')
  const authCode = redirectUrl.searchParams.get('code')
  assert.ok(authCode)

  // 6. Exchange authorization code with PKCE verifier.
  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      client_id: client.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      code_verifier: verifier,
    }),
  })
  assert.equal(tokenRes.status, 200)
  const tokens = await tokenRes.json()
  assert.ok(tokens.access_token.startsWith('dshm_'))
  assert.ok(tokens.refresh_token.startsWith('dshmr_'))

  // Ensure raw tokens are never saved in plaintext on disk.
  const authDisk = await readFile(join(f.profileDir, 'alps-dsh', 'dsh-mcp-auth.json'), 'utf8')
  assert.equal(authDisk.includes(tokens.access_token), false)
  assert.equal(authDisk.includes(tokens.refresh_token), false)

  // 7. MCP initialize + tools/list + tools/call.
  const rpc = async (body, token = tokens.access_token, sid) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(sid ? { 'Mcp-Session-Id': sid } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, headers: res.headers, json: res.status === 202 ? null : await res.json() }
  }

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  assert.equal(init.status, 200)
  const sessionId = init.headers.get('mcp-session-id')
  assert.ok(sessionId)
  assert.equal(init.json.result.serverInfo.name, 'alps-dsh-mcp')

  const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, tokens.access_token, sessionId)
  assert.equal(notif.status, 202)

  const listed = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tokens.access_token, sessionId)
  const names = listed.json.result.tools.map(item => item.name)
  assert.ok(names.includes('dsh_list_sessions'))
  assert.ok(names.includes('dsh_read_file'))
  assert.ok(names.includes('global_todo_list'))
  assert.equal(names.includes('run_code'), false)
  assert.equal(names.includes('dsh_write_file'), false) // default OFF
  assert.equal(names.includes('dsh_run_command'), false) // default OFF

  // Read session strips alps-message-prefix cleanly.
  const readSess = await rpc({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'dsh_read_session', arguments: { session_id: 'sess-1' } },
  }, tokens.access_token, sessionId)
  assert.equal(readSess.json.result.isError, false)
  const sessData = JSON.parse(readSess.json.result.content[0].text)
  assert.equal(sessData.messages[0].text, '帮我看下代码')

  // Send message to session.
  const sendMsg = await rpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'dsh_send_message', arguments: { session_id: 'sess-1', message: '运行测试' } },
  }, tokens.access_token, sessionId)
  assert.equal(sendMsg.json.result.isError, false)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].sessionId, 'sess-1')

  // Workspace read allowed; outside workspace blocked.
  const readOk = await rpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'dsh_read_file', arguments: { path: 'src/hello.js' } },
  }, tokens.access_token, sessionId)
  assert.equal(readOk.json.result.isError, false)
  assert.match(readOk.json.result.content[0].text, /hello world/)

  const readEscape = await rpc({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'dsh_read_file', arguments: { path: '../outside/secret.txt' } },
  }, tokens.access_token, sessionId)
  assert.equal(readEscape.json.result.isError, true)
  assert.match(readEscape.json.result.content[0].text, /超出允许的工作区范围/)

  // Passthrough native tool call uses ToolCallBlock format.
  const nativeCall = await rpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'global_todo_list', arguments: { tag: 'work' } },
  }, tokens.access_token, sessionId)
  assert.equal(nativeCall.json.result.isError, false)
  assert.equal(nativeCall.json.result.content[0].text, 'native:global_todo_list:{"tag":"work"}')
  assert.equal(f.nativeCalls[0][0].type, 'tool-call')

  // Write blocked while filesWrite=false, works after enabling.
  const blockedWrite = await rpc({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'dsh_write_file', arguments: { path: 'src/new.txt', content: 'abc' } },
  }, tokens.access_token, sessionId)
  assert.equal(blockedWrite.json.result.isError, true)

  await store.updateSettings({ groups: { ...store.getSettings().groups, filesWrite: true } })
  const okWrite = await rpc({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'dsh_write_file', arguments: { path: 'src/new.txt', content: 'abc' } },
  }, tokens.access_token, sessionId)
  assert.equal(okWrite.json.result.isError, false)
  assert.equal(await readFile(join(f.workspaceDir, 'src', 'new.txt'), 'utf8'), 'abc')

  // Refresh token rotation and revokeAll.
  const refRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    }),
  })
  assert.equal(refRes.status, 200)
  const rotated = await refRes.json()
  assert.notEqual(rotated.access_token, tokens.access_token)

  await store.revokeAll()
  const afterRevoke = await rpc({ jsonrpc: '2.0', id: 10, method: 'ping' }, rotated.access_token, sessionId)
  assert.equal(afterRevoke.status, 401)
})

test('runtime management actions save settings, generate pairing code, and dispose cleanly', async t => {
  const f = await createFixture(t)
  let closed = false
  let tunnelSynced = null
  const runtime = createDshMcpRuntime(f.ctx, {
    listen: async ({ port }) => ({
      port: port || 17869,
      async close() { closed = true },
    }),
    tunnel: {
      sync(s) { tunnelSynced = s },
      stop() { tunnelSynced = 'stopped' },
      snapshot: () => ({ status: 'stopped', error: '' }),
    },
  })
  await runtime.start()
  const saved = await runtime.handleAction({
    action: 'save',
    settings: {
      port: 17870,
      publicUrl: 'https://dsh-mcp.alpsckr.top/',
      tunnelEnabled: true,
      tunnelName: 'dsh-mcp',
    },
  })
  assert.equal(saved.settings.publicUrl, 'https://dsh-mcp.alpsckr.top')
  assert.equal(saved.mcpUrl, 'https://dsh-mcp.alpsckr.top/mcp')
  assert.equal(tunnelSynced.tunnelName, 'dsh-mcp')

  const paired = await runtime.handleAction({ action: 'pair' })
  assert.match(paired.pairingCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)

  await runtime.dispose()
  assert.equal(closed, true)
  assert.equal(tunnelSynced, 'stopped')
})
