import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ACCESS_TOKEN_TTL_SEC,
  AUTH_CODE_TTL_MS,
  DEFAULT_GROUPS,
  DEFAULT_SETTINGS,
  MAX_AUDIT_ENTRIES,
  MCP_SCOPE,
  PAIRING_TTL_MS,
  REFRESH_TOKEN_TTL_SEC,
  TOOL_GROUPS,
  normalizeCustomInstructions,
  normalizeEndpointPath,
  normalizeInstanceName,
  normalizePublicUrl,
  normalizeTunnelMode,
  validatePort,
} from './contract.js'

const PAIRING_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const MAX_CLIENTS = 64
const MAX_TOKENS = 64
const MAX_PAIRING_ATTEMPTS = 8

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

export function sha256Base64Url(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('base64url')
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8')
  const right = Buffer.from(String(b), 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function normalizeStringList(list, { max = 128 } = {}) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= max) break
  }
  return out
}

function normalizeGroups(input) {
  const groups = { ...DEFAULT_GROUPS }
  if (input && typeof input === 'object') {
    for (const key of TOOL_GROUPS) {
      if (typeof input[key] === 'boolean') groups[key] = input[key]
    }
  }
  return groups
}

function normalizeTunnelName(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed)) {
    throw new Error('隧道名称只能包含字母、数字、点、下划线和连字符。')
  }
  return trimmed
}

function normalizeTunnelBin(value) {
  if (typeof value !== 'string' || !value.trim()) return 'cloudflared'
  const trimmed = value.trim()
  if (trimmed.includes('\0') || trimmed.length > 260) {
    throw new Error('cloudflared 路径无效。')
  }
  return trimmed
}

export function validateSettings(raw, current = DEFAULT_SETTINGS, { allowEmptyEndpoint = false } = {}) {
  const merged = { ...current, ...(raw && typeof raw === 'object' ? raw : {}) }
  const hasExplicitMode = raw && typeof raw === 'object' && typeof raw.tunnelMode === 'string'
  const tunnelMode = hasExplicitMode
    ? normalizeTunnelMode(raw.tunnelMode)
    : (raw && typeof raw === 'object' && typeof raw.tunnelEnabled === 'boolean')
      ? (raw.tunnelEnabled ? 'named' : 'none')
      : normalizeTunnelMode(merged.tunnelMode, Boolean(merged.tunnelEnabled))
  return {
    instanceName: normalizeInstanceName(merged.instanceName),
    endpointPath: normalizeEndpointPath(merged.endpointPath, { allowEmpty: allowEmptyEndpoint }),
    customInstructions: normalizeCustomInstructions(merged.customInstructions),
    port: validatePort(merged.port ?? DEFAULT_SETTINGS.port),
    publicUrl: normalizePublicUrl(merged.publicUrl ?? ''),
    groups: normalizeGroups(merged.groups),
    passthroughAllow: normalizeStringList(merged.passthroughAllow, { max: 128 }),
    tunnelMode,
    tunnelEnabled: tunnelMode !== 'none',
    tunnelName: normalizeTunnelName(merged.tunnelName ?? ''),
    tunnelBin: normalizeTunnelBin(merged.tunnelBin ?? 'cloudflared'),
  }
}

