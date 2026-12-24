/** Remote-only navigation. The HUD cursor never becomes the main-view selection. */
export const zh = {
  'tvRemote.nav.sessions': '会话',
  'tvRemote.nav.workspaces': '工作区',
  'tvRemote.nav.newWorkspace': '选择新会话的工作区',
  'tvRemote.nav.ungrouped': '未分组',
  'tvRemote.nav.blank': '新会话',
  'tvRemote.nav.current': '当前',
  'tvRemote.nav.empty': '暂无可用项',
  'tvRemote.nav.emptyGroup': '此工作区没有可打开的会话',
  'tvRemote.nav.unavailable': '目标已不可用，请重新打开列表',
  'tvRemote.nav.sessionHint': 'OK / → 进入 · ← 收起 · 双击 ↑↓ 切换工作区',
  'tvRemote.nav.workspaceHint': 'OK / → 展开会话 · 返回退出',
  'tvRemote.nav.newHint': 'OK 新建会话 · 返回取消',
  'tvRemote.nav.preview': '只读预览',
  'tvRemote.nav.loading': '正在读取最近对话…',
  'tvRemote.nav.failed': '暂时无法预览此会话',
  'tvRemote.nav.noText': '最近没有可预览的文字',
  'tvRemote.nav.user': '你',
  'tvRemote.nav.assistant': '助手',
}

export const en = {
  'tvRemote.nav.sessions': 'Sessions',
  'tvRemote.nav.workspaces': 'Workspaces',
  'tvRemote.nav.newWorkspace': 'Workspace for new session',
  'tvRemote.nav.ungrouped': 'Ungrouped',
  'tvRemote.nav.blank': 'New session',
  'tvRemote.nav.current': 'Current',
  'tvRemote.nav.empty': 'No items available',
  'tvRemote.nav.emptyGroup': 'No sessions to open in this workspace',
  'tvRemote.nav.unavailable': 'Target unavailable. Reopen the list.',
  'tvRemote.nav.sessionHint': 'OK / → Open · ← Collapse · Double ↑↓ Switch workspace',
  'tvRemote.nav.workspaceHint': 'OK / → Show sessions · Back to exit',
  'tvRemote.nav.newHint': 'OK New session · Back to cancel',
  'tvRemote.nav.preview': 'Read-only preview',
  'tvRemote.nav.loading': 'Loading recent messages…',
  'tvRemote.nav.failed': 'Preview unavailable',
  'tvRemote.nav.noText': 'No recent text to preview',
  'tvRemote.nav.user': 'You',
  'tvRemote.nav.assistant': 'Assistant',
}

function text(t, name) {
  const key = `tvRemote.nav.${name}`
  const value = t?.(key)
  return value && value !== key ? value : zh[key]
}

function visible(item, id, active) {
  return item?.id === id && !item.archived && item.origin !== 'subagent' && item.origin !== 'side'
    && (!item.blank || id === active)
}

// DSH 0.3.0-rc.3: WorkspaceSnapshot owns membership and archive state. Only
// SessionListState.ids are catalog rows; byId may also contain retained children.
function groupsOf(list, workspaces, current, creating, t) {
  if (!workspaces || workspaces.phase === 'pending' || list?.phase === 'pending') return []
  const groups = []
  const owner = new Map()
  for (const workspace of workspaces?.items ?? []) {
    const id = workspace.workspaceId ?? workspace.id
    if (!id) continue
    const group = { id, label: workspace.title || workspace.path || id, sessions: [] }
    groups.push(group)
    for (const sid of workspace.sessionIds ?? []) owner.set(sid, group)
  }
  const ungrouped = { id: '', label: text(t, 'ungrouped'), sessions: [] }
  const archived = new Set(workspaces?.archivedSessionIds)
  const pinned = new Set(workspaces?.pinnedSessionIds)
  const byId = list?.byId ?? {}
  let row = byId[current]
  const seen = new Set()
  while (row && (row.origin === 'subagent' || row.origin === 'side') && !seen.has(row.id)) {
    seen.add(row.id)
    row = byId[row.parentId]
  }
  const active = row?.id ?? current
  for (const id of list?.ids ?? Object.keys(byId)) {
    const item = byId[id]
    if (archived.has(id) || !visible(item, id, active)) continue
    const group = owner.get(id) ?? ungrouped
    group.sessions.push({
      id, active: id === active, label: item.blank ? text(t, 'blank') : item.title || item.displayTitle || id,
      blank: item.blank, updatedAt: item.updatedAt ?? 0,
    })
    if (id === active) group.active = true
  }
  if (!creating && ungrouped.sessions.length) groups.push(ungrouped)
  for (const group of groups) {
    group.sessions.sort((a, b) => Number(!!b.blank) - Number(!!a.blank)
      || Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || b.updatedAt - a.updatedAt)
  }
  return groups
}

