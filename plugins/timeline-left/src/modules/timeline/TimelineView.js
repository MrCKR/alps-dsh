import React from 'react'
import { MAX_RECORDS, DOCK_MIN_PANEL, DOCK_MAX_PANEL, STORAGE_COLLAPSED } from './constants.js'
import { clip, summarize, clockLabel, elapsedLabel } from './records.js'
import { animateRecordArrival, appendedRecordIds } from './motion.js'
import CSS from './styles.css'
const h = React.createElement
const { useCallback, useEffect, useLayoutEffect, useRef, useState } = React

/** The timeline panel and its collapse geometry. */
function RunTimelinePanel(props) {
  const { model, t, hero } = props
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_COLLAPSED) === '1'
    } catch {
      return false
    }
  })
  // Fail closed until the browser has resolved the actual content edge.
  const [geometry, setGeometry] = useState({ mode: 'hidden', width: 0, bottom: 8 })
  const [expanded, setExpanded] = useState(() => new Set())
  const [following, setFollowing] = useState(true)
  const [pending, setPending] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [actionError, setActionError] = useState('')
  const [visibleCount, setVisibleCount] = useState(MAX_RECORDS)
  const pagingRef = useRef(false)
  const historyAnchorRef = useRef(null)
  const previousModelRef = useRef(model)
  const [now, setNow] = useState(() => Date.now())
  const anchorRef = useRef(null)
  const listRef = useRef(null)

  const running = model.running
  const records = model.records.slice(-visibleCount)
  const lastRecord = records.length === 0 ? undefined : records[records.length - 1]
  const activeTurn = model.turns.length === 0 ? undefined : model.turns[model.turns.length - 1]
  const turnStatus = new Map(model.turns.map(turn => [turn.turn, turn]))

  // One clock while a turn runs; the panel shows elapsed wall time only for
  // spans the log actually opened.
  useEffect(() => {
    if (!running) return undefined
    setNow(Date.now())
    const timer = window.setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { window.clearInterval(timer) }
  }, [running])

  // Measure our own CSS ruler on the host's shared content-width axis.
  // Never parse a CSS length expression such as clamp(...) as a number.
  // The native chat-flow slot controls visibility; other views stay empty.
  useLayoutEffect(() => {
    // Measure from an anchor that renders in every state, so a collapsed
    // panel still knows whether its gutter could hold it.
    const element = anchorRef.current
    if (element === null) return undefined
    const host = element.closest('[data-conversation-content]')
    if (host === null) return undefined
    // The frame slot also mounts inside the right Sidebar's subagent chat.
    // That column is not the main conversation, so the panel never appears
    // there regardless of how much room it happens to have.
    const inRightbar = element.closest('[data-rightbar-col]') !== null
    const measure = () => {
      const hostRect = host.getBoundingClientRect()
      const contentRect = element.getBoundingClientRect()
      const gutter = Number.isFinite(contentRect.left) && contentRect.width > 0
        ? Math.max(0, contentRect.left - hostRect.left)
        : 0
      // Measure the actual sticky composer boundary. Its height variable
      // is published asynchronously and can be absent on the first pass;
      // using the visible boundary also includes its gradient band.
      let bottom = 8
      const composer = host.querySelector('[data-composer-seat]')
      if (composer !== null) {
        const composerRect = composer.getBoundingClientRect()
        if (composerRect.height > 0) {
          bottom = Math.max(8, Math.ceil(hostRect.bottom - composerRect.top + 8))
        }
      }
      // Keep the column's own resize handles clear: they sit 24px outside
      // the content column and the panel must not cover that strip.
      const available = Math.max(0, gutter - 48)
      // Narrow columns have no timeline, overlay, or collapsed toggle.
      const mode = !inRightbar && available >= DOCK_MIN_PANEL ? 'dock' : 'hidden'
      const width = mode === 'dock' ? Math.floor(Math.min(DOCK_MAX_PANEL, available)) : 0
      setGeometry(previous => (previous.mode === mode && previous.width === width && previous.bottom === bottom
        ? previous
        : { mode, width, bottom }))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    observer.observe(element)
    // The scrollport's outer size stays constant as the draft grows.
    // Observe the composer itself so its first layout and every resize
    // update the clearance before the panel can sit under its gradient.
    const composer = host.querySelector('[data-composer-seat]')
    if (composer !== null) observer.observe(composer)
    const scroller = host.querySelector('[data-conversation-scroll]')
    if (scroller !== null) observer.observe(scroller)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [model.sessionId, collapsed, hero, records.length > 0])

  const stickToBottom = useCallback((smooth) => {
    const list = listRef.current
    if (list === null) return
    list.scrollTop = list.scrollHeight
    if (smooth === true && typeof list.scrollTo === 'function') {
      list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' })
    }
  }, [])

  useLayoutEffect(() => {
    const list = listRef.current
    const anchor = historyAnchorRef.current
    if (list !== null && anchor !== null && records[0]?.id !== anchor.firstId) {
      list.scrollTop = anchor.top + list.scrollHeight - anchor.height
      historyAnchorRef.current = null
    } else if (following && anchor === null) {
      stickToBottom(false)
    }
    const previous = previousModelRef.current
    if (previous !== model && previous.sessionId === model.sessionId && anchor === null) {
      if (following) animateRecordArrival(list, appendedRecordIds(previous.records, model.records))
      else setPending(true)
    }
    previousModelRef.current = model
  }, [model, visibleCount, following, stickToBottom, collapsed, geometry.mode])

  const onScroll = () => {
    const list = listRef.current
    if (list === null) return
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24
    if (atBottom) {
      setFollowing(true)
      setPending(false)
    } else {
      setFollowing(false)
      if (list.scrollTop < 24) loadOlder()
    }
  }

  const toggleRecord = (id) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const loadOlder = () => {
    if (pagingRef.current) return
    const list = listRef.current
    if (visibleCount >= model.records.length && !model.hasMore) return
    if (list !== null) historyAnchorRef.current = { top: list.scrollTop, height: list.scrollHeight, firstId: records[0]?.id }
    if (visibleCount < model.records.length) {
      setVisibleCount(count => count + MAX_RECORDS)
      return
    }
    pagingRef.current = true
    setLoadingOlder(true)
    setVisibleCount(count => count + MAX_RECORDS)
    Promise.resolve().then(() => props.loadOlder()).catch(error => {
      historyAnchorRef.current = null
      setActionError(String(error.message || error))
    }).finally(() => {
      pagingRef.current = false
      setLoadingOlder(false)
    })
  }

  if (hero === true) return null
  if (model.sessionId === undefined || records.length === 0) return null

  const showPanel = geometry.mode === 'dock' && !collapsed
  const showChip = geometry.mode === 'dock'
  const setDockCollapsed = (next) => {
    setCollapsed(next)
    try {
      window.localStorage.setItem(STORAGE_COLLAPSED, next ? '1' : '0')
    } catch {
      // A blocked storage write must not break the toggle.
    }
  }
  const toggle = () => { setDockCollapsed(!collapsed) }

  // The chip is the collapsed/closed affordance and sits where the panel's
  // corner would; the open panel's own header button collapses it again.
  const chip = showChip && !showPanel
    ? h('button', {
      type: 'button',
      className: 'dshrt-rail',
      title: t('panel.expand'),
      'aria-label': t('panel.expand'),
      'aria-expanded': 'false',
      onClick: toggle,
    }, h('span', { className: 'dshrt-raildot', 'data-status': running ? 'running' : 'idle' }))
    : null

  // The hidden anchor is always mounted, so the measuring effect keeps
  // running while the chip or panel comes and goes.
  const anchor = h('span', { ref: anchorRef, className: 'dshrt-anchor', 'aria-hidden': 'true' })

  const width = geometry.width
  const style = { width: `${width}px`, bottom: `${geometry.bottom}px` }
  const footerSummary = h('div', { className: 'dshrt-footmeta' },
    activeTurn === undefined ? null : h('span', null, t('panel.turn', { n: activeTurn.turn })),
    activeTurn === undefined || activeTurn.startedAt === 0 ? null
      : h('span', null, elapsedLabel(activeTurn.startedAt, activeTurn.endedAt || (running ? now : activeTurn.startedAt))),
    h('button', {
      type: 'button', className: 'dshrt-icon',
      title: t('panel.collapse'), 'aria-label': t('panel.collapse'),
      'aria-expanded': 'true', onClick: toggle,
    }, '–'),
  )

  const currentActivity = running && lastRecord !== undefined && lastRecord.status === 'running'
    ? h('div', { className: 'dshrt-current' },
      h('span', { className: 'dshrt-dot', 'data-status': 'running' }),
      h('span', { className: 'dshrt-currenttext' }, summarize(lastRecord.title === '' ? lastRecord.kind : lastRecord.title, 90)))
    : null

  const rows = []
  let previousTurn = -1
  for (const record of records) {
    if (record.turn !== previousTurn && record.turn > 0) {
      previousTurn = record.turn
      const turn = turnStatus.get(record.turn)
      const status = turn === undefined ? 'running' : turn.status
      rows.push(h('div', { className: 'dshrt-turnhead', key: `turn:${record.turn}` },
        h('span', { className: 'dshrt-turnlabel' }, t('panel.turn', { n: record.turn })),
        h('span', { className: 'dshrt-turnstatus', 'data-status': status }, t(`status.${status}`)),
        turn !== undefined && turn.endedAt > 0
          ? h('span', { className: 'dshrt-turnline' }, elapsedLabel(turn.startedAt, turn.endedAt))
          : null,
      ))
    }
    const isOpen = expanded.has(record.id)
    const hasDetail = (record.detail !== undefined && record.detail !== '')
      || (record.reasoning !== undefined && record.reasoning !== '')
      || (record.result !== undefined && record.result !== '')
    const fileAction = record.navigation && (record.navigation.kind === 'read'
      || (record.status === 'done' && (record.navigation.kind === 'write' || record.navigation.diffs?.length > 0)))
    const actionable = fileAction || hasDetail
    const activate = () => {
      if (fileAction) {
        try { props.openRecord(model.sessionId, record); setActionError('') }
        catch (error) { setActionError(error.message || t('file.openFailed')) }
      } else if (hasDetail) toggleRecord(record.id)
    }
    rows.push(h('div', {
      key: record.id,
      className: 'dshrt-row',
      'data-kind': record.kind,
      'data-record-id': record.id,
      'aria-expanded': hasDetail && !fileAction ? isOpen : undefined,
      'data-expandable': actionable ? 'true' : 'false',
      title: fileAction ? record.navigation.path : undefined,
      onClick: actionable ? activate : undefined,
      role: actionable ? 'button' : undefined,
      tabIndex: actionable ? 0 : undefined,
      onKeyDown: actionable
        ? (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activate()
          }
        }
        : undefined,
    },
    h('span', { className: 'dshrt-dot', 'data-status': record.status }),
    h('span', { className: 'dshrt-body' },
      h('span', { className: 'dshrt-rowhead' },
        h('span', { className: 'dshrt-kind' }, t(`kind.${record.kind}`)),
        record.kind === 'tool'
          ? h('span', { className: 'dshrt-action', title: record.title }, record.title || '…')
          : null,
        h('span', { className: 'dshrt-inline-meta' },
          record.duration === undefined ? null : h('span', null, elapsedLabel(0, record.duration)),
          h('span', { className: 'dshrt-time' }, clockLabel(record.time)),
        ),
      ),
      (record.kind === 'tool' ? record.subject : record.title || summarize(record.detail || record.reasoning || '…'))
        ? h('span', { className: 'dshrt-summaryline' },
          h('span', {
            className: 'dshrt-subject',
            title: record.kind === 'tool' ? record.subject : record.title,
          }, record.kind === 'tool' ? record.subject : record.title || summarize(record.detail || record.reasoning || '…')),
          hasDetail && record.kind !== 'tool'
            ? h('span', { className: 'dshrt-hint', 'data-open': isOpen, 'aria-hidden': true }, '▸')
            : null,
        )
        : null,
      isOpen
        ? h('span', { className: 'dshrt-detail' },
          record.reasoning !== undefined && record.reasoning !== ''
            ? h('span', { className: 'dshrt-detailblock' },
              h('span', { className: 'dshrt-detaillabel' }, t('detail.reasoning')),
              h('pre', { className: 'dshrt-pre' }, clip(record.reasoning)))
            : null,
          record.detail !== undefined && record.detail !== ''
            ? h('span', { className: 'dshrt-detailblock' },
              h('span', { className: 'dshrt-detaillabel' }, record.kind === 'tool' ? t('detail.arguments') : t('detail.output')),
              h('pre', { className: 'dshrt-pre' }, clip(record.detail)))
            : null,
          record.result !== undefined && record.result !== ''
            ? h('span', { className: 'dshrt-detailblock' },
              h('span', { className: 'dshrt-detaillabel' }, t('detail.result')),
              h('pre', { className: 'dshrt-pre' }, clip(record.result)))
            : null,
        )
        : null,
    )))
  }

  // The panel and chip lead the wrapped scroll body; the anchor keeps the
  // measuring effect alive in every other state.
  return h(React.Fragment, null,
    h('style', null, CSS),
    chip,
    anchor,
    showPanel
      ? h('div', {
        className: 'dshrt-layer',
        role: 'complementary',
        'aria-label': t('panel.title'),
      },
      h('div', { className: 'dshrt-panel', style },
        currentActivity,
        h('div', {
          className: 'dshrt-list',
          ref: listRef,
          onScroll,
          role: 'log',
          'aria-label': t('panel.title'),
          'aria-busy': loadingOlder,
        },
        rows.length === 0
          ? h('div', { className: 'dshrt-empty' }, t('panel.empty'))
          : rows,
        ),
        actionError ? h('div', { className: 'dshrt-action-error', role: 'alert' }, actionError) : null,
        h('div', { className: 'dshrt-footer' }, footerSummary),
        !following
          ? h('button', {
            type: 'button', className: 'dshrt-jump',
            'data-pending': pending ? 'true' : undefined,
            title: t('panel.jumpLatest'), 'aria-label': t('panel.jumpLatest'),
            onClick: () => { setFollowing(true); setPending(false); stickToBottom(true) },
          }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
            strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M12 4v16M5 13l7 7 7-7' })))
          : null,
      ),
      )
      : null,
  )
}

export { RunTimelinePanel }
