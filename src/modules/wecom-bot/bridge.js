import { randomBytes } from 'node:crypto'
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { MAX_WECOM_STREAM_BYTES, splitUtf8Chunks, truncateUtf8 } from './contract.js'
import { detectVideoExtension, downloadAndDecryptMedia, generateReqId } from './ws-client.js'

const STREAM_THROTTLE_MS = 600
const STREAM_KEEPALIVE_MS = 15000
const MAX_SEEN_MSG_IDS = 500
const DEFAULT_COALESCE_TEXT_MS = 350
const DEFAULT_COALESCE_MEDIA_MS = 1200
const DEFAULT_COALESCE_MAX_MS = 4000

function isMediaOnlyMessage(body) {
  return body?.msgtype === 'video' || body?.msgtype === 'image' || body?.msgtype === 'file'
}

export function defaultFallbackCwd() {
  return join(tmpdir(), 'dsh')
}

export function getService(ctx, key) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const found = ctx.get(key)
      if (found !== undefined) return found
    } catch {}
  }
  return ctx[key]
}

function normalizePathKey(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const trimmed = value.trim().replace(/[\\/]+$/, '') || value.trim()
  return process.platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed
}

function samePath(a, b) {
  if (!a || !b) return false
  return a === b || normalizePathKey(a) === normalizePathKey(b)
}

function sanitizeFilename(name, fallback = 'attachment.bin') {
  const base = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_').slice(0, 120)
  return base || fallback
}

function extensionForMediaType(mediaType) {
  switch (mediaType) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/gif': return '.gif'
    case 'image/webp': return '.webp'
    default: return '.bin'
  }
}

export function stripGroupLeadingMention(text, chatType) {
  const raw = String(text ?? '')
  if (chatType !== 'group') return raw.trim()
  // WeCom inserts ASCII space or \u2005 (Four-Per-Em Space) after @nickname, or nothing when bare @bot is sent.
  return raw.replace(/^(?:[\s\u2005]*@[^\s\u2005]+(?:[\s\u2005]+|$))+/u, '').trim()
}

function isBareGroupMention(body, chatType) {
  if (chatType !== 'group' || body?.msgtype !== 'text') return false
  const raw = String(body.text?.content ?? '').trim()
  return raw.startsWith('@') && stripGroupLeadingMention(raw, 'group') === ''
}

function extractAssistantText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const texts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text.trim())
    }
  }
  return texts.join('\n\n')
}