async function atomicWriteJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function openDshMcpStore(profileDir) {
  const dir = join(profileDir, 'alps-dsh')
  const settingsPath = join(dir, 'dsh-mcp.json')
  const authPath = join(dir, 'dsh-mcp-auth.json')
  const sessionsPath = join(dir, 'dsh-mcp-sessions.json')

  let settings = { ...DEFAULT_SETTINGS, groups: { ...DEFAULT_GROUPS }, passthroughAllow: [] }
  const loadedSettings = readJsonOrNull(settingsPath)
  if (loadedSettings && typeof loadedSettings === 'object') {
    try {
      settings = validateSettings(loadedSettings, settings, { allowEmptyEndpoint: true })
    } catch {
      // Fall back safely to defaults on malformed disk file.
    }
  }

  const loadedAuth = readJsonOrNull(authPath)
  let clients = Array.isArray(loadedAuth?.clients)
    ? loadedAuth.clients.filter(c => c && typeof c.clientId === 'string' && Array.isArray(c.redirectUris))
    : []
  let tokens = Array.isArray(loadedAuth?.tokens)
    ? loadedAuth.tokens.filter(t => t && typeof t.accessHash === 'string' && typeof t.clientId === 'string')
    : []

  const loadedSessions = readJsonOrNull(sessionsPath)
  const mcpSessions = new Map()
  if (loadedSessions?.sessions && typeof loadedSessions.sessions === 'object') {
    for (const [id, rec] of Object.entries(loadedSessions.sessions)) {
      if (rec && typeof rec.sessionId === 'string' && typeof rec.cwd === 'string') {
        mcpSessions.set(id, {
          sessionId: rec.sessionId,
          cwd: rec.cwd,
          title: typeof rec.title === 'string' ? rec.title : '',
          instanceName: typeof rec.instanceName === 'string' ? rec.instanceName : settings.instanceName,
          createdAt: Number(rec.createdAt) || Date.now(),
          lastActiveAt: Number(rec.lastActiveAt) || Date.now(),
          readOnly: true,
        })
      }
    }
  }
  let activeSessionId = typeof loadedSessions?.activeSessionId === 'string' && mcpSessions.has(loadedSessions.activeSessionId)
    ? loadedSessions.activeSessionId
    : null

  // Ephemeral in-memory state (never written to disk).
  let activePairing = null // { hash, expiresAt, attempts }
  const authCodes = new Map()
  const csrfTokens = new Map()
  const auditLog = []
  let writeQueue = Promise.resolve()

  function enqueue(fn) {
    const next = writeQueue.then(fn)
    writeQueue = next.catch(() => {})
    return next
  }

  function pruneTokens(now = Date.now()) {
    tokens = tokens.filter(t => (t.refreshExpiresAt ?? t.accessExpiresAt ?? 0) > now)
  }

  function persistAuth() {
    pruneTokens()
    return enqueue(() => atomicWriteJson(authPath, { version: 1, clients, tokens }))
  }

  function persistSessions() {
    return enqueue(() => atomicWriteJson(sessionsPath, {
      version: 1,
      activeSessionId,
      sessions: Object.fromEntries(mcpSessions.entries()),
    }))
  }

  function generatePairingCode() {
    const bytes = randomBytes(8)
    let raw = ''
    for (let i = 0; i < 8; i++) {
      raw += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length]
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`
    const expiresAt = Date.now() + PAIRING_TTL_MS
    activePairing = { hash: sha256Hex(raw), expiresAt, attempts: 0 }
    return { code: formatted, expiresAt }
  }

  function pairingStatus() {
    if (!activePairing || activePairing.expiresAt <= Date.now()) {
      activePairing = null
      return { active: false, expiresAt: null }
    }
    return { active: true, expiresAt: activePairing.expiresAt }
  }

  function consumePairingCode(input) {
    if (!activePairing) return { ok: false, reason: '请先在 DSH 设置页生成一次性配对码。' }
    if (activePairing.expiresAt <= Date.now()) {
      activePairing = null
      return { ok: false, reason: '配对码已过期，请在 DSH 设置页重新生成。' }
    }
    const normalized = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!normalized) return { ok: false, reason: '请输入配对码。' }
    const candidateHash = sha256Hex(normalized)
    if (!safeEqual(candidateHash, activePairing.hash)) {
      activePairing.attempts += 1
      if (activePairing.attempts >= MAX_PAIRING_ATTEMPTS) {
        activePairing = null
        return { ok: false, reason: '错误次数过多，配对码已自动作废，请重新生成。' }
      }
      return { ok: false, reason: '配对码不正确，请核对后重试。' }
    }
    activePairing = null
    return { ok: true }
  }

  function issueCsrfToken() {
    const now = Date.now()
    for (const [k, exp] of csrfTokens) {
      if (exp <= now) csrfTokens.delete(k)
    }
    const token = randomBytes(24).toString('base64url')
    csrfTokens.set(token, now + 15 * 60 * 1000)
    return token
  }

  function consumeCsrfToken(token) {
    if (typeof token !== 'string' || !token) return false
    const exp = csrfTokens.get(token)
    csrfTokens.delete(token)
    return typeof exp === 'number' && exp > Date.now()
  }

  async function registerClient({ clientName, redirectUris }) {
    const clientId = 'dsh-mcp-' + randomBytes(12).toString('base64url')
    const record = {
      clientId,
      clientName: typeof clientName === 'string' && clientName.trim() ? clientName.trim().slice(0, 80) : 'MCP Client',
      redirectUris: [...redirectUris],
      createdAt: Date.now(),
    }
    clients.push(record)
    if (clients.length > MAX_CLIENTS) clients = clients.slice(-MAX_CLIENTS)
    await persistAuth()
    return record
  }

  function getClient(clientId) {
    return clients.find(c => c.clientId === clientId) ?? null
  }

  function createAuthCode({ clientId, redirectUri, codeChallenge, resource, scope }) {
    const now = Date.now()
    for (const [k, entry] of authCodes) {
      if (entry.expiresAt <= now) authCodes.delete(k)
    }
    const code = randomBytes(32).toString('base64url')
    authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      resource: resource || '',
      scope: scope || MCP_SCOPE,
      expiresAt: now + AUTH_CODE_TTL_MS,
    })
    return code
  }

  function consumeAuthCode(code) {
    if (typeof code !== 'string' || !code) return null
    const entry = authCodes.get(code)
    authCodes.delete(code)
    if (!entry || entry.expiresAt <= Date.now()) return null
    return entry
  }

  async function issueTokenPair({ clientId, scope = MCP_SCOPE, resource = '' }) {
    const now = Date.now()
    const accessToken = 'dshm_' + randomBytes(32).toString('base64url')
    const refreshToken = 'dshmr_' + randomBytes(32).toString('base64url')
    const record = {
      id: randomBytes(8).toString('hex'),
      clientId,
      scope,
      resource,
      accessHash: sha256Hex(accessToken),
      refreshHash: sha256Hex(refreshToken),
      accessExpiresAt: now + ACCESS_TOKEN_TTL_SEC * 1000,
      refreshExpiresAt: now + REFRESH_TOKEN_TTL_SEC * 1000,
      createdAt: now,
      lastUsedAt: now,
    }
    pruneTokens(now)
    tokens.push(record)
    if (tokens.length > MAX_TOKENS) tokens = tokens.slice(-MAX_TOKENS)
    await persistAuth()
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope,
    }
  }

  async function refreshTokenPair(refreshToken, clientId) {
    const now = Date.now()
    pruneTokens(now)
    const hash = sha256Hex(refreshToken)
    const index = tokens.findIndex(t => safeEqual(t.refreshHash, hash) && t.refreshExpiresAt > now)
    if (index < 0) return null
    const existing = tokens[index]
    if (clientId && existing.clientId !== clientId) return null
    tokens.splice(index, 1)
    return issueTokenPair({ clientId: existing.clientId, scope: existing.scope, resource: existing.resource })
  }

  function verifyAccessToken(bearerToken) {
    if (typeof bearerToken !== 'string' || !bearerToken) return null
    const now = Date.now()
    const hash = sha256Hex(bearerToken)
    for (const record of tokens) {
      if (record.accessExpiresAt > now && safeEqual(record.accessHash, hash)) {
        record.lastUsedAt = now
        return { clientId: record.clientId, scope: record.scope, tokenId: record.id }
      }
    }
    return null
  }

  async function revokeAll() {
    activePairing = null
    authCodes.clear()
    csrfTokens.clear()
    clients = []
    tokens = []
    await persistAuth()
  }

  // Permanent MCP-marked session management.
  function isMcpSession(sessionId) {
    return typeof sessionId === 'string' && mcpSessions.has(sessionId)
  }

  function getMcpSession(sessionId) {
    const rec = mcpSessions.get(sessionId)
    return rec ? { ...rec } : null
  }

  function listMcpSessions() {
    return [...mcpSessions.values()]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map(rec => ({ ...rec, active: rec.sessionId === activeSessionId }))
  }

  function getActiveSessionId() {
    return activeSessionId
  }

  async function claimMcpSession({ sessionId, cwd, title, instanceName }) {
    const now = Date.now()
    const existing = mcpSessions.get(sessionId)
    const record = {
      sessionId,
      cwd: cwd || existing?.cwd || '',
      title: title || existing?.title || '',
      instanceName: instanceName || existing?.instanceName || settings.instanceName,
      createdAt: existing?.createdAt ?? now,
      lastActiveAt: now,
      readOnly: true,
    }
    mcpSessions.set(sessionId, record)
    activeSessionId = sessionId
    await persistSessions()
    return { ...record, active: true }
  }

  async function releaseActiveSession() {
    const previous = activeSessionId
    activeSessionId = null
    await persistSessions()
    return previous
  }

  async function touchMcpSession(sessionId) {
    const existing = mcpSessions.get(sessionId)
    if (!existing) return
    existing.lastActiveAt = Date.now()
    await persistSessions()
  }

  function sessionsSummary() {
    return {
      activeSessionId,
      activeSession: activeSessionId ? getMcpSession(activeSessionId) : null,
      sessions: listMcpSessions(),
    }
  }

  async function updateSettings(patch) {
    const next = validateSettings(patch, settings)
    settings = next
    await enqueue(() => atomicWriteJson(settingsPath, settings))
    return getSettings()
  }

  function getSettings() {
    return {
      ...settings,
      groups: { ...settings.groups },
      passthroughAllow: [...settings.passthroughAllow],
    }
  }

  function authSummary() {
    const now = Date.now()
    pruneTokens(now)
    const activeTokens = tokens.filter(t => t.accessExpiresAt > now)
    return {
      clientCount: clients.length,
      tokenCount: activeTokens.length,
      pairing: pairingStatus(),
    }
  }

  function recordAudit(entry) {
    auditLog.unshift({
      id: randomBytes(6).toString('hex'),
      at: Date.now(),
      tool: String(entry.tool ?? ''),
      ok: Boolean(entry.ok),
      durationMs: Math.max(0, Math.round(Number(entry.durationMs) || 0)),
      summary: String(entry.summary ?? '').slice(0, 240),
      error: entry.error ? String(entry.error).slice(0, 240) : undefined,
    })
    if (auditLog.length > MAX_AUDIT_ENTRIES) auditLog.length = MAX_AUDIT_ENTRIES
  }

  return {
    getSettings,
    updateSettings,
    generatePairingCode,
    pairingStatus,
    consumePairingCode,
    issueCsrfToken,
    consumeCsrfToken,
    registerClient,
    getClient,
    createAuthCode,
    consumeAuthCode,
    issueTokenPair,
    refreshTokenPair,
    verifyAccessToken,
    revokeAll,
    authSummary,
    isMcpSession,
    getMcpSession,
    listMcpSessions,
    getActiveSessionId,
    claimMcpSession,
    releaseActiveSession,
    touchMcpSession,
    sessionsSummary,
    recordAudit,
    getAuditLog: () => auditLog.map(item => ({ ...item })),
    clearAudit: () => { auditLog.length = 0 },
    settled: () => writeQueue,
  }
}
