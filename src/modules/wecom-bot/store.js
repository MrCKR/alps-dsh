import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ACCESS_MODES,
  DEFAULT_SETTINGS,
  DELIVERY_MODES,
  MAX_ACTIVITY_ENTRIES,
  PERMISSIONS,
  maskSecret,
  normalizeAllowedUsers,
  normalizeBotId,
  normalizeCwd,
  normalizeWelcomeText,
  normalizeWsUrl,
} from './contract.js'

const MAX_BINDINGS = 100

export function validateWecomBotSettings(raw, current = DEFAULT_SETTINGS) {
  const merged = { ...current, ...(raw && typeof raw === 'object' ? raw : {}) }
  const permission = PERMISSIONS.includes(merged.permission) ? merged.permission : DEFAULT_SETTINGS.permission
  const guestPermission = PERMISSIONS.includes(merged.guestPermission)
    ? merged.guestPermission
    : DEFAULT_SETTINGS.guestPermission
  const deliveryMode = DELIVERY_MODES.includes(merged.deliveryMode) ? merged.deliveryMode : DEFAULT_SETTINGS.deliveryMode
  const accessMode = ACCESS_MODES.includes(merged.accessMode) ? merged.accessMode : DEFAULT_SETTINGS.accessMode
  const ownerUserId = typeof merged.ownerUserId === 'string' ? merged.ownerUserId.trim().slice(0, 128) : ''
  return {
    botId: normalizeBotId(merged.botId),
    wsUrl: normalizeWsUrl(merged.wsUrl),
    defaultCwd: normalizeCwd(merged.defaultCwd),
    permission,
    guestPermission,
    deliveryMode,
    accessMode,
    ownerUserId,
    allowedUsers: normalizeAllowedUsers(merged.allowedUsers),
    welcomeText: normalizeWelcomeText(merged.welcomeText),
    showToolProgress: typeof merged.showToolProgress === 'boolean' ? merged.showToolProgress : DEFAULT_SETTINGS.showToolProgress,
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

export function openWecomBotStore(profileDir) {
  const filePath = join(profileDir, 'alps-dsh-wecom-bot.json')
  const inboxDir = join(profileDir, 'alps-dsh-wecom-inbox')

  let settings = { ...DEFAULT_SETTINGS }
  let secret = ''
  let bindings = new Map()
  const activity = []
  let writeQueue = Promise.resolve()

  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      settings = validateWecomBotSettings(parsed.settings, DEFAULT_SETTINGS)
      if (typeof parsed.secret === 'string') secret = parsed.secret.trim()
      if (Array.isArray(parsed.bindings)) {
        for (const item of parsed.bindings) {
          if (item?.chatKey && item?.sessionId) {
            bindings.set(String(item.chatKey), {
              chatKey: String(item.chatKey),
              chatType: item.chatType === 'group' ? 'group' : 'single',
              chatTargetId: String(item.chatTargetId || ''),
              lastUserId: String(item.lastUserId || ''),
              sessionId: String(item.sessionId),
              cwd: String(item.cwd || ''),
              title: String(item.title || ''),
              updatedAt: Number(item.updatedAt) || Date.now(),
              messageCount: Number(item.messageCount) || 0,
            })
          }
        }
      }
    }
  } catch {
    // Missing or unreadable file starts with clean defaults.
  }

  function snapshotToDisk() {
    const sortedBindings = [...bindings.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, MAX_BINDINGS)
    bindings = new Map(sortedBindings.map(item => [item.chatKey, item]))
    return {
      version: 1,
      settings,
      secret,
      bindings: sortedBindings,
    }
  }

  function persist() {
    const data = snapshotToDisk()
    const next = writeQueue.then(() => atomicWriteJson(filePath, data))
    writeQueue = next.catch(() => {})
    return next
  }

  function recordActivity(kind, summary) {
    activity.unshift({
      time: Date.now(),
      kind: String(kind),
      summary: String(summary).slice(0, 300),
    })
    if (activity.length > MAX_ACTIVITY_ENTRIES) activity.length = MAX_ACTIVITY_ENTRIES
  }

  function getSettings() {
    return { ...settings, allowedUsers: [...settings.allowedUsers] }
  }

  function getPublicSettings() {
    return {
      ...getSettings(),
      hasSecret: Boolean(secret),
      secretHint: maskSecret(secret),
    }
  }

  function getCredentials() {
    return {
      botId: settings.botId,
      secret,
      wsUrl: settings.wsUrl,
    }
  }

  async function updateSettings(patch, { secret: nextSecret, clearSecret = false } = {}) {
    const next = validateWecomBotSettings(patch, settings)
    let updatedSecret = secret
    if (clearSecret) {
      updatedSecret = ''
    } else if (typeof nextSecret === 'string' && nextSecret.trim()) {
      const trimmed = nextSecret.trim()
      if (trimmed.length > 256 || /[\s\0]/.test(trimmed)) {
        throw new Error('Secret 格式无效（不能包含空白字符）。')
      }
      updatedSecret = trimmed
    }
    settings = next
    secret = updatedSecret
    await persist()
    return getPublicSettings()
  }

  function checkSenderAccess(userId) {
    const uid = typeof userId === 'string' ? userId.trim() : ''
    if (!uid) return { allowed: false, isOwner: false, autoBoundOwner: false, reason: '无法识别发送者身份。' }
    if (settings.accessMode === 'all') {
      const isOwner = Boolean(settings.ownerUserId) && uid === settings.ownerUserId
      return { allowed: true, isOwner, autoBoundOwner: false }
    }
    if (settings.accessMode === 'owner') {
      if (!settings.ownerUserId) {
        settings = { ...settings, ownerUserId: uid }
        recordActivity('auth', '首次收到消息，已自动绑定管理员账号')
        void persist()
        return { allowed: true, isOwner: true, autoBoundOwner: true }
      }
      if (uid === settings.ownerUserId) {
        return { allowed: true, isOwner: true, autoBoundOwner: false }
      }
      if (settings.allowedUsers.includes(uid)) {
        return { allowed: true, isOwner: false, autoBoundOwner: false }
      }
      return { allowed: false, isOwner: false, autoBoundOwner: false, reason: '当前机器人仅限管理员或白名单成员使用。' }
    }
    if (Boolean(settings.ownerUserId) && uid === settings.ownerUserId) {
      return { allowed: true, isOwner: true, autoBoundOwner: false }
    }
    if (settings.allowedUsers.includes(uid)) {
      return { allowed: true, isOwner: false, autoBoundOwner: false }
    }
    return { allowed: false, isOwner: false, autoBoundOwner: false, reason: '您不在该机器人的允许访问名单中。' }
  }

  async function resetOwner() {
    settings = { ...settings, ownerUserId: '' }
    recordActivity('auth', '已重置管理员绑定，下一位发消息者将自动绑定为管理员')
    await persist()
  }

  function getBinding(chatKey) {
    const hit = bindings.get(chatKey)
    return hit ? { ...hit } : null
  }

  function listBindings() {
    return [...bindings.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  }

  async function setBinding(chatKey, record) {
    const existing = bindings.get(chatKey)
    const entry = {
      chatKey,
      chatType: record.chatType === 'group' ? 'group' : (existing?.chatType ?? 'single'),
      chatTargetId: String(record.chatTargetId ?? existing?.chatTargetId ?? ''),
      lastUserId: String(record.lastUserId ?? existing?.lastUserId ?? ''),
      sessionId: String(record.sessionId),
      cwd: String(record.cwd ?? existing?.cwd ?? ''),
      title: String(record.title ?? existing?.title ?? ''),
      updatedAt: Number(record.updatedAt) || Date.now(),
      messageCount: Number(record.messageCount ?? existing?.messageCount ?? 0),
    }
    bindings.set(chatKey, entry)
    await persist()
    return { ...entry }
  }

  async function touchBinding(chatKey, { lastUserId, title } = {}) {
    const existing = bindings.get(chatKey)
    if (!existing) return null
    const updated = {
      ...existing,
      ...(lastUserId ? { lastUserId: String(lastUserId) } : {}),
      ...(title ? { title: String(title) } : {}),
      updatedAt: Date.now(),
      messageCount: (existing.messageCount || 0) + 1,
    }
    bindings.set(chatKey, updated)
    await persist()
    return { ...updated }
  }

  async function removeBinding(chatKey) {
    const deleted = bindings.delete(chatKey)
    if (deleted) await persist()
    return deleted
  }

  async function clearBindings() {
    bindings.clear()
    await persist()
  }

  return {
    filePath,
    inboxDir,
    getSettings,
    getPublicSettings,
    getCredentials,
    updateSettings,
    checkSenderAccess,
    resetOwner,
    getBinding,
    listBindings,
    setBinding,
    touchBinding,
    removeBinding,
    clearBindings,
    recordActivity,
    getActivity: () => [...activity],
    clearActivity: () => { activity.length = 0 },
    settled: () => writeQueue,
  }
}
