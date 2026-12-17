import React, { useCallback, useMemo } from 'react'
import { address, decode, fileAddress, prefix, previewPlacement, route } from './model.js'
import { DiffView } from './diff-client.js'
import { Panel } from './panel.jsx'

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']
const slot = 'sidebar.right.pane.tab'
const ns = 'alpsGitSidebar'
const diffKind = 'alps-git-diff'
function Body({ sessionId, useSessions, useTabInfo, t: translate, changes, sidebarRight }) {
  const cwd = useSessions(state => state.byId[sessionId]?.cwd)
  const { tab, panel } = useTabInfo()
  const t = useCallback((zh, en) => translate('language') === 'zh' ? zh : en, [translate])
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
  function open(data, mode) {
    const placement = previewPlacement({ sidebarRight, sessionId, panel, fromDiff: tab.kind === diffKind })
    if (mode === 'diff') return tab.actions.openResource(address(data), { kind: diffKind, ...placement })
    const native = fileAddress(sessionId, data)
    if (native) tab.actions.openResource(native, placement)
  }
  if (tab.kind === diffKind) return request ? <DiffView key={cwd} request={request} call={diffCall} onChange={notify} openFile={() => open(request)} t={t}/> : <p>{t('无法打开差异','Invalid diff address')}</p>
  return <Panel key={cwd} {...{ sessionId, cwd, tab, call, changes, t, open }}/>
}
export function apply(ctx) {
  const changes = new EventTarget()
  ctx.effect(() => ctx.locale.register(ns, {
    zh: { language: 'zh', title: '源代码管理', description: 'Git 更改、分支与提交图' },
    en: { language: 'en', title: 'Source Control', description: 'Git changes, branches and graph' },
  }))
  const t = ctx.locale.bind(ns)
  for (const definition of [
    { kind: 'alps-git', title: () => t('title'), keepMounted: true,
      guide: [{ id: 'git', order: 25, title: () => t('title'), description: () => t('description') }] },
    { kind: diffKind, patterns: [prefix + '**'], canOpen: value => !!decode(value), title: value => {
      const data = decode(value)
      return (data?.path.split('/').pop() || 'Git') + ' · ' + (data?.commit?.slice(0, 7) || (data?.staged ? 'Index' : 'Diff'))
    } },
  ]) {
    const id = '@local/alps-dsh/' + definition.kind
    ctx.effect(() => ctx.sidebarRightTabs.register({ id, ...definition }))
    ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key: id, locale: ns, inject: () => ({ changes, sidebarRight: ctx.sidebarRight }) }, Body)))
  }
}
