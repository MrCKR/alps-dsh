import React from 'react'
import { NS } from './constants.js'
import CSS from './styles.css'
const h = React.createElement

function createFilePreview(ctx, timeline) {
  const ID = '@local/dsh-timeline-left/edit-diff'
  const KIND = 'run-timeline-edit'
  const PREFIX = 'dsh-resource://run-timeline-edit/session/'
  const retained = new Map()
  const t = ctx.locale.bind(NS)
  const parse = address => {
    if (typeof address !== 'string' || !address.startsWith(PREFIX)) return undefined
    const parts = address.slice(PREFIX.length).split('/')
    if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return undefined
    try { return { sessionId: decodeURIComponent(parts[0]), seq: Number(parts[1]) } } catch { return undefined }
  }
  ctx.sidebarRightTabs.register({
    id: ID, kind: KIND, patterns: [PREFIX + '**'], priority: 'extension',
    canOpen: address => parse(address) !== undefined, title: () => t('diff.title'),
  })
  function DiffBody({ useTabInfo, sessionId, t }) {
    const { tab } = useTabInfo()
    const coordinates = parse(tab.contentId)
    const record = coordinates?.sessionId === sessionId ? retained.get(tab.contentId) : undefined
    if (!record) return h('div', { className: 'dshrt-diff-empty' }, t('diff.unavailable'))
    return h('div', { className: 'dshrt-diff' }, h('style', null, CSS),
      h('div', { className: 'dshrt-diff-path' }, record.path),
      ...record.diffs.map((diff, index) => {
        const before = (diff.oldText ?? '').split('\n')
        const after = diff.newText.split('\n')
        let prefix = 0
        while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
        let suffix = 0
        while (suffix < before.length - prefix && suffix < after.length - prefix
          && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
        const lines = [
          ...before.slice(0, prefix).map(value => ['context', ' ', value]),
          ...before.slice(prefix, before.length - suffix).map(value => ['removed', '−', value]),
          ...after.slice(prefix, after.length - suffix).map(value => ['added', '+', value]),
          ...after.slice(after.length - suffix).map(value => ['context', ' ', value]),
        ]
        return h('section', { key: index, className: 'dshrt-diff-hunk' },
          h('div', { className: 'dshrt-diff-caption' }, diff.path + ' · #' + (index + 1)),
          h('pre', null, ...lines.map(([kind, mark, value], i) => h('div', {
            key: i, className: 'dshrt-diff-line', 'data-kind': kind,
          }, h('span', { className: 'dshrt-diff-sign', 'aria-hidden': true }, mark), value || ' '))))
      }))
  }
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, locale: NS,
  }, DiffBody))
  ctx.effect(() => () => retained.clear())
  return (sessionId, record) => {
    if (timeline.source.getSnapshot().sessionId !== sessionId
      || ctx.sidebarRight.mounted.getSnapshot() !== sessionId) throw new Error(t('file.openFailed'))
    const nav = record.navigation
    if (nav.kind === 'edit' && nav.diffs?.length) {
      const address = PREFIX + encodeURIComponent(sessionId) + '/' + nav.resultSeq
      retained.set(address, { path: nav.path, diffs: nav.diffs })
      ctx.sidebarRight.openResource(address, { kind: KIND, destination: 'sidebar' })
    } else {
      let path = nav.path.replace(/\\/g, '/')
      const binding = ctx.sessions.binding(sessionId)
      const cwd = binding?.session.projections.faceOf('workingDirectory').getSnapshot()
      if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(path) && typeof cwd === 'string' && cwd) {
        path = cwd.replace(/\\/g, '/').replace(/\/$/, '') + '/' + path
      }
      const encoded = path.replace(/^(?:\.\/)+/, '').split('/').map(part => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/')
      const address = 'dsh-resource://file/session/' + encodeURIComponent(sessionId) + '/' + encoded
      ctx.sidebarRight.openResource(address, { destination: 'sidebar', params: { line: nav.line } })
    }
  }
}

export { createFilePreview }