// shell.overlay is root-scoped, so the session-scoped UserText factory is not
// available here. Keep text inert, and omit credential-like runs before display.
function excerpt(content) {
  let value = ''
  for (const part of content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    value += part.text.slice(0, 640 - value.length)
    if (value.length >= 640) break
  }
  value = value.replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*|:\/\/[^\s/:]+:[^\s]+|(?:sk-|AIza|gh[pousr]_|github_pat_|glpat-|npm_|hf_|AKIA|ASIA|LTAI|AKID|xox[baprs]-|[sr]k_live_|whsec_|eyJ)[\w./+=-]{6,}/g, '•••')
    .replace(/\s+/g, ' ').trim()
  return value.length > 300 ? `${value.slice(0, 300)}…` : value
}

function recentText(records) {
  const messages = []
  for (let i = records.length - 1; i >= 0 && messages.length < 3; i--) {
    const entry = records[i]
    const event = entry?.event
    if (entry?.type !== 'event' || event?.surfaceOp !== 'append') continue
    const user = event.type === 'user/message'
    if (!user && event.type !== 'assistant/message') continue
    const message = user ? event.data : event.data?.message
    if (message?.source?.kind !== (user ? 'user' : 'model') || !Array.isArray(message.content)) continue
    const value = excerpt(message.content)
    if (value) messages.unshift({ role: user ? 'user' : 'assistant', text: value })
  }
  return messages
}

