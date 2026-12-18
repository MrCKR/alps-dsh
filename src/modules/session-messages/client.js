import React, { createElement as h, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { SETTINGS_ENTRY } from '../../shared/modules.js'
import { createSidebarAdapter } from './sidebar-adapter.js'
import { createTreeClient } from './tree-client.js'
import { branchStatus, treeIndent } from './tree-model.js'
import css from './tree.css'

const locale = 'alpsSessionTree'
const dictionaries = {
  zh: { more: '更多会话操作', loadFailed: '会话树加载失败，暂时使用原列表', retry: '重试', expand: '展开子会话', collapse: '收起子会话', parent: '定位主会话', detach: '移出分组', attach: '放回分组',
    runningBelow: '其中 {n} 个运行中', executionError: '执行失败',
    sort: '拖动调整同级顺序', count: '{n} 个下级会话', pending: '等待操作', running: '运行中', unread: '有未读结果', untitled: '未命名', failed: '会话树设置未保存，请重试' },
  en: { more: 'More session actions', loadFailed: 'Could not load the session tree. Showing the original list.', retry: 'Retry', expand: 'Expand child sessions', collapse: 'Collapse child sessions', parent: 'Go to parent session', detach: 'Remove from group', attach: 'Return to group',
    runningBelow: '{n} running', executionError: 'Execution failed',
    sort: 'Drag to reorder siblings', count: '{n} descendant sessions', pending: 'Waiting for input', running: 'Running', unread: 'Unread result', untitled: 'Untitled', failed: 'Session tree preference could not be saved. Try again.' },
}
const reminderKeys = ['', 'unread', 'executionError', 'pending']
const stop = event => event.stopPropagation()

function grip(id, t) {
  return h('span', { draggable: true, 'data-alps-grip': id, title: t('sort'), onMouseDown: stop, onClick: stop, onDoubleClick: stop }, '⠿')
}

function indicator(key, t) {
  if (!key) return null
  const label = t(key)
  return h('span', { className: 'alps-tree-dot', role: 'img', title: label, 'aria-label': label, 'data-activity': key })
}

function controls(node, state, store, t) {
  const folded = node.size && node.collapsed
  const { running, badge } = branchStatus(node, state)
  const reminder = folded && state.status && reminderKeys[node.summary]
  const summary = [t('count', { n: node.size }), running && t('runningBelow', { n: running }), reminder && t(reminder)].filter(Boolean).join(' · ')
  const label = `${t(folded ? 'expand' : 'collapse')} · ${summary}`
  return h(React.Fragment, null,
    node.depth ? h('span', { className: 'alps-tree-guide', 'aria-hidden': true }) : null,
    node.size ? h('button', {
      type: 'button', className: 'alps-tree-toggle', title: label, 'aria-label': label, 'aria-expanded': !folded,
      'data-current': folded && node.containsSelection ? '' : undefined,
      'data-running': running ? '' : undefined,
      onMouseDown: stop, onDoubleClick: stop, onDragStart: event => { event.preventDefault(); stop(event) },
      onClick: event => { stop(event); void store.change(node.id, { collapsed: !node.collapsed }) },
    }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true },
      h('path', { d: folded ? 'M6 3.5 10.5 8 6 12.5' : 'M3.5 6 8 10.5 12.5 6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }))) : null,
    badge || reminder ? h('span', { className: 'alps-tree-count', title: summary }, indicator(reminder, t), badge) : null,
    state.saveFailed === node.id ? h('span', { className: 'alps-tree-error', role: 'alert', title: t('failed'), 'aria-label': t('failed') }, '!') : null)
}

// A family can straddle the native five-row pagination boundary. Fill only the
// missing members, yielding to native rows as soon as the browser mounts them.
function companion({ node, index, sortable }, state, store, t) {
  const title = node.session.title || t('untitled')
  const showMenu = event => {
    event.preventDefault()
    stop(event)
    const box = event.currentTarget.getBoundingClientRect()
    store.menu(node.id, title, event.type === 'contextmenu' ? { x: event.clientX, y: event.clientY } : { x: box.right, y: box.bottom })
  }
  return h('div', { key: node.id, role: 'treeitem', 'data-alps-companion': node.id, 'aria-selected': node.selected, className: 'alps-tree-companion',
    style: { '--alps-tree-index': index + 1, '--alps-tree-indent': treeIndent(node.depth) },
    onClick: stop, onDoubleClick: stop, onContextMenu: node.session.blank ? stop : showMenu,
    onKeyDown: event => {
      stop(event)
      if (!node.session.blank && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) showMenu(event)
    },
  }, sortable && grip(node.id, t), controls(node, state, store, t),
  h('button', { type: 'button', className: 'alps-tree-open', title, onClick: () => store.open(node.id) },
    h('span', null, title)),
  indicator(node.running ? 'running' : reminderKeys[node.reminder], t),
  !node.session.blank && h('button', { type: 'button', className: 'alps-tree-more', 'aria-label': t('more'), onClick: showMenu }, '…'))
}

export const inject = ['slots', 'configForms', 'locale', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'workspaces', 'uiWorkspace', 'contextMenus']
export function apply(ctx) {
  const form = ctx.configForms.get(SETTINGS_ENTRY)
  ctx.effect(() => ctx.locale.register(locale, dictionaries), 'session tree: translations')
  const translate = ctx.locale.bind(locale)
  const store = createTreeClient(ctx, form, undefined, (key, retry) => {
    ctx.contextMenus.notify(translate(key), false, { label: translate('retry'), run: retry, failureLabel: translate(key) })
  })
  const adapter = createSidebarAdapter(store)
  ctx.effect(() => () => { adapter.dispose(); store.dispose() }, 'session tree: rows and subscriptions')
  function Row({ sessionId, t }) {
    const marker = useRef(null)
    const [state, render] = useState(null)
    useLayoutEffect(() => adapter.mount(marker.current, sessionId, render), [sessionId])
    return h(React.Fragment, null, h('span', { hidden: true, ref: marker }),
      state?.sortable ? createPortal(grip(sessionId, t), state.row) : null,
      state?.node ? createPortal(controls(state.node, state, store, t), state.row) : null,
      state?.extras ? h('style', null, css) : null,
      state?.extras?.length ? createPortal(state.extras.map(extra => companion(extra, state, store, t)), state.group) : null)
  }
  function Menu({ sessionId, useMenuOpenState, t }) {
    const [, setOpen] = useMenuOpenState()
    const node = useSyncExternalStore(store.subscribe, store.getSnapshot).nodes.get(sessionId)
    if (!node?.creator) return null
    const item = (key, action) => h('button', { type: 'button', role: 'menuitem', className: 'alps-tree-menu',
      onClick: () => { setOpen(false); action() } }, t(key))
    return h(React.Fragment, null, h('style', null, css),
      item('parent', () => store.open(node.creator)),
      item(node.parent ? 'detach' : 'attach', () => store.change(sessionId, { detached: Boolean(node.parent) })))
  }
  for (const [name, component] of [['sidebar.session.row.trailing', Row], ['sidebar.workspaces.session.menu.item', Menu]]) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'alps-session-tree', locale }, component)), `session tree: ${name}`)
  }
}
