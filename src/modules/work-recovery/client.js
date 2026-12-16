import { createElement as h, Fragment, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createRecoveryClient, orderedRows, selectable, sessionTarget } from './client-runtime.js'
import { zh, en } from './client-locales.js'
import styles from './client.css'

const locale = 'alpsRecovery'
const icon = path => h('svg', {
  'aria-hidden': true, viewBox: '0 0 16 16', fill: 'none', width: 15, height: 15,
  stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
}, h('path', { d: path }))
const btn = (label, onClick, disabled, kind = '') => h('button', {
  type: 'button', onClick, disabled, className: kind ? 'awr-btn ' + kind : 'awr-btn',
}, label)

function counts(items) {
  let eligible = 0, attention = 0, resumed = 0, skipped = 0, failed = 0
  for (const item of items) {
    if (selectable(item)) eligible++
    else if (item.state === 'pending' || item.state === 'uncertain') attention++
    else if (item.state === 'resumed') resumed++
    else if (item.state === 'skipped') skipped++
    else if (item.state === 'failed') failed++
  }
  return { eligible, attention, resumed, skipped, failed }
}

function toastMessage(data, error, t) {
  if (error) return t(error === 'navigationError' ? 'navigationError' : 'failedAction')
  const c = counts(data.items)
  if (data.phase === 'review') {
    if (c.eligible && c.attention) return t('reviewMixed', { n: c.eligible, attention: c.attention })
    if (c.eligible) return t('reviewSummary', { n: c.eligible })
    return t('reviewAttention', { attention: c.attention || data.items.length })
  }
  if (data.phase === 'restoring') return t('restoringSummary', { n: c.eligible || data.items.length })
  const needsLook = c.attention + c.failed
  if (needsLook) return t('doneAttention', { resumed: c.resumed, attention: needsLook })
  if (c.resumed && c.skipped) return t('doneSkipped', { resumed: c.resumed, skipped: c.skipped })
  if (c.resumed) return t('doneAll', { resumed: c.resumed })
  return t('doneEmpty')
}

function RecoveryDetails({ store, state, t }) {
  const ref = useRef(null)
  const heading = useId()
  const { data, busy, error } = state
  const c = counts(data.items)
  const locked = Boolean(busy && busy !== 'status')
  useLayoutEffect(() => {
    const dialog = ref.current
    const previous = dialog.ownerDocument.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (previous?.isConnected) previous.focus?.({ preventScroll: true })
    }
  }, [])
  return h('dialog', {
    ref, className: 'awr-dialog', 'aria-labelledby': heading,
    onCancel: event => { event.preventDefault(); if (!locked) store.close() },
    onClick: event => { if (event.target === ref.current && !locked) store.close() },
  }, h('section', { 'aria-busy': Boolean(busy) },
    h('header', null,
      h('h2', { id: heading }, t(data.phase)),
      h('button', { type: 'button', disabled: locked, className: 'awr-icon', onClick: store.close, 'aria-label': t('close') }, icon('M4 4l8 8 M12 4 4 12'))),
    h('ul', { className: 'awr-list' }, orderedRows(data.items).map(({ item, level }) => {
      const title = item.title || item.id
      return h('li', { key: item.id, style: { '--awr-level': Math.min(3, level) } },
        h('span', { className: 'awr-meta' },
          h('span', { className: 'awr-name', title }, title),
          h('span', { className: 'awr-detail' }, t(item.kind), item.reason ? ' · ' + item.reason : '')),
        h('span', { className: 'awr-state', 'data-state': item.state }, t(item.state)),
        h('button', {
          type: 'button', className: 'awr-icon', title: t('inspect'), 'aria-label': `${t('inspect')} · ${title}`,
          disabled: locked, onClick: () => store.jump(item.id),
        }, icon('M4.5 11.5 11.5 4.5 M5.5 4.5h6v6')))
    })),
    error && h('p', { className: 'awr-error', role: 'alert' }, t(error === 'navigationError' ? 'navigationError' : 'failedAction')),
    h('footer', null,
      data.phase === 'review' && c.eligible > 0
        ? h(Fragment, null, btn(t('ignore'), store.dismiss, locked), btn(t('resumeAll'), store.resume, locked, 'awr-primary'))
        : btn(t('gotIt'), store.dismiss, locked, 'awr-primary'))))
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']
export function apply(ctx) {
  const browser = globalThis.window
  if (!browser?.document) return
  const list = () => ctx.sessions.list.getSnapshot()
  ctx.effect(() => ctx.locale.register(locale, { zh, en }), 'work recovery: locale')
  const store = createRecoveryClient({
    navigate(id, items) {
      const target = sessionTarget(id, items, list())
      if (!target) throw new Error('Missing subagent parent')
      ctx.uiWorkspace.openSession(target)
    },
  })
  function Overlay({ t }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const { data, open, notice, busy, error } = state
    if (!data || data.phase === 'live' || (!open && !notice)) return null
    const c = counts(data.items)
    const locked = Boolean(busy && busy !== 'status')
    const showDetails = data.phase === 'review' || c.attention + c.failed > 0
    return h(Fragment, null, h('style', null, styles), open
      ? h(RecoveryDetails, { store, state, t, key: data.ticket ?? 'details' })
      : h('aside', { className: 'awr-toast', role: 'status' },
        h('span', null, toastMessage(data, error, t)),
        data.phase === 'review' && c.eligible > 0 && btn(t('resumeAll'), store.resume, locked, 'awr-primary'),
        showDetails && btn(t('details'), store.open, locked, 'awr-link'),
        h('button', { type: 'button', className: 'awr-icon', disabled: locked, 'aria-label': t('close'), onClick: store.dismiss }, icon('M4 4l8 8 M12 4 4 12'))))
  }
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'alps-work-recovery', locale, order: 65 }, Overlay)), 'work recovery: shell.overlay')
  ctx.effect(() => {
    const reset = ctx.on('connection/reset', store.status)
    void store.start()
    return () => {
      reset()
      store.dispose()
    }
  }, 'work recovery: Host status')
}
