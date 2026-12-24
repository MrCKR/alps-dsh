import React, { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { address, createGitVisibility, decode, diffKind, fileAddress, gitKind, prefix, previewPlacement, route, toggleGitSidebar } from './model.js'
import { GitBranchIcon, GuideGitIcon, Icon } from './icons.jsx'
import { DiffView } from './diff-client.js'
import { Panel } from './panel.jsx'

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']
const slot = 'sidebar.right.pane.tab'
const titleSlot = 'sidebar.right.pane.tab.title'
const headerSlot = 'conversation.session.header.utilities'
const shortcutId = 'alps-dsh.git'
const ns = 'alpsGitSidebar'
const titleIconStyle = { flex: '0 0 auto', marginRight: 4 }
const headerCss = `
.alps-git-header-btn {
  box-sizing: border-box;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  cursor: pointer;
}
.alps-git-header-btn[aria-expanded='true'] {
  color: var(--dsw-alias-label-primary, currentColor);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
}
@media (hover: hover) {
  .alps-git-header-btn:hover {
    color: var(--dsw-alias-label-primary, currentColor);
    background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
  }
  .alps-git-header-btn[aria-expanded='true']:hover {
    background: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.22));
  }
}
.alps-git-header-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #429be2));
  outline-offset: 2px;
}
`

function Body({ sessionId, useSessions, useTabInfo, t: translate, changes, sidebarRight, visibility }) {
  const cwd = useSessions(state => state.byId[sessionId]?.cwd)
  const { tab, panel } = useTabInfo()
  const t = useCallback((zh, en) => translate('language') === 'zh' ? zh : en, [translate])
  useEffect(() => {
    if (tab.kind !== gitKind || !tab.visible) return undefined
    return visibility.mark(sessionId, tab.id)
  }, [tab.kind, tab.visible, sessionId, tab.id, visibility])
  const call = useCallback(async operation => {
    const response = await fetch(route.slice(1), {
      method: 'POST', signal: tab.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, cwd, operation }),
    })
    const result = await response.json()
    if (!response.ok) throw Error(result.error || response.statusText)
    return result
  }, [sessionId, cwd, tab.signal])
  const request = useMemo(() => decode(tab.contentId) || decode(tab.address), [tab.contentId, tab.address])
  const diffCall = useCallback(op => call({ ...op, repo: request.repo }), [call, request])
  const notify = useCallback(() => changes.dispatchEvent(new Event(sessionId)), [changes, sessionId])
  if (!cwd) return null
  function open(data, mode = 'diff') {
    const placement = previewPlacement({ sidebarRight, sessionId, panel, fromDiff: tab.kind === diffKind })
    if (mode === 'file') {
      const native = fileAddress(sessionId, data)
      if (native) tab.actions.openResource(native, placement)
      return
    }
    return tab.actions.openResource(address(data), { kind: diffKind, ...placement })
  }
  if (tab.kind === diffKind) return request ? <DiffView key={cwd} request={request} call={diffCall} onChange={notify} openFile={() => open(request, 'file')} t={t}/> : <p>{t('无法打开差异','Invalid diff address')}</p>
  return <Panel key={cwd} {...{ sessionId, cwd, tab, call, changes, t, open }}/>
}

function TabTitle({ useTabInfo, t }) {
  const { tab } = useTabInfo()
  return tab.kind === gitKind
    ? <><GitBranchIcon size={16} style={titleIconStyle}/>{t('title')}</>
    : <><Icon name="diff" size={16} style={titleIconStyle}/>{tab.title}</>
}

function HeaderButton({ sessionId, useSessions, t, sidebarRight, visibility, shortcutBinding }) {
  const cwd = useSessions ? useSessions(state => state.byId[sessionId]?.cwd) : true
  const open = useSyncExternalStore(visibility.subscribe, () => visibility.isOpen(sessionId), () => false)
  const shortcut = useSyncExternalStore(shortcutBinding.subscribe, shortcutBinding.get, shortcutBinding.get)
  if (!cwd) return null
  const label = t(open ? 'hideTitle' : 'title')
  const hint = shortcut.display ? `${label} (${shortcut.display})` : label
  return (
    <button
      type="button"
      className="alps-git-header-btn"
      data-alps-git-header-toggle=""
      title={hint}
      aria-label={label}
      aria-keyshortcuts={shortcut.aria}
      aria-expanded={open}
      onClick={() => toggleGitSidebar(sidebarRight, sessionId, open)}
    >
      <GitBranchIcon size={16}/>
    </button>
  )
}

