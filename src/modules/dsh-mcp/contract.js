export const MANAGEMENT_ROUTE = '/api/alps-dsh/dsh-mcp'
export const DEFAULT_PORT = 17870
export const DEFAULT_INSTANCE_NAME = '本机 DSH'
export const DEFAULT_ENDPOINT_PATH = ''
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05'])
export const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
export const MCP_SCOPE = 'mcp:tools'
export const MAX_AUDIT_ENTRIES = 40
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024
export const PAIRING_TTL_MS = 10 * 60 * 1000
export const AUTH_CODE_TTL_MS = 2 * 60 * 1000
export const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60
export const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60

export const TOOL_GROUPS = Object.freeze([
  'sessions',
  'filesRead',
  'filesWrite',
  'commands',
  'passthrough',
])

export const DEFAULT_GROUPS = Object.freeze({
  sessions: true,
  filesRead: true,
  filesWrite: false,
  commands: false,
  passthrough: true,
})

export const TUNNEL_MODES = Object.freeze(['none', 'named', 'quick'])

export const DEFAULT_SETTINGS = Object.freeze({
  instanceName: DEFAULT_INSTANCE_NAME,
  endpointPath: DEFAULT_ENDPOINT_PATH,
  customInstructions: '',
  port: DEFAULT_PORT,
  publicUrl: '',
  groups: DEFAULT_GROUPS,
  passthroughAllow: Object.freeze([]),
  tunnelMode: 'none',
  tunnelEnabled: false,
  tunnelName: '',
  tunnelBin: 'cloudflared',
})

export const COLLABORATION_SESSION_TOOLS = Object.freeze([
  'session_list',
  'session_create',
  'session_send_message',
  'session_wait',
  'session_configure',
  'session_move',
  'session_archive',
  'session_unarchive',
])
export const QUERY_SESSION_TOOLS = Object.freeze([
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
])
export const NATIVE_SESSION_TOOLS = Object.freeze([
  ...COLLABORATION_SESSION_TOOLS,
  ...QUERY_SESSION_TOOLS,
])
export const NATIVE_READ_TOOLS = Object.freeze(['read', 'grep', 'glob'])
export const NATIVE_WRITE_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])
export const NATIVE_COMMAND_TOOLS = Object.freeze(['pwsh', 'job_list', 'job_output', 'job_kill'])
export const CORE_NATIVE_TOOL_SET = new Set([
  ...NATIVE_SESSION_TOOLS,
  ...NATIVE_READ_TOOLS,
  ...NATIVE_WRITE_TOOLS,
  ...NATIVE_COMMAND_TOOLS,
])

// Tools that must never be exposed over a remote MCP bridge (recursive or host-UI-only).
export const BLOCKED_NATIVE_TOOLS = new Set([
  'run_code',
  'tool_search',
  'defer_execute_tool',
  'ask_user_question',
  'cua_run_code',
])

export function normalizeInstanceName(value) {
  if (typeof value !== 'string') return DEFAULT_INSTANCE_NAME
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_INSTANCE_NAME
  if (trimmed.includes('\0') || trimmed.length > 64) {
    throw new Error('实例名称不能超过 64 个字符。')
  }
  return trimmed
}

export function normalizeEndpointPath(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    if (allowEmpty) return ''
    throw new Error('请填写路径后缀（例如 office 或 /office），默认不设固定后缀。')
  }
  const raw = value.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '')
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  if (withSlash === '/' || withSlash.length > 96 || !/^\/[a-zA-Z0-9._~/-]+$/.test(withSlash) || withSlash.includes('..')) {
    throw new Error('路径后缀只能包含字母、数字、点、下划线、连字符和斜杠，如 /office 或 /home。')
  }
  const lower = withSlash.toLowerCase()
  if (lower === '/health' || lower.startsWith('/oauth') || lower.startsWith('/.well-known')) {
    throw new Error('路径后缀不能使用保留路径（/health、/oauth、/.well-known）。')
  }
  return withSlash
}

export function normalizeCustomInstructions(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.includes('\0') || trimmed.length > 1000) {
    throw new Error('自定义说明不能超过 1000 个字符。')
  }
  return trimmed
}

export function normalizePublicUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('公网地址格式无效，请填写完整的 https:// 域名。')
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new Error('公网地址必须使用 https://（仅本机调试允许 http://localhost）。')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('公网地址不能包含认证信息、查询参数或锚点。')
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

export function normalizeTunnelMode(value, legacyEnabled = false) {
  if (typeof value === 'string' && TUNNEL_MODES.includes(value)) return value
  return legacyEnabled ? 'named' : 'none'
}

export function normalizeHostname(value) {
  if (typeof value !== 'string') throw new Error('请填写要绑定的域名，例如 dsh-mcp.example.com。')
  let host = value.trim()
  if (/^https?:\/\//i.test(host)) {
    try { host = new URL(host).hostname } catch { throw new Error('域名格式无效。') }
  }
  host = host.replace(/\/.*$/, '').replace(/\.$/, '').toLowerCase()
  if (!host || host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new Error('域名格式无效，请填写完整子域名（如 dsh-mcp.example.com）。')
  }
  return host
}

export function validatePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('端口号必须在 1024 到 65535 之间。')
  }
  return port
}
