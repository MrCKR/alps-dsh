import React, { createElement as h, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { SETTINGS_ENTRY } from '../../shared/modules.js'
import { createSidebarAdapter, familyAttributes } from './sidebar-adapter.js'
import { createTreeClient } from './tree-client.js'
import { branchStatus, treeIndent } from './tree-model.js'
import { bindTitleLoop } from './title-loop.js'
import css from './tree.css'

const locale = 'alpsSessionTree'
const dictionaries = {
  zh: { more: '更多会话操作', loadFailed: '会话树加载失败，暂时使用原列表', retry: '重试', expand: '展开子会话', collapse: '收起子会话', parent: '定位主会话', detach: '移出分组', attach: '放回分组',
    runningBelow: '其中 {n} 个运行中', descendantsRunning: '有下级会话运行中', executionError: '执行失败',
    failureBelow: '下级会话有未处理的失败，展开后请在对应会话菜单中标记已处理', pendingBelow: '展开后请打开对应的下级会话完成操作',
    unhandled: '失败未处理，可在会话菜单中标记已处理', acknowledge: '标记失败已处理', ackFailed: '处理状态未保存或已有新的失败，请核对会话',
    count: '{n} 个下级会话', pending: '等待操作', running: '运行中', unread: '有未读结果', untitled: '未命名', failed: '会话树设置未保存，请重试' },
  en: { more: 'More session actions', loadFailed: 'Could not load the session tree. Showing the original list.', retry: 'Retry', expand: 'Expand child sessions', collapse: 'Collapse child sessions', parent: 'Go to parent session', detach: 'Remove from group', attach: 'Return to group',
    runningBelow: '{n} running', descendantsRunning: 'Descendant sessions are running', executionError: 'Execution failed',
    failureBelow: 'Expand and mark the failure as handled in the affected session’s menu.', pendingBelow: 'Expand and open the waiting session to respond.',
    unhandled: 'Unresolved failure. Mark as handled in the session menu.', acknowledge: 'Mark failure as handled', ackFailed: 'Could not acknowledge this failure. Check for a newer failure.',
    count: '{n} descendant sessions', pending: 'Waiting for input', running: 'Running', unread: 'Unread result', untitled: 'Untitled', failed: 'Session tree preference could not be saved. Try again.' },
}
const stop = event => event.stopPropagation()

function indicator(key, t, grouped = false, runningCount) {
  if (!key) return null
  const label = runningCount ? t('runningBelow', { n: runningCount }) :
    t(grouped && key === 'executionError' ? 'failureBelow' : grouped && key === 'pending' ? 'pendingBelow' : key)
  return h('span', { key, className: 'alps-tree-dot', role: 'img', title: label, 'aria-label': label, 'data-activity': key })
}

function orbit(t) {
  const shape = { x: 1, y: 1, width: 'calc(100% - 2px)', height: 'calc(100% - 2px)', pathLength: 100 }
  const trails = Array.from({ length: 12 }, (_, index) => {
    const fraction = index / 11
    const length = 68 - 60 * fraction
    return h('rect', { ...shape, key: index, className: 'alps-tree-trail', style: {
      '--alps-orbit-length': `${length}px`, '--alps-orbit-start': `${length / 2}px`, opacity: .07 + .13 * fraction,
    } })
  })
  return h('svg', { className: 'alps-tree-orbit', role: 'img', 'aria-label': t('running') },
    h('rect', { ...shape, className: 'alps-tree-orbit-outline' }), h('g', { className: 'alps-tree-orbit-halo' }, trails), h('g', null, trails))
}

function CompanionTitle({ id, title, open }) {
  const button = useRef(null)
  const clipping = useRef(null)
  useLayoutEffect(() => bindTitleLoop(button.current?.parentElement, clipping.current), [id])
  return h('button', { ref: button, type: 'button', className: 'alps-tree-open', title, onClick: open },
    h('span', { ref: clipping }, h('span', null, title)))
}

function controls(node, state, store, t) {
  const folded = node.size && node.collapsed
  const { running, total, reminders } = branchStatus(node, state)
  const runningLabel = total ? t('runningBelow', { n: running }) : t('descendantsRunning')
  const label = [t(folded ? 'expand' : 'collapse'), total && t('count', { n: total }), running && runningLabel,
    ...reminders.filter(key => key !== 'descendantsRunning').map(key => t(key))].filter(Boolean).join(' · ')
  return h(React.Fragment, null,
    node.size ? h('button', {
      type: 'button', className: 'alps-tree-toggle', title: label, 'aria-label': label, 'aria-expanded': !folded,
      'data-current': folded && node.containsSelection ? '' : undefined,
      'data-running': running ? '' : undefined,
      onMouseDown: stop, onDoubleClick: stop, onDragStart: event => { event.preventDefault(); stop(event) },
      onClick: event => { stop(event); void store.change(node.id, { collapsed: !node.collapsed }) },
    }, h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', 'aria-hidden': true },
      h('path', { d: folded ? 'M6 3.5 10.5 8 6 12.5' : 'M3.5 6 8 10.5 12.5 6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }))) : null,
    reminders.length ? h('span', { className: 'alps-tree-reminders' }, reminders.map(key =>
      indicator(key, t, true, key === 'descendantsRunning' && total ? running : undefined))) : null,
    state.saveFailed === node.id ? h('span', { className: 'alps-tree-error', role: 'alert', title: t('failed'), 'aria-label': t('failed') }, '!') : null)
}

// A family can straddle the native five-row pagination boundary. Fill only the
// missing members, yielding to native rows as soon as the browser mounts them.
function Companion({ extra: { node, index, sortable, frame }, state, store, t, useSessionAccess }) {
  const title = node.session.title || t('untitled')
  const reorderable = useSessionAccess(node.id, 'workspace/insertSessionBefore')
  const showMenu = event => {
    event.preventDefault()
    stop(event)
    const box = event.currentTarget.getBoundingClientRect()
    store.menu(node.id, title, event.type === 'contextmenu' ? { x: event.clientX, y: event.clientY } : { x: box.right, y: box.bottom })
  }
  return h('div', { key: node.id, role: 'treeitem', 'data-alps-companion': node.id, 'aria-selected': node.selected, className: 'alps-tree-companion',
    ...familyAttributes(frame, node),
    draggable: sortable && !node.session.blank && reorderable,
    style: { '--alps-tree-index': index + 1, '--alps-tree-indent': treeIndent(node.depth) },
    onClick: stop, onDoubleClick: stop, onDragEnd: stop, onContextMenu: node.session.blank ? stop : showMenu,
    onKeyDown: event => {
      stop(event)
      if (!node.session.blank && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) showMenu(event)
    },
  }, controls(node, state, store, t),
  h(CompanionTitle, { id: node.id, title, open: () => store.open(node.id) }),
  node.running ? orbit(t) : null,
  indicator(node.pending ? 'pending' : node.unread ? 'unread' : undefined, t),
  node.failed && indicator(state.failures.has(node.id) ? 'unhandled' : 'executionError', t),
  !node.session.blank && h('button', { type: 'button', className: 'alps-tree-more', 'aria-label': t('more'), onClick: showMenu }, '…'))
}

export const inject = ['slots', 'configForms', 'locale', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'workspaces', 'uiWorkspace', 'contextMenus']
export function apply(ctx) {
  const form = ctx.configForms.get(SETTINGS_ENTRY)
  ctx.effect(() => ctx.locale.register(locale, dictionaries), 'session tree: translations')
  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) return
    const style = document.createElement('style')
    style.dataset.alpsSessionTree = ''
    style.textContent = css
    document.head.append(style)
    return () => style.remove()
  }, 'session tree: stylesheet')
  const translate = ctx.locale.bind(locale)
  const store = createTreeClient(ctx, form, undefined, (key, retry) => {
    ctx.contextMenus.notify(translate(key), false, { label: translate('retry'), run: retry, failureLabel: translate(key) })
  })
  const adapter = createSidebarAdapter(store)
  ctx.effect(() => () => { adapter.dispose(); store.dispose() }, 'session tree: rows and subscriptions')
  function Row({ sessionId, t, useSessionAccess }) {
    const marker = useRef(null)
    const [state, render] = useState(null)
    useLayoutEffect(() => adapter.mount(marker.current, sessionId, render), [sessionId])
    const row = state?.row
    useLayoutEffect(() => {
      const title = row?.children[1]
      if (title?.localName === 'span') return bindTitleLoop(row, title, { native: true })
    }, [row])
    return h(React.Fragment, null, h('span', { hidden: true, ref: marker }),
      state?.node ? createPortal(controls(state.node, state, store, t), state.row) : null,
      state?.sessionActivity?.get(sessionId)?.running ? createPortal(orbit(t), state.row) : null,
      state?.failures.has(sessionId) ? createPortal(indicator('unhandled', t), state.row) : null,
      state?.extras?.length ? createPortal(state.extras.map(extra => h(Companion,
        { key: extra.node.id, extra, state, store, t, useSessionAccess })), state.group) : null)
  }
  function Menu({ sessionId, useMenuOpenState, t }) {
    const [, setOpen] = useMenuOpenState()
    const creator = useSyncExternalStore(store.subscribe, () => store.getSnapshot().nodes.get(sessionId)?.creator ?? '')
    const attached = useSyncExternalStore(store.subscribe, () => Boolean(store.getSnapshot().nodes.get(sessionId)?.parent))
    const failure = useSyncExternalStore(store.subscribe, () => store.getSnapshot().failures?.get(sessionId) ?? '')
    if (!creator && !failure) return null
    const item = (key, action) => h('button', { type: 'button', role: 'menuitem', className: 'alps-tree-menu',
      onClick: () => { setOpen(false); action() } }, t(key))
    return h(React.Fragment, null,
      failure && item('acknowledge', () => store.acknowledge(sessionId, failure)),
      creator && item('parent', () => store.open(creator)),
      creator && item(attached ? 'detach' : 'attach', () => store.change(sessionId, { detached: attached })))
  }
  for (const [name, component] of [['sidebar.session.row.trailing', Row], ['sidebar.workspaces.session.menu.item', Menu]]) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'alps-session-tree', locale }, component)), `session tree: ${name}`)
  }
}
