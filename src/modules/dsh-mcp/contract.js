export const MANAGEMENT_ROUTE = '/api/alps-dsh/dsh-mcp'
export const DEFAULT_PORT = 17870
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05'])
export const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
export const MCP_SCOPE = 'mcp:tools'
export const MAX_AUDIT_ENTRIES = 40
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024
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

export const DEFAULT_SETTINGS = Object.freeze({
  port: DEFAULT_PORT,
  publicUrl: '',
  groups: DEFAULT_GROUPS,
  allowedRoots: Object.freeze([]),
  passthroughAllow: Object.freeze([]),
  tunnelEnabled: false,
  tunnelName: '',
  tunnelBin: 'cloudflared',
})

// Tools that must never be exposed over a remote MCP bridge (recursive or host-UI-only).
export const BLOCKED_NATIVE_TOOLS = new Set([
  'run_code',
  'tool_search',
  'defer_execute_tool',
  'ask_user_question',
  'cua_run_code',
])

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

export function validatePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('端口号必须在 1024 到 65535 之间。')
  }
  return port
}