export function listAvailableWorkspaces(ctx) {
  const registry = getService(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') return []
  return registry.list()
    .filter(ws => ws && typeof ws.path === 'string' && ws.path.trim())
    .map(ws => ({
      id: ws.id,
      path: ws.path,
      title: ws.title || ws.name || ws.path,
    }))
}

export function createWecomBridge({
  ctx,
  store,
  wsClient,
  downloadMedia = downloadAndDecryptMedia,
  logger,
  coalesceTextMs = DEFAULT_COALESCE_TEXT_MS,
  coalesceMediaMs = DEFAULT_COALESCE_MEDIA_MS,
  coalesceMaxMs = DEFAULT_COALESCE_MAX_MS,
}) {
  const seenMsgIds = new Set()
  const trackersBySession = new Map()
  const pendingBatches = new Map()
  const chatQueues = new Map()
  const disposers = new Set()
  const inflight = new Set()
  let lifetime = new AbortController()
  let disposed = false

  function trackTask(promise) {
    inflight.add(promise)
    promise.finally(() => inflight.delete(promise))
    return promise
  }

  function runChatSerial(chatKey, fn) {
    const prev = chatQueues.get(chatKey) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => { if (chatQueues.get(chatKey) === tail) chatQueues.delete(chatKey) },
      () => { if (chatQueues.get(chatKey) === tail) chatQueues.delete(chatKey) },
    )
    chatQueues.set(chatKey, tail)
    return next
  }

  function cancelPendingBatchesForChat(chatKey, notice = '') {
    let cancelled = 0
    for (const [batchKey, batch] of [...pendingBatches.entries()]) {
      if (batch.chatInfo.chatKey !== chatKey) continue
      cancelled++
      batch.flushed = true
      if (batch.timer) {
        clearTimeout(batch.timer)
        batch.timer = null
      }
      pendingBatches.delete(batchKey)
      const lastItem = batch.items[batch.items.length - 1]
      if (notice && lastItem && !disposed) {
        void lastItem.openPromise
          .then(() => deliverFinalMarkdown(lastItem.frame, lastItem.streamId, batch.chatInfo.chatTargetId, notice))
          .catch(() => {})
      }
      batch.resolveDone()
    }
    return cancelled
  }

  function rememberMsgId(msgId) {
    if (!msgId) return false
    if (seenMsgIds.has(msgId)) return true
    seenMsgIds.add(msgId)
    if (seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldest = seenMsgIds.values().next().value
      if (oldest !== undefined) seenMsgIds.delete(oldest)
    }
    return false
  }

  async function deliverFinalMarkdown(frame, streamId, chatTargetId, markdownText) {
    const chunks = splitUtf8Chunks(markdownText || '✅ 已完成。', MAX_WECOM_STREAM_BYTES)
    const first = chunks[0] || '✅ 已完成。'
    let firstDelivered = false
    if (frame?.headers?.req_id && streamId) {
      try {
        await wsClient.replyStream(frame, streamId, first, true)
        firstDelivered = true
      } catch (err) {
        logger?.warn?.(`[wecom-bot] replyStream finish failed, falling back to sendMarkdown: ${err.message}`)
      }
    }
    if (!firstDelivered && chatTargetId) {
      await wsClient.sendMarkdown(chatTargetId, first)
    }
    for (let i = 1; i < chunks.length; i++) {
      if (chatTargetId) {
        await wsClient.sendMarkdown(chatTargetId, chunks[i])
      }
    }
  }

  async function replyImmediate(frame, chatTargetId, markdownText) {
    const streamId = generateReqId('stream')
    await deliverFinalMarkdown(frame, streamId, chatTargetId, markdownText)
  }

  function createTurnTracker({ requestId, sessionId, chatKey, chatTargetId, frame, streamId }) {
    const tracker = {
      requestId,
      sessionId,
      chatKey,
      chatTargetId,
      frame,
      streamId,
      turn: null,
      claimed: false,
      done: false,
      committedSteps: [],
      liveDelta: '',
      activeTools: new Map(),
      waitingApproval: false,
      flushTimer: null,
      keepaliveTimer: null,
      lastSentText: '',
      lastFlushAt: 0,

      composeProgress() {
        const parts = [...this.committedSteps.filter(Boolean)]
        if (this.liveDelta.trim()) parts.push(this.liveDelta.trim())
        let body = parts.join('\n\n')
        const showTools = store.getSettings().showToolProgress
        if (this.waitingApproval) {
          body = body
            ? `${body}\n\n> ⚠️ 正在等待电脑端 DSH 审批或确认…`
            : '⚠️ 正在等待电脑端 DSH 审批或问题确认，请在 DSH 窗口查看…'
        } else if (showTools && this.activeTools.size > 0) {
          const names = [...new Set(this.activeTools.values())].slice(0, 4).map(n => `\`${n}\``).join('、')
          body = body
            ? `${body}\n\n> 🔧 正在执行工具：${names}…`
            : `🔧 正在执行工具：${names}…`
        } else if (!body) {
          body = '⏳ 正在思考…'
        }
        return truncateUtf8(body, MAX_WECOM_STREAM_BYTES)
      },

      flushNow(forceKeepalive = false) {
        if (this.done || disposed) return
        if (this.flushTimer) {
          clearTimeout(this.flushTimer)
          this.flushTimer = null
        }
        const content = this.composeProgress()
        if (!forceKeepalive && content === this.lastSentText) return
        this.lastSentText = content
        this.lastFlushAt = Date.now()
        void wsClient.replyStreamNonBlocking(this.frame, this.streamId, content, false).catch(() => {})
      },

      scheduleFlush() {
        if (this.done || disposed || this.flushTimer) return
        const elapsed = Date.now() - this.lastFlushAt
        if (elapsed >= STREAM_THROTTLE_MS) {
          this.flushNow()
          return
        }
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null
          this.flushNow()
        }, STREAM_THROTTLE_MS - elapsed)
        this.flushTimer.unref?.()
      },

      supersede(newFrame, newStreamId) {
        const oldFrame = this.frame
        const oldStreamId = this.streamId
        const snapshotText = this.composeProgress()
        const handoffNote = snapshotText && snapshotText !== '⏳ 正在思考…'
          ? truncateUtf8(`${snapshotText}\n\n*(↳ 已收到补充消息，结果将在最新回复中继续输出)*`, MAX_WECOM_STREAM_BYTES)
          : '↳ 已合并您的补充消息，正在下方最新回复中继续处理…'
        void wsClient.replyStream(oldFrame, oldStreamId, handoffNote, true).catch(() => {})
        this.frame = newFrame
        this.streamId = newStreamId
        this.lastSentText = ''
        this.flushNow(true)
      },

      cleanupTimers() {
        if (this.flushTimer) {
          clearTimeout(this.flushTimer)
          this.flushTimer = null
        }
        if (this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer)
          this.keepaliveTimer = null
        }
      },

      async finish(reason) {
        if (this.done) return
        this.done = true
        this.cleanupTimers()
        removeTracker(this)
        if (disposed) return

        const base = this.committedSteps.filter(Boolean).join('\n\n').trim() || this.liveDelta.trim()
        const kind = reason?.kind || 'completed'
        let finalText = base
        if (kind === 'aborted') {
          finalText = base ? `${base}\n\n*(⏹️ 已停止)*` : '⏹️ 已停止当前任务。'
        } else if (kind === 'interrupted') {
          finalText = base ? `${base}\n\n*(⚡ 任务已中断)*` : '⚡ 任务已中断。'
        } else if (kind === 'blocked') {
          const note = '⚠️ 会话已暂停：等待电脑端 DSH 审批或交互确认。'
          finalText = base ? `${base}\n\n${note}` : note
        } else if (kind === 'error') {
          const errMsg = reason?.error?.message || '未知模型或运行时错误'
          finalText = base ? `${base}\n\n❌ 执行出错：${errMsg}` : `❌ 执行出错：${errMsg}`
        } else if (kind === 'max-tokens') {
          finalText = base ? `${base}\n\n*(⚠️ 已达到单轮最大输出长度)*` : '⚠️ 已达到单轮最大输出长度。'
        } else if (!finalText) {
          finalText = '✅ 已完成。'
        }

        store.recordActivity('reply', `已回复 ${this.chatKey}（${kind}）`)
        try {
          await deliverFinalMarkdown(this.frame, this.streamId, this.chatTargetId, finalText)
        } catch (err) {
          logger?.warn?.(`[wecom-bot] Failed to deliver final reply for ${this.chatKey}: ${err.message}`)
        }
      },
    }

    tracker.keepaliveTimer = setInterval(() => {
      if (tracker.done || disposed) return
      if (Date.now() - tracker.lastFlushAt >= STREAM_KEEPALIVE_MS - 1000) {
        tracker.flushNow(true)
      }
    }, STREAM_KEEPALIVE_MS)
    tracker.keepaliveTimer.unref?.()

    let list = trackersBySession.get(sessionId)
    if (!list) {
      list = []
      trackersBySession.set(sessionId, list)
    }
    list.push(tracker)
    return tracker
  }

  function removeTracker(tracker) {
    tracker.cleanupTimers()
    const list = trackersBySession.get(tracker.sessionId)
    if (!list) return
    const idx = list.indexOf(tracker)
    if (idx !== -1) list.splice(idx, 1)
    if (list.length === 0) trackersBySession.delete(tracker.sessionId)
  }

  function findRunningTracker(sessionId, turn) {
    const list = trackersBySession.get(sessionId)
    if (!list || !list.length) return null
    if (typeof turn === 'number') {
      const exact = list.find(t => !t.done && t.turn === turn)
      if (exact) return exact
    }
    return list.find(t => !t.done && t.claimed) ?? list.find(t => !t.done) ?? null
  }

  function onSessionEvent(session, event) {
    if (disposed || !session?.id || !event?.type) return
    const list = trackersBySession.get(session.id)
    if (!list || !list.length) return

    if (event.type === 'user/message') {
      const rpcId = event.data?.source?.rpcId
      const matched = rpcId
        ? list.find(t => !t.done && t.requestId === rpcId)
        : list.find(t => !t.done && !t.claimed)
      if (matched) {
        matched.claimed = true
        const lastTurn = getService(ctx, 'agents')?.turnBoundaryOf?.(session)?.lastTurn
        if (typeof lastTurn === 'number') matched.turn = lastTurn
      }
      return
    }

    if (event.type === 'turn/start') {
      const turn = event.data?.turn
      const target = list.find(t => !t.done && (t.turn === turn || t.turn === null))
      if (target) {
        target.turn = turn ?? target.turn
        target.claimed = true
      }
      return
    }

    if (event.type === 'tool/call') {
      const tracker = findRunningTracker(session.id, event.data?.turn)
      if (!tracker) return
      const toolName = String(event.data?.name || 'tool')
      if (event.data?.callId) tracker.activeTools.set(event.data.callId, toolName)
      if (toolName === 'ask_user_question' || toolName === 'exit_plan_mode') {
        tracker.waitingApproval = true
      }
      tracker.scheduleFlush()
      return
    }

    if (event.type === 'tool/result') {
      const tracker = findRunningTracker(session.id, event.data?.turn)
      if (!tracker) return
      const callId = event.data?.message?.source?.callId ?? event.data?.message?.toolCallId
      if (callId) tracker.activeTools.delete(callId)
      tracker.waitingApproval = false
      tracker.scheduleFlush()
      return
    }

    if (event.type === 'approval/asked') {
      const tracker = findRunningTracker(session.id, undefined)
      if (!tracker) return
      tracker.waitingApproval = true
      tracker.flushNow()
      return
    }

    if (event.type === 'approval/decided') {
      const tracker = findRunningTracker(session.id, undefined)
      if (!tracker) return
      tracker.waitingApproval = false
      tracker.scheduleFlush()
      return
    }

    if (event.type === 'assistant/message') {
      const tracker = findRunningTracker(session.id, event.data?.turn)
      if (!tracker) return
      const stepText = extractAssistantText(event.data?.message)
      tracker.liveDelta = ''
      if (stepText) {
        tracker.committedSteps.push(stepText)
      }
      tracker.scheduleFlush()
      return
    }

    if (event.type === 'turn/end') {
      const tracker = findRunningTracker(session.id, event.data?.turn)
      if (!tracker) return
      trackTask(tracker.finish(event.data?.reason))
    }
  }

  function onAssistantStream(payload) {
    if (disposed) return
    const sessionId = payload?.agent?.id
    const frame = payload?.frame
    if (!sessionId || !frame) return
    const tracker = findRunningTracker(sessionId, frame.turn)
    if (!tracker) return

    if (frame.type === 'start') {
      tracker.liveDelta = ''
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && typeof frame.chunk.text === 'string') {
      tracker.liveDelta += frame.chunk.text
      tracker.scheduleFlush()
      return
    }
    if (frame.type === 'end' && frame.outcome?.kind === 'abandoned') {
      tracker.liveDelta = ''
    }
  }

  async function resolveWorkspaceTarget(preferredCwd) {
    const explicit = String(preferredCwd || store.getSettings().defaultCwd || '').trim()
    const fallbackDir = defaultFallbackCwd()
    const raw = explicit || fallbackDir
    if (!explicit) {
      await mkdir(fallbackDir, { recursive: true })
    }
    const canonical = await realpath(raw).catch(() => raw)
    const registry = getService(ctx, 'workspaceRegistry')
    let matched = registry?.list?.()?.find?.(ws => samePath(ws.path, raw) || samePath(ws.path, canonical))
    if (!matched && isAbsolute(canonical) && typeof registry?.create === 'function') {
      try {
        const info = await stat(canonical)
        if (info.isDirectory()) {
          matched = await registry.create(canonical)
        }
      } catch {}
    }
    return {
      workspace: matched || null,
      cwd: matched?.path || canonical,
    }
  }

  function resolveDesiredPermission(isOwner = true) {
    const settings = store.getSettings()
    return isOwner
      ? (settings.permission || 'default')
      : (settings.guestPermission || 'read-only')
  }

  function applySessionPermission(session, { isOwner = true } = {}) {
    const desired = resolveDesiredPermission(isOwner)
    const presets = getService(ctx, 'permissionPresets')
    if (!presets || !session) return desired
    const targetName = desired === 'default' ? presets.defaultPreset : desired
    if (!targetName || targetName === 'auto' || targetName === 'custom') return targetName
    try {
      if (presets.current?.(session) !== targetName) {
        presets.set?.(session, targetName)
      }
    } catch (err) {
      if (!isOwner) {
        throw new Error(`无法为非管理员会话启用权限预设 (${targetName})：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!isOwner && typeof presets.current === 'function' && typeof presets.set === 'function') {
      const actual = presets.current(session)
      if (actual !== targetName) {
        throw new Error(`非管理员会话权限校验未通过（期望 ${targetName}，实际 ${actual}）`)
      }
    }
    return targetName
  }

  async function ensureChatSession(chatInfo, { forceNew = false, customCwd = '', useDefaultCwd = false } = {}) {
    const controller = getService(ctx, 'sessionController')
    if (!controller) throw new Error('DSH sessionController 服务尚未就绪。')
    const registry = getService(ctx, 'workspaceRegistry')
    const archivedIds = new Set(registry?.archivedSessionIds ?? [])
    const isOwner = chatInfo.isOwner !== false

    const existing = store.getBinding(chatInfo.chatKey)
    if (!forceNew && existing?.sessionId && !archivedIds.has(existing.sessionId)) {
      const resolved = await controller.resolveAgent(existing.sessionId).catch(() => null)
      if (resolved?.agent) {
        if (!isOwner || resolved.agent.status === 'idle') {
          applySessionPermission(resolved.agent.session, { isOwner })
        }
        return {
          sessionId: existing.sessionId,
          agent: resolved.agent,
          cwd: existing.cwd || resolved.agent.session?.header?.cwd || '',
          title: existing.title || '',
          created: false,
        }
      }
    }

    const preferredCwd = (!isOwner || useDefaultCwd) ? '' : (customCwd || existing?.cwd || '')
    const { workspace, cwd } = await resolveWorkspaceTarget(preferredCwd)
    const created = await controller.create(workspace?.id ? { workspaceId: workspace.id } : { cwd })
    const sessionId = created.sessionId
    const resolved = await controller.resolveAgent(sessionId)
    if (!resolved?.agent) {
      throw new Error(resolved?.error?.message || '无法激活新建的 DSH 会话。')
    }
    applySessionPermission(resolved.agent.session, { isOwner })
    const title = isOwner
      ? (chatInfo.chatType === 'group' ? `[企微群聊] ${chatInfo.userId}` : `[企微] ${chatInfo.userId}`)
      : (chatInfo.chatType === 'group' ? `[企微群聊·访客] ${chatInfo.userId}` : `[企微访客] ${chatInfo.userId}`)
    await controller.rename?.({ sessionId, title }).catch(() => {})
    await store.setBinding(chatInfo.chatKey, {
      chatType: chatInfo.chatType,
      chatTargetId: chatInfo.chatTargetId,
      lastUserId: chatInfo.userId,
      sessionId,
      cwd,
      title,
      updatedAt: Date.now(),
    })
    return { sessionId, agent: resolved.agent, cwd, title, created: true }
  }

  async function saveIncomingMedia(mediaInfo, kind, index = 0) {
    const { url, aeskey } = mediaInfo || {}
    if (!url) return null
    const downloaded = await downloadMedia(url, aeskey)
    const day = new Date().toISOString().slice(0, 10)
    const dir = join(store.inboxDir, day)
    await mkdir(dir, { recursive: true })
    const videoExt = downloaded.videoExt || detectVideoExtension(downloaded.buffer)
    const isVideoKind = kind.includes('video')
    const ext = downloaded.mediaType
      ? extensionForMediaType(downloaded.mediaType)
      : (videoExt || (isVideoKind ? '.mp4' : ''))
    const rawName = downloaded.filename || `${kind}-${Date.now()}-${index + 1}${ext || '.bin'}`
    const safeName = sanitizeFilename(rawName, `${kind}${ext || '.bin'}`)
    const savedPath = join(dir, `${Date.now()}-${randomBytes(3).toString('hex')}-${safeName}`)
    await writeFile(savedPath, downloaded.buffer)

    let imageBlock = null
    if (downloaded.mediaType) {
      const attachments = getService(ctx, 'attachments')
      if (typeof attachments?.saveImage === 'function') {
        try {
          const ref = await attachments.saveImage({
            data: new Uint8Array(downloaded.buffer),
            mediaType: downloaded.mediaType,
            name: safeName,
          })
          if (ref?.attachmentId) {
            imageBlock = { type: 'image', attachment: ref }
          }
        } catch (err) {
          logger?.warn?.(`[wecom-bot] attachments.saveImage fallback to file path: ${err.message}`)
        }
      }
    }

    return {
      savedPath,
      filename: safeName,
      mediaType: downloaded.mediaType,
      bytes: downloaded.buffer.length,
      imageBlock,
    }
  }

  async function extractQuoteParts(quote) {
    const quoteLines = []
    const imageBlocks = []
    let hasMedia = false
    if (!quote || typeof quote !== 'object') {
      return { quoteText: '', imageBlocks, hasMedia }
    }

    if (quote.msgtype === 'text' && quote.text?.content) {
      const text = quote.text.content.trim()
      if (text) quoteLines.push(text)
    } else if (quote.msgtype === 'voice' && quote.voice?.content) {
      const transcript = quote.voice.content.trim()
      if (transcript) quoteLines.push(`[语音转文字] ${transcript}`)
    } else if (quote.msgtype === 'image') {
      if (quote.image?.url) {
        hasMedia = true
        const saved = await saveIncomingMedia(quote.image, 'quoted-image', 0)
        if (saved) {
          if (saved.imageBlock) imageBlocks.push(saved.imageBlock)
          quoteLines.push(`[引用图片: ${saved.filename}，已解密保存至本地路径: ${saved.savedPath}]`)
        }
      } else {
        quoteLines.push('[引用了一张图片]')
      }
    } else if (quote.msgtype === 'file') {
      if (quote.file?.url) {
        hasMedia = true
        const saved = await saveIncomingMedia(quote.file, 'quoted-file', 0)
        if (saved) {
          quoteLines.push(`[引用文件: ${saved.filename} (${saved.bytes} bytes)，已解密保存至本地路径: ${saved.savedPath}]`)
        }
      } else {
        quoteLines.push('[引用了一个文件]')
      }
    } else if (quote.msgtype === 'video') {
      if (quote.video?.url) {
        hasMedia = true
        const saved = await saveIncomingMedia(quote.video, 'quoted-video', 0)
        if (saved) {
          quoteLines.push(`[引用视频: ${saved.filename} (${saved.bytes} bytes)，已解密保存至本地路径: ${saved.savedPath}]`)
        }
      } else {
        quoteLines.push('[引用了一条视频消息（企业微信接口未附带被引用视频的数据，如需分析视频请直接将视频转发给机器人单聊或以文件发送）]')
      }
    } else if (quote.msgtype === 'mixed' && Array.isArray(quote.mixed?.msg_item)) {
      let imgIdx = 0
      for (const item of quote.mixed.msg_item) {
        if (item.msgtype === 'text' && item.text?.content) {
          const piece = item.text.content.trim()
          if (piece) quoteLines.push(piece)
        } else if (item.msgtype === 'image' && item.image?.url) {
          hasMedia = true
          const saved = await saveIncomingMedia(item.image, 'quoted-image', imgIdx++)
          if (saved) {
            if (saved.imageBlock) imageBlocks.push(saved.imageBlock)
            quoteLines.push(`[引用附图 ${imgIdx}: ${saved.savedPath}]`)
          }
        } else if (item.msgtype === 'image') {
          quoteLines.push('[引用附图]')
        }
      }
    } else if (quote.msgtype) {
      quoteLines.push(`[引用了一条 ${quote.msgtype} 消息]`)
    }

    const combined = quoteLines.join('\n').trim()
    return {
      quoteText: combined ? `> 引用消息：\n> ${combined.replace(/\n/g, '\n> ')}` : '',
      imageBlocks,
      hasMedia,
    }
  }

  async function extractMessageParts(body, chatInfoOrType) {
    const chatType = typeof chatInfoOrType === 'string' ? chatInfoOrType : (chatInfoOrType?.chatType || 'single')
    const textSegments = []
    const userSegments = []
    const imageBlocks = []
    let hasMedia = false

    const extractedQuote = await extractQuoteParts(body.quote)
    if (extractedQuote.quoteText) {
      textSegments.push(extractedQuote.quoteText)
    }
    if (extractedQuote.imageBlocks.length) {
      imageBlocks.push(...extractedQuote.imageBlocks)
    }
    if (extractedQuote.hasMedia) {
      hasMedia = true
    }

    if (body.msgtype === 'text') {
      const cleaned = stripGroupLeadingMention(body.text?.content || '', chatType)
      if (cleaned) userSegments.push(cleaned)
    } else if (body.msgtype === 'voice') {
      const transcript = String(body.voice?.content || '').trim()
      userSegments.push(transcript ? `[企业微信语音转文字]\n${transcript}` : '[企业微信收到一段空白语音消息]')
    } else if (body.msgtype === 'image') {
      hasMedia = true
      const saved = await saveIncomingMedia(body.image, 'image', 0)
      if (saved) {
        if (saved.imageBlock) imageBlocks.push(saved.imageBlock)
        userSegments.push(`[企业微信收到图片: ${saved.filename}，本地路径: ${saved.savedPath}]`)
      }
    } else if (body.msgtype === 'file') {
      hasMedia = true
      const saved = await saveIncomingMedia(body.file, 'file', 0)
      if (saved) {
        userSegments.push(`[企业微信收到文件: ${saved.filename} (${saved.bytes} bytes)，已解密保存至本地路径: ${saved.savedPath}]`)
      }
    } else if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
      let imgIdx = 0
      for (const item of body.mixed.msg_item) {
        if (item.msgtype === 'text' && item.text?.content) {
          const piece = imgIdx === 0 && userSegments.length === 0
            ? stripGroupLeadingMention(item.text.content, chatType)
            : item.text.content.trim()
          if (piece) userSegments.push(piece)
        } else if (item.msgtype === 'image' && item.image?.url) {
          hasMedia = true
          const saved = await saveIncomingMedia(item.image, 'image', imgIdx++)
          if (saved) {
            if (saved.imageBlock) imageBlocks.push(saved.imageBlock)
            userSegments.push(`[附图 ${imgIdx}: ${saved.savedPath}]`)
          }
        }
      }
    } else if (body.msgtype === 'video') {
      hasMedia = true
      if (body.video?.url) {
        const saved = await saveIncomingMedia(body.video, 'video', 0)
        if (saved) {
          userSegments.push(`[企业微信收到视频: ${saved.filename} (${saved.bytes} bytes)，已解密保存至本地路径: ${saved.savedPath}。如需分析画面可使用 ffmpeg 或 Python 抽帧查看]`)
        }
      } else {
        userSegments.push('[企业微信收到视频消息，但接口未返回视频下载链接]')
      }
    }

    // If user quoted a message/image/file in group chat and only typed `@机器人` without extra words, supply a natural default instruction.
    if (userSegments.length === 0 && (extractedQuote.quoteText || extractedQuote.imageBlocks.length > 0)) {
      userSegments.push('请查看并分析上述引用的内容。')
    }
    textSegments.push(...userSegments)
    return { textSegments, imageBlocks, hasMedia }
  }

  function combineBatchParts(extractedList, chatInfoOrType) {
    const isOwner = typeof chatInfoOrType === 'object' && chatInfoOrType !== null ? chatInfoOrType.isOwner !== false : true
    const senderId = typeof chatInfoOrType === 'object' && chatInfoOrType !== null ? String(chatInfoOrType.userId || '').trim() : ''
    const textSegments = []
    const imageBlocks = []
    let hasMedia = false

    for (const item of extractedList) {
      if (!item) continue
      if (item.hasMedia) hasMedia = true
      if (item.imageBlocks?.length) imageBlocks.push(...item.imageBlocks)
      if (item.textSegments?.length) textSegments.push(...item.textSegments)
    }

    if (textSegments.length === 0 && imageBlocks.length === 0) {
      return { parts: [], plainText: '', hasMedia: false }
    }

    if (!isOwner) {
      const guestPerm = resolveDesiredPermission(false)
      const boundaryRule = guestPerm === 'read-only'
        ? '当前提问者不是本机管理员，会话已锁定为只读权限（read-only）。请仅提供只读查询、检索分析与问答协助；严禁创建、修改或删除文件，严禁修改系统或插件配置，严禁调用跨会话写/控制工具，也不要使用 sandbox_permissions 申请提权。'
        : `当前提问者不是本机管理员，会话权限已限制为 ${guestPerm}。请严格在该权限范围内协助，严禁修改系统或插件配置，也不要使用 sandbox_permissions 申请提权。`
      textSegments.unshift(`[企业微信访客消息 | 发送者: ${senderId || 'unknown'} | 角色: 非管理员 | 权限预设: ${guestPerm}]\n${boundaryRule}`)
    }

    const combinedText = textSegments.join('\n\n').trim()
    const parts = [
      ...imageBlocks,
      ...(combinedText ? [{ type: 'text', text: combinedText }] : []),
    ]
    return { parts, plainText: combinedText, hasMedia }
  }

  async function tryHandleSlashCommand(rawText, chatInfo, frame) {
    if (!rawText.startsWith('/')) return false
    const match = rawText.match(/^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/)
    if (!match) return false
    const cmd = match[1].toLowerCase()
    const arg = (match[2] || '').trim()
    const isOwner = chatInfo.isOwner !== false

    if (cmd === 'help') {
      const lines = [
        '### DSH 企业微信机器人命令',
        '- `/new`（或 `/reset`）：为当前聊天开启一个新的 DSH 会话',
        '- `/stop`：停止当前正在运行的任务轮次',
        '- `/status`：查看当前绑定的 DSH 会话、模型与状态',
      ]
      if (isOwner) {
        lines.push('- `/cwd`：列出可用工作区；`/cwd <绝对路径>` 切换工作区并新建会话')
      } else {
        lines.push(`- 当前身份：**非管理员访客**（权限预设：\`${resolveDesiredPermission(false)}\`，查看/切换工作区 \`/cwd\` 仅限管理员）`)
      }
      lines.push('- `/help`：显示本帮助说明')
      await replyImmediate(frame, chatInfo.chatTargetId, lines.join('\n'))
      return true
    }

    if (cmd === 'status') {
      const binding = store.getBinding(chatInfo.chatKey)
      const wsSnap = wsClient.snapshot()
      const roleLabel = isOwner ? '管理员' : '非管理员（访客）'
      if (!binding?.sessionId) {
        const lines = [
          '### 当前状态',
          `- **长连接**：${wsSnap.authenticated ? '已连接并认证' : wsSnap.state}`,
          `- **当前身份**：${roleLabel}`,
          `- **权限预设**：\`${resolveDesiredPermission(isOwner)}\``,
          '- **绑定会话**：尚未创建（发送第一条任务消息时自动创建）',
        ]
        if (isOwner) {
          const { cwd } = await resolveWorkspaceTarget('')
          lines.push(`- **默认工作区**：\`${cwd}\``)
        }
        lines.push(`- **投递模式**：\`${store.getSettings().deliveryMode}\``)
        await replyImmediate(frame, chatInfo.chatTargetId, lines.join('\n'))
        return true
      }
      const controller = getService(ctx, 'sessionController')
      const state = await controller?.state?.({ sessionId: binding.sessionId }, lifetime.signal).catch(() => null)
      const liveAgent = getService(ctx, 'agents')?.get?.(binding.sessionId)
      const model = liveAgent?.model?.current?.()
      const preset = liveAgent?.session
        ? getService(ctx, 'permissionPresets')?.current?.(liveAgent.session)
        : resolveDesiredPermission(isOwner)
      const lines = [
        '### 当前会话状态',
        `- **会话标题**：${binding.title || '未命名会话'}`,
        `- **当前身份**：${roleLabel}`,
        `- **运行状态**：${state?.running ? '🟢 正在运行' : '⚪ 空闲'}`,
        ...(state?.pendingInput?.length ? [`- **等待确认**：⚠️ ${state.pendingInput.join(', ')}`] : []),
      ]
      if (isOwner) {
        lines.push(`- **工作区**：\`${binding.cwd || liveAgent?.session?.header?.cwd || '未知'}\``)
      }
      lines.push(`- **权限预设**：\`${preset || resolveDesiredPermission(isOwner)}\``)
      if (model) lines.push(`- **当前模型**：\`${model.provider}/${model.model}\``)
      lines.push(`- **累计消息数**：${binding.messageCount || 0}`)
      await replyImmediate(frame, chatInfo.chatTargetId, lines.join('\n'))
      return true
    }

    if (cmd === 'stop') {
      const cancelledPending = cancelPendingBatchesForChat(chatInfo.chatKey, '⏹️ 已取消待发送消息。')
      const binding = store.getBinding(chatInfo.chatKey)
      const controller = getService(ctx, 'sessionController')
      if (!binding?.sessionId || !controller?.cancel) {
        await replyImmediate(
          frame,
          chatInfo.chatTargetId,
          cancelledPending > 0 ? '⏹️ 已取消待发送消息。' : '当前没有绑定正在运行的 DSH 会话。',
        )
        return true
      }
      try {
        controller.cancel({ sessionId: binding.sessionId })
        store.recordActivity('command', `${chatInfo.chatKey} 执行 /stop`)
        await replyImmediate(frame, chatInfo.chatTargetId, '⏹️ 已发送停止信号，正在中止当前轮次。')
      } catch (err) {
        await replyImmediate(frame, chatInfo.chatTargetId, `停止失败：${err.message}`)
      }
      return true
    }

    if (cmd === 'new' || cmd === 'reset') {
      cancelPendingBatchesForChat(chatInfo.chatKey, '⏹️ 已开启新会话，待发送消息已取消。')
      const created = await ensureChatSession(chatInfo, { forceNew: true })
      store.recordActivity('command', `${chatInfo.chatKey} 新建会话 -> ${created.cwd}`)
      const lines = [
        '✅ **已开启新的 DSH 会话**',
        ...(isOwner ? [`- **工作区**：\`${created.cwd}\``] : []),
        `- **会话标题**：${created.title}`,
      ]
      await replyImmediate(frame, chatInfo.chatTargetId, lines.join('\n'))
      return true
    }

    if (cmd === 'cwd') {
      if (!isOwner) {
        store.recordActivity('denied', `已拒绝非管理员执行 /cwd (${chatInfo.chatKey})`)
        await replyImmediate(frame, chatInfo.chatTargetId, '🔒 仅机器人管理员可查看或切换本机工作区目录。')
        return true
      }
      if (!arg) {
        const binding = store.getBinding(chatInfo.chatKey)
        const workspaces = listAvailableWorkspaces(ctx)
        const currentCwd = binding?.cwd || store.getSettings().defaultCwd || defaultFallbackCwd()
        const lines = [
          `### 当前工作区\n\`${currentCwd}\``,
          '',
          `### 默认临时工作区\n\`${defaultFallbackCwd()}\``,
          '',
          '### DSH 已注册工作区',
          ...(workspaces.length
            ? workspaces.map(w => `- \`${w.path}\``)
            : ['- *(暂无已注册工作区)*']),
          '',
          '发送 `/cwd <目录绝对路径>` 可切换并开启新会话，发送 `/cwd default` 切回默认工作区。',
        ]
        await replyImmediate(frame, chatInfo.chatTargetId, lines.join('\n'))
        return true
      }
      if (arg.toLowerCase() === 'default' || arg.toLowerCase() === 'reset') {
        cancelPendingBatchesForChat(chatInfo.chatKey, '⏹️ 已切换工作区，待发送消息已取消。')
        const created = await ensureChatSession(chatInfo, { forceNew: true, useDefaultCwd: true })
        store.recordActivity('command', `${chatInfo.chatKey} 切回默认工作区 -> ${created.cwd}`)
        await replyImmediate(frame, chatInfo.chatTargetId, [
          '✅ **已切回默认工作区并开启新会话**',
          `- **工作区**：\`${created.cwd}\``,
        ].join('\n'))
        return true
      }
      if (!isAbsolute(arg) && !arg.startsWith('/')) {
        await replyImmediate(frame, chatInfo.chatTargetId, '❌ 请提供完整的目录**绝对路径**，例如 `/cwd D:\\workspace\\alps-dsh`。')
        return true
      }
      const info = await stat(arg).catch(() => null)
      if (!info || !info.isDirectory()) {
        await replyImmediate(frame, chatInfo.chatTargetId, `❌ 目录不存在或无法访问：\`${arg}\``)
        return true
      }
      cancelPendingBatchesForChat(chatInfo.chatKey, '⏹️ 已切换工作区，待发送消息已取消。')
      const created = await ensureChatSession(chatInfo, { forceNew: true, customCwd: arg })
      store.recordActivity('command', `${chatInfo.chatKey} 切换工作区 -> ${created.cwd}`)
      await replyImmediate(frame, chatInfo.chatTargetId, [
        '✅ **已切换工作区并开启新会话**',
        `- **工作区**：\`${created.cwd}\``,
      ].join('\n'))
      return true
    }

    return false
  }

  async function dispatchBatch(batch) {
    if (disposed || !batch.items.length) return
    const { chatInfo, items } = batch
    const { userId, chatType, chatTargetId, chatKey, isOwner } = chatInfo
    const finalItem = items[items.length - 1]
    const { frame, streamId, body } = finalItem

    try {
      await Promise.all(items.map(item => item.openPromise))
      if (disposed) return

      const extracted = await Promise.all(items.map(item => item.extractPromise))
      if (disposed) return

      const { parts } = combineBatchParts(extracted, chatInfo)
      if (parts.length === 0) {
        const hasBareMention = items.some(item => isBareGroupMention(item.body, chatType))
        const emptyHint = hasBareMention
          ? [
            '收到呼叫！如果你刚才引用了「视频」或「合并转发聊天记录」，企业微信机器人接口不会把被引用视频的数据推给机器人（引用文字、图片、语音、文件则可直接识别）。',
            '',
            '你可以：',
            '1. 直接把该视频**转发到与我的单聊**（或作为**文件**发到群里再引用 `@` 我）；',
            '2. 在 `@` 我时顺带附上问题描述。',
          ].join('\n')
          : '未识别到有效消息内容，请发送文字、语音、图片、视频或文件。'
        await deliverFinalMarkdown(frame, streamId, chatTargetId, emptyHint)
        return
      }

      const { sessionId, title } = await ensureChatSession(chatInfo)
      const controller = getService(ctx, 'sessionController')
      const deliveryMode = store.getSettings().deliveryMode === 'queue' ? 'queue' : 'steer'
      const requestId = `wecom-${body.msgid || Date.now()}-${randomBytes(4).toString('hex')}`

      const existingRunning = findRunningTracker(sessionId, undefined)
      let ownedTracker = null
      if (existingRunning && existingRunning.claimed && deliveryMode === 'steer') {
        existingRunning.supersede(frame, streamId)
      } else {
        ownedTracker = createTurnTracker({
          requestId,
          sessionId,
          chatKey,
          chatTargetId,
          frame,
          streamId,
        })
      }

      const mergeSuffix = items.length > 1 ? `（合并 ${items.length} 条）` : ''
      store.recordActivity('message', `收到${isOwner ? '' : '访客'}${chatType === 'group' ? '群聊' : '单聊'}消息${mergeSuffix} -> ${title || sessionId.slice(0, 8)}`)
      await store.touchBinding(chatKey, { lastUserId: userId, title })

      try {
        const receipt = await controller.prompt({
          requestId,
          sessionId,
          mode: deliveryMode,
          content: parts,
        }, lifetime.signal)
        if (!receipt?.accepted) {
          throw new Error('DSH 会话拒绝了该消息投递。')
        }
      } catch (promptErr) {
        if (ownedTracker) removeTracker(ownedTracker)
        throw promptErr
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      store.recordActivity('error', `处理消息失败：${message}`)
      await deliverFinalMarkdown(frame, streamId, chatTargetId, `❌ 处理消息失败：${message}`).catch(() => {})
    }
  }

  function flushBatch(batchKey, batch) {
    if (batch.flushed) return
    batch.flushed = true
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    if (pendingBatches.get(batchKey) === batch) {
      pendingBatches.delete(batchKey)
    }
    if (disposed) {
      batch.resolveDone()
      return
    }
    void runChatSerial(batch.chatInfo.chatKey, () => dispatchBatch(batch))
      .finally(() => batch.resolveDone())
  }

  function enqueueIncomingBatch(frame, body, chatInfo) {
    // Open the WeCom streaming bubble immediately (<5s callback requirement) and start media download in parallel.
    const streamId = generateReqId('stream')
    const item = {
      frame,
      body,
      streamId,
      openPromise: wsClient.replyStream(frame, streamId, '⏳ 正在思考…', false).catch(() => {}),
      extractPromise: extractMessageParts(body, chatInfo),
    }
    // Avoid unhandled rejection if disposed or cancelled before flush awaits it.
    item.extractPromise.catch(() => {})

    const batchKey = `${chatInfo.chatKey}:${chatInfo.userId}`
    let batch = pendingBatches.get(batchKey)
    if (!batch || batch.flushed) {
      let resolveDone
      const donePromise = new Promise(resolve => { resolveDone = resolve })
      batch = {
        chatInfo,
        items: [],
        createdAt: Date.now(),
        timer: null,
        flushed: false,
        donePromise,
        resolveDone,
      }
      pendingBatches.set(batchKey, batch)
    }

    const prevItem = batch.items[batch.items.length - 1]
    batch.items.push(item)
    if (prevItem) {
      void prevItem.openPromise.then(() =>
        wsClient.replyStream(
          prevItem.frame,
          prevItem.streamId,
          '↳ 已与后续消息合并，正在下方回复中一起处理…',
          true,
        ).catch(() => {})
      )
    }

    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }

    const desiredDelay = isMediaOnlyMessage(body) ? coalesceMediaMs : coalesceTextMs
    const elapsed = Date.now() - batch.createdAt
    const maxCap = Math.max(0, coalesceMaxMs)
    const remaining = maxCap > 0 ? Math.max(0, maxCap - elapsed) : 0
    const delay = desiredDelay > 0 && remaining > 0 ? Math.min(desiredDelay, remaining) : 0

    if (delay <= 0) {
      queueMicrotask(() => flushBatch(batchKey, batch))
    } else {
      batch.timer = setTimeout(() => flushBatch(batchKey, batch), delay)
      batch.timer.unref?.()
    }

    return batch.donePromise
  }

  async function handleIncomingMessage(frame) {
    if (disposed) return
    const body = frame?.body
    if (!body || rememberMsgId(body.msgid)) return

    const userId = String(body.from?.userid || '').trim()
    const chatType = body.chattype === 'group' ? 'group' : 'single'
    const chatId = chatType === 'group' ? String(body.chatid || '').trim() : ''
    const chatTargetId = chatType === 'group' ? chatId : userId
    if (!userId || !chatTargetId) return

    const access = store.checkSenderAccess(userId)
    if (!access.allowed) {
      store.recordActivity('denied', `已拒绝未授权发送者消息 (${chatType})`)
      await replyImmediate(frame, chatTargetId, `🔒 ${access.reason || '无权访问此本地 DSH 机器人。'}`).catch(() => {})
      return
    }

    const isOwner = Boolean(access.isOwner)
    const chatKey = chatType === 'group'
      ? (isOwner ? `group:${chatId}` : `group:${chatId}:guest`)
      : (isOwner ? `single:${userId}` : `single:guest:${userId}`)
    const chatInfo = { userId, chatType, chatId, chatTargetId, chatKey, isOwner }

    // Fast path for plain-text slash commands without media downloads or coalescing delay.
    if (body.msgtype === 'text' && !body.quote) {
      const quickText = stripGroupLeadingMention(body.text?.content || '', chatType)
      if (quickText.startsWith('/')) {
        const handled = await tryHandleSlashCommand(quickText, chatInfo, frame)
        if (handled) return
      }
    }

    await enqueueIncomingBatch(frame, body, chatInfo)
  }

  async function handleIncomingEvent(frame) {
    if (disposed) return
    const body = frame?.body
    if (!body || rememberMsgId(body.msgid)) return
    const eventType = body.event?.eventtype
    if (eventType === 'enter_chat') {
      const welcome = store.getSettings().welcomeText
      if (!welcome) return
      const userId = String(body.from?.userid || '').trim()
      const settings = store.getSettings()
      // Only send welcome if access allows (without auto-claiming owner merely on chat open!).
      const canWelcome = settings.accessMode === 'all'
        || !settings.ownerUserId
        || userId === settings.ownerUserId
        || settings.allowedUsers.includes(userId)
      if (canWelcome) {
        await wsClient.replyWelcome(frame, welcome).catch(() => {})
      }
    }
  }

  function mountListeners() {
    if (typeof ctx?.on === 'function') {
      const offSession = ctx.on('session/event', onSessionEvent)
      if (typeof offSession === 'function') disposers.add(offSession)
      const offStream = ctx.on('agent/assistant-stream', onAssistantStream)
      if (typeof offStream === 'function') disposers.add(offStream)
    }
  }

  function activeTurnCount() {
    let count = 0
    for (const list of trackersBySession.values()) {
      count += list.filter(t => !t.done).length
    }
    return count
  }

  async function whenIdle() {
    while (inflight.size > 0 || pendingBatches.size > 0) {
      const tasks = [
        ...inflight,
        ...[...pendingBatches.values()].map(b => b.donePromise),
      ]
      if (!tasks.length) break
      await Promise.allSettled(tasks)
    }
  }

  async function dispose() {
    disposed = true
    lifetime.abort(new Error('wecom-bot module disposed'))
    for (const batch of pendingBatches.values()) {
      batch.flushed = true
      if (batch.timer) {
        clearTimeout(batch.timer)
        batch.timer = null
      }
      batch.resolveDone()
    }
    pendingBatches.clear()
    for (const off of disposers) {
      try { off() } catch {}
    }
    disposers.clear()
    for (const list of trackersBySession.values()) {
      for (const tracker of list) {
        tracker.done = true
        tracker.cleanupTimers()
      }
    }
    trackersBySession.clear()
    await Promise.allSettled([...inflight])
  }

  mountListeners()

  return {
    handleIncomingMessage: frame => trackTask(handleIncomingMessage(frame)),
    handleIncomingEvent: frame => trackTask(handleIncomingEvent(frame)),
    ensureChatSession,
    activeTurnCount,
    whenIdle,
    dispose,
  }
}