function createShortcutBinding() {
  let current = { display: '', aria: undefined }
  let stop = null
  const listeners = new Set()
  const notify = () => { for (const fn of listeners) fn() }
  return {
    get: () => current,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    attach(catalog) {
      stop?.()
      const sync = () => {
        const entry = catalog?.getSnapshot?.()?.find(item => item.id === shortcutId)
        const keys = entry?.keys || []
        const display = keys.length ? keys.join(keys.every(k => k.length === 1 && /[^\w]/.test(k)) ? '' : '+') : ''
        const aria = entry?.aria
        if (display !== current.display || aria !== current.aria) {
          current = { display, aria }
          notify()
        }
      }
      const unsubscribe = catalog?.subscribe?.(sync)
      sync()
      stop = () => {
        unsubscribe?.()
        stop = null
        if (current.display || current.aria) {
          current = { display: '', aria: undefined }
          notify()
        }
      }
      return stop
    },
  }
}

export function apply(ctx) {
  const changes = new EventTarget()
  const visibility = createGitVisibility()
  const shortcutBinding = createShortcutBinding()
  if (typeof document !== 'undefined' && document.head) {
    ctx.effect(() => {
      const style = document.createElement('style')
      style.dataset.alpsGitSidebar = ''
      style.textContent = headerCss
      document.head.append(style)
      return () => style.remove()
    })
  }
  ctx.effect(() => ctx.locale.register(ns, {
    zh: { language: 'zh', title: '源代码管理', hideTitle: '隐藏源代码管理', description: 'Git 更改、分支与提交图', noSession: '当前没有可打开源代码管理的会话' },
    en: { language: 'en', title: 'Source Control', hideTitle: 'Hide Source Control', description: 'Git changes, branches and graph', noSession: 'No active session for Source Control' },
  }))
  const t = ctx.locale.bind(ns)
  ctx.inject?.(['shortcuts'], scope => {
    scope.effect(() => shortcutBinding.attach(scope.shortcuts?.catalog))
    scope.effect(() => scope.shortcuts.register({
      id: shortcutId,
      label: () => t('title'),
      aliases: ['git', 'source control', 'scm'],
      defaults: {
        'desktop:macos': { code: 'KeyG', modifiers: ['control', 'shift'] },
        'desktop:windows': { code: 'KeyG', modifiers: ['primary', 'shift'] },
        'desktop:linux': { code: 'KeyG', modifiers: ['primary', 'shift'] },
      },
      regions: ['page', 'editable', 'terminal'],
      modals: [],
      resolve: ({ target: element }) => {
        const target = ctx.sidebarRight?.commandTarget?.(element)
        if (!target) return { status: 'blocked', reason: t('noSession') }
        return {
          status: 'handled',
          run: () => toggleGitSidebar(ctx.sidebarRight, target.sessionId, visibility.isOpen(target.sessionId)),
        }
      },
    }))
  })
  for (const definition of [
    { kind: gitKind, title: () => t('title'), keepMounted: true,
      guide: [{ id: 'git', commandId: shortcutId, order: 25, title: () => t('title'), description: () => t('description'), icon: GuideGitIcon }] },
    { kind: diffKind, patterns: [prefix + '**'], canOpen: value => !!decode(value), title: value => {
      const data = decode(value)
      return (data?.path.split('/').pop() || 'Git') + ' · ' + (data?.commit?.slice(0, 7) || (data?.staged ? 'Index' : 'Diff'))
    } },
  ]) {
    const id = '@local/alps-dsh/' + definition.kind
    ctx.effect(() => ctx.sidebarRightTabs.register({ id, ...definition }))
    ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key: id, locale: ns, inject: () => ({ changes, sidebarRight: ctx.sidebarRight, visibility }) }, Body)))
    ctx.effect(() => ctx.slots.inject(titleSlot, () => ctx.slots.register({ name: titleSlot, key: id, locale: ns }, TabTitle)))
  }
  ctx.effect(() => ctx.slots.inject(headerSlot, () => ctx.slots.register({
    name: headerSlot, id: '@local/alps-dsh/' + gitKind, order: -5, locale: ns,
    inject: () => ({ sidebarRight: ctx.sidebarRight, visibility, shortcutBinding }),
  }, HeaderButton)))
}
