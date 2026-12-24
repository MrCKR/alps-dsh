export const MANAGEMENT_ROUTE = '/api/alps-dsh/wecom-bot'
export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'

export const PERMISSIONS = Object.freeze(['default', 'read-only', 'workspace-write', 'danger-full-access'])
export const DELIVERY_MODES = Object.freeze(['steer', 'queue'])
export const ACCESS_MODES = Object.freeze(['owner', 'allowlist', 'all'])

export const MAX_WECOM_STREAM_BYTES = 19000
export const MAX_ACTIVITY_ENTRIES = 30

export const DEFAULT_SETTINGS = Object.freeze({
  botId: '',
  wsUrl: DEFAULT_WS_URL,
  defaultCwd: '',
  permission: 'default',
  guestPermission: 'read-only',
  deliveryMode: 'steer',
  accessMode: 'owner',
  ownerUserId: '',
  allowedUsers: [],
  welcomeText: '已连接本地 DSH 智能助手。直接发消息即可对话，发送 /help 查看命令。',
  showToolProgress: true,
})

export function normalizeBotId(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 128 || /[\s\0]/.test(trimmed)) {
    throw new Error('Bot ID 格式无效（不能包含空白字符）。')
  }
  return trimmed
}

export function normalizeWsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_WS_URL
  const trimmed = value.trim()
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('长连接地址必须是有效的 ws:// 或 wss:// URL。')
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error('长连接地址协议必须是 wss:// 或 ws://。')
  }
  return parsed.toString().replace(/\/$/, '') === `${parsed.protocol}//${parsed.host}`
    ? `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}`
    : trimmed
}

export function normalizeAllowedUsers(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,;，；\s]+/)
      : []
  const seen = new Set()
  const result = []
  for (const item of rawList) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= 200) break
  }
  return result
}

export function normalizeCwd(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.includes('\0') || trimmed.length > 520) {
    throw new Error('默认工作区路径无效。')
  }
  return trimmed
}

export function normalizeWelcomeText(value) {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.welcomeText
  const trimmed = value.trim()
  return trimmed.slice(0, 1000)
}

export function maskSecret(secret) {
  if (typeof secret !== 'string' || !secret) return ''
  if (secret.length <= 6) return '••••••'
  return `••••••${secret.slice(-4)}`
}

export function truncateUtf8(text, maxBytes = MAX_WECOM_STREAM_BYTES, suffix = '\n\n…(内容过长已截断)') {
  const str = String(text ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const useSuffix = maxBytes > suffixBytes
  const budget = useSuffix ? maxBytes - suffixBytes : Math.max(0, maxBytes)
  let bytes = 0
  let out = ''
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > budget) break
    out += ch
    bytes += chBytes
  }
  return useSuffix ? out + suffix : out
}

export function splitUtf8Chunks(text, maxBytes = MAX_WECOM_STREAM_BYTES) {
  const str = String(text ?? '')
  if (!str) return ['']
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return [str]
  const chunks = []
  let current = ''
  let currentBytes = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (current && currentBytes + chBytes > maxBytes) {
      chunks.push(current)
      current = ch
      currentBytes = chBytes
    } else {
      current += ch
      currentBytes += chBytes
    }
  }
  if (current) chunks.push(current)
  return chunks
}