export function createSessionNavigation({
  ctx, getSessionId, getSessions, getWorkspaces, patch, onClose, showToast, t,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let state = null
  let groups = []
  let original
  let disposed = false
  let dwell = null
  let request = null
  let repeat = null

  function cancelPreview() {
    if (dwell !== null) clearTimer(dwell)
    dwell = null
    request?.abort()
    request = null
  }

  function stopRepeat() {
    if (repeat) clearTimer(repeat.timer)
    repeat = null
  }

  function finish(committed) {
    if (!state) return
    stopRepeat()
    cancelPreview()
    state = null
    groups = []
    original = undefined
    patch({ sessionNav: null })
    onClose?.(committed)
  }

  // Keep a fixed row order under the cursor, but never act on a removed row or
  // silently redirect a confirmation after an external change of selection.
  function validTarget() {
    if (!state) return false
    if (getSessionId() !== original) {
      finish(false)
      return false
    }
    const { mode, group, items, index } = state
    const spaces = getWorkspaces()
    const list = getSessions()
    if (spaces && spaces.phase !== 'pending' && list?.phase !== 'pending') {
      const workspace = spaces.items?.find(w => (w.workspaceId ?? w.id) === group.id)
      const inGroup = id => group.id ? workspace?.sessionIds?.includes(id)
        : !spaces.items?.some(w => w.sessionIds?.includes(id))
      if (mode !== 'sessions') {
        if (workspace || !group.id) return true
      } else {
        const item = items[index]
        if (visible(list?.byId?.[item.id], item.id, item.active ? item.id : original)
          && (!list.ids || list.ids.includes(item.id)) && !spaces.archivedSessionIds?.includes(item.id)
          && inGroup(item.id)) return true
      }
    }
    finish(false)
    showToast?.(text(t, 'unavailable'))
    return false
  }

  function preview(status, messages = []) {
    state = { ...state, preview: { status, messages } }
    patch({ sessionNav: state })
  }

  async function load(item) {
    if (!validTarget()) return
    if (getSessions()?.byId?.[item.id]?.formatStatus === 'migration-required'
      || !ctx.remote?.session?.events) return preview('failed')
    const controller = new AbortController()
    request = controller
    preview('loading')
    if (controller.signal.aborted) return
    let result
    try {
      // 0.3.0-rc.3 session.events reads one passive page. Retaining a Session
      // would instead start a follow stream with activate:true.
      result = await ctx.remote.session.events({
        address: { kind: 'session', sessionId: item.id }, maxMessages: 8,
      }, controller.signal)
    } catch { /* Gateway failure; never render diagnostics from another session. */ }
    if (controller.signal.aborted || !validTarget()) return
    request = null
    if (!result?.ok || !Array.isArray(result.value?.records)) return preview('failed')
    const messages = recentText(result.value.records)
    preview(messages.length ? 'ready' : 'noText', messages)
  }

  function select(mode, groupIndex, index) {
    cancelPreview()
    const group = groups[groupIndex]
    const items = mode === 'sessions' ? group?.sessions ?? [] : groups
    if (mode !== 'sessions') index = groupIndex
    else if (index === undefined) index = Math.max(0, items.findIndex(item => item.active))
    state = { mode, groupIndex, group, items, index, preview: null }
    const item = items[index]
    if (mode === 'sessions' && item && !item.blank && item.id !== original) {
      const selection = state
      dwell = setTimer(() => {
        if (selection !== state) return
        dwell = null
        void load(item)
      }, 300)
    }
    patch({ sessionNav: state })
  }

  function open(mode = 'sessions') {
    if (disposed || !['sessions', 'workspaces', 'newWorkspace'].includes(mode)) return false
    stopRepeat()
    original = getSessionId()
    groups = groupsOf(getSessions(), getWorkspaces(), original, mode === 'newWorkspace', t)
    let index = groups.findIndex(group => group.active)
    if (mode === 'sessions' && index < 0) index = groups.findIndex(group => group.sessions.length)
    select(mode, Math.max(0, index))
    return true
  }

  function move(delta, jump = false) {
    const { mode, items, index, groupIndex } = state
    if (mode === 'sessions' && jump) {
      for (let i = 1; i < groups.length; i++) {
        const next = (groupIndex + delta * i + groups.length) % groups.length
        if (groups[next].sessions.length) return select(mode, next)
      }
    } else if (items.length > 1) {
      const next = (index + delta + items.length) % items.length
      select(mode, mode === 'sessions' ? groupIndex : next, next)
    }
  }

  function enter(confirm) {
    const { mode, group, groupIndex, items, index } = state
    if (!items.length || !validTarget()) return
    if (mode === 'workspaces') {
      if (!group.sessions.length) return showToast?.(text(t, 'emptyGroup'))
      return select('sessions', groupIndex)
    }
    // openWorkspace can create a session. Only OK in the explicit new-session
    // picker may do that, never →, hovering, or browsing an empty workspace.
    if (mode === 'newWorkspace' && !confirm) return
    try {
      if (mode === 'newWorkspace') ctx.uiWorkspace.startSession(group.id)
      else if (items[index].id !== original) ctx.uiWorkspace.openSession(items[index].id)
    } catch {
      showToast?.(text(t, 'unavailable'))
      return
    }
    finish(true)
  }

  function handle(action, msg = {}) {
    if (!state) return false
    const scroll = action === 'context.scrollUp' || action === 'context.scrollDown'
    if (msg.phase === 'longEnd') {
      if (repeat?.action === action) stopRepeat()
      return scroll
    }
    if (getSessionId() !== original) {
      finish(false)
      return true
    }
    if (scroll && msg.phase === 'long' && repeat?.action === action) return true
    stopRepeat()
    switch (action) {
      case 'context.back': finish(false); break
      case 'context.left': if (state.mode === 'sessions') select('workspaces', state.groupIndex); break
      case 'context.right': case 'context.confirm': enter(action === 'context.confirm'); break
      case 'context.prevAnchor': case 'context.nextAnchor': move(action === 'context.prevAnchor' ? -1 : 1, true); break
      case 'context.up': case 'context.down': move(action === 'context.up' ? -1 : 1); break
      case 'context.scrollUp': case 'context.scrollDown': {
        const delta = action === 'context.scrollUp' ? -1 : 1
        if (msg.phase !== 'long' || state.items.length < 2) { move(delta); break }
        const held = { action, timer: null }
        repeat = held
        let delay = 190
        function tick() {
          if (held !== repeat) return
          if (getSessionId() !== original) return finish(false)
          move(delta)
          if (held === repeat) held.timer = setTimer(tick, delay)
          delay = Math.max(85, delay - 15)
        }
        tick()
        break
      }
      default: return false
    }
    return true
  }

  return {
    open, handle,
    close() { finish(false) },
    dispose() { disposed = true; finish(false) },
  }
}

// The HUD is click-through: physical mouse/keyboard input belongs to DSH and
// cancels remote navigation. Scroll only the HUD list, never the conversation.
function reveal(node) {
  const list = node?.parentElement
  if (list) list.scrollTop = node.offsetTop - (list.clientHeight - node.offsetHeight) / 2
}

export function renderSessionNav(h, sessionNav, t, handle) {
  if (!sessionNav) return null
  const { mode, group, items, index, preview } = sessionNav
  const sessions = mode === 'sessions'
  const title = sessions && group ? group.label : text(t, mode)
  const hint = sessions ? 'sessionHint' : mode === 'newWorkspace' ? 'newHint' : 'workspaceHint'
  const start = Math.max(0, index - 8)
  return h('div', { className: 'tvr-nav', 'aria-live': 'off' },
    h('section', { className: 'tvr-nav-panel tvr-nav-picker' },
      h('header', null, h('strong', null, title), items.length > 0 && h('small', null, `${index + 1} / ${items.length}`)),
      h('div', { className: 'tvr-nav-list', role: 'listbox', 'aria-label': title },
        items.length === 0 ? text(t, 'empty') : items.slice(start, index + 9).map((item, offset) => {
          const selected = start + offset === index
          return h('div', {
            className: 'tvr-nav-row', key: item.id, role: 'option', ref: selected ? node => reveal(node) : undefined,
            'aria-selected': selected, 'aria-setsize': items.length, 'aria-posinset': start + offset + 1,
          }, h('span', null, item.label), item.active && h('small', null, text(t, 'current')),
          !sessions && h('small', null, item.sessions.length))
        })),
      h('footer', null, text(t, hint))),
    preview && h('section', { className: 'tvr-nav-panel tvr-nav-preview', 'aria-busy': preview.status === 'loading' },
      h('header', null, h('strong', null, items[index].label), h('small', null, text(t, 'preview'))),
      preview.status === 'ready' ? preview.messages.map((message, i) => h('div', { key: i, className: 'tvr-nav-message' },
        h('small', null, text(t, message.role)), h('p', null, message.text)))
        : h('div', { className: 'tvr-nav-message' }, text(t, preview.status))))
}
