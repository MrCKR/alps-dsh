import React from 'react'
import { createPortal } from 'react-dom'
import { createGodotWebAnchors, godotWebFrame, showsGodotWebWallpaper } from './mount.js'
import { exitGodotWebOnEscape, presentGodotWeb, settingsPosition } from './presentation.js'
import { GodotWebFrame } from './web-frame.js'
import { loadGodotWeb } from './web-contract.js'
import { readWallpaperStrength, writeWallpaperStrength } from './strength.js'
import css from './godot-web.css'

const { createElement: h, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React
const INS = 'alpsGodotWeb'
const FRAME = 'conversation.hero.frame'
const HEADER = 'conversation.session.header.utilities'
const zh = {
  background: '背景', enter: '打开程序', exit: '返回聊天', roomTitle: 'Godot Web 程序', strength: '背景不透明度',
  unavailable: '无法加载 Godot Web 程序。检查本地导出包后重载模块。', loading: '正在加载 Godot Web 程序…',
  preferenceFailed: '未能保存背景不透明度。', retry: '重试加载',
}
const en = {
  background: 'Background', enter: 'Open program', exit: 'Back to chat', roomTitle: 'Godot Web program', strength: 'Background opacity',
  unavailable: 'Could not load the Godot Web program. Check the local export and reload the module.', loading: 'Loading Godot Web program…',
  preferenceFailed: 'Could not save background opacity.', retry: 'Retry loading',
}

function readStrength() {
  try { return readWallpaperStrength(globalThis.localStorage) } catch { return 55 }
}

function createAccess() {
  const listeners = new Set()
  let current = null
  const publish = value => { current = value; for (const listener of listeners) listener() }
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    snapshot: () => current,
    register(value) { publish(value); return () => { if (current === value) publish(null) } },
  }
}

function Controls({ anchor, t, hero }) {
  const popover = useRef(null), opener = useRef(null)
  const popoverId = useId()
  const [isOpen, setOpen] = useState(false)
  const toggle = event => {
    const panel = popover.current
    if (panel.matches(':popover-open')) { panel.hidePopover(); return }
    const trigger = event.currentTarget
    const { right, top } = settingsPosition(trigger.getBoundingClientRect(), trigger.ownerDocument.documentElement.clientWidth)
    panel.style.setProperty('--godot-settings-right', `${right}px`)
    panel.style.setProperty('--godot-settings-top', `${top}px`)
    panel.showPopover({ source: trigger })
  }
  const enter = () => {
    popover.current.hidePopover()
    anchor.enter(opener.current)
  }
  return h('div', { className: `alps-godot-entry${hero ? ' alps-godot-entry-hero' : ''}`, 'data-godot-compact': anchor.compact ? '' : undefined },
    h('button', { ref: opener, type: 'button', className: 'alps-godot-entry-trigger', onClick: toggle,
      'aria-label': t('background'), title: t('background'), 'aria-expanded': isOpen, 'aria-controls': popoverId },
      h('span', { className: 'alps-godot-entry-label' }, t('background')),
      h('span', { className: 'alps-godot-entry-icon', 'aria-hidden': true }, '▧'),
      h('span', { 'aria-hidden': true }, '▾')),
    h('div', { id: popoverId, ref: popover, popover: 'auto', className: 'alps-godot-settings', 'aria-label': t('background'), 'data-window-drag-exclude': '',
      onToggle: event => setOpen(event.nativeEvent.newState === 'open') },
      h('button', { type: 'button', className: 'alps-godot-enter', onClick: enter, disabled: !anchor.ready,
        title: t(anchor.ready ? 'enter' : anchor.failed ? 'unavailable' : 'loading') }, t('enter')),
      h('label', null, h('span', null, t('strength')), h('span', { className: 'alps-godot-strength-value', 'aria-hidden': true }, `${anchor.strength}%`),
        h('input', { type: 'range', min: 0, max: 100, 'aria-label': t('strength'), 'aria-valuetext': `${anchor.strength}%`,
          value: anchor.strength, onChange: event => anchor.change(Number(event.target.value)) })),
      !anchor.ready && h('p', { role: 'status' }, t(anchor.failed ? 'unavailable' : 'loading')),
      anchor.failed && h('button', { type: 'button', onClick: anchor.retry }, t('retry')),
      anchor.warning && h('p', { role: 'status' }, t('preferenceFailed'))))
}

function GodotWeb({ t, access, mount }) {
  const anchorTarget = useSyncExternalStore(mount.subscribe, mount.snapshot, mount.snapshot)
  const eligible = anchorTarget !== null
  const compact = anchorTarget?.compact ?? false
  const [frame, setFrame] = useState(null), [started, setStarted] = useState(false)
  const shellAnchor = useRef(null)
  const [ready, setReady] = useState(false), [full, setFull] = useState(false), [failed, setFailed] = useState(false)
  const [strength, setStrength] = useState(readStrength), [warning, setWarning] = useState(false)
  const [url, setUrl] = useState(null), [attempt, setAttempt] = useState(0)
  const dialog = useRef(null), opener = useRef(null)
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  const enter = useCallback(trigger => { opener.current = trigger; setFull(true) }, [])
  const exit = useCallback(() => setFull(false), [])
  const onReady = useCallback((working, problem = false) => { setReady(working); setFailed(problem) }, [])
  const change = useCallback(next => {
    setStrength(next)
    try { writeWallpaperStrength(globalThis.localStorage, next); setWarning(false) }
    catch { setWarning(true) }
  }, [])

  useLayoutEffect(() => {
    setFrame(godotWebFrame(shellAnchor.current))
  }, [])

  useLayoutEffect(() => {
    if (eligible) setStarted(true)
    else setFull(false)
  }, [eligible])

  useLayoutEffect(() => {
    if (!started) return
    const controller = new AbortController()
    setReady(false)
    setFailed(false)
    setUrl(null)
    void loadGodotWeb(globalThis.fetch, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])).then(
      source => { if (!controller.signal.aborted) setUrl(source) },
      () => { if (!controller.signal.aborted) setFailed(true) },
    )
    return () => controller.abort()
  }, [started, attempt])

  const anchor = useMemo(() => ({ enter, change, strength, warning, compact, ready, failed, retry }),
    [enter, change, strength, warning, compact, ready, failed, retry])
  useLayoutEffect(() => {
    if (!dialog.current) return
    if (!presentGodotWeb(dialog.current, full, opener.current)) setFull(false)
    if (!full) opener.current = null
  }, [full, frame])
  useLayoutEffect(() => {
    const node = dialog.current
    return () => { if (node?.matches(':modal')) node.close() }
  }, [frame])
  useLayoutEffect(() => {
    if (eligible) return access.register(anchor)
  }, [access, anchor, eligible])

  const wallpaper = frame && showsGodotWebWallpaper({ eligible, ready, compact, full, strength })
  const game = h('dialog', { ref: dialog, className: 'alps-godot-seat',
    'data-godot-wallpaper': wallpaper ? '' : undefined, 'data-window-drag-exclude': full ? '' : undefined,
    'data-godot-full': full ? '' : undefined, 'aria-hidden': full ? undefined : true,
    'aria-label': full ? t('roomTitle') : undefined, 'aria-keyshortcuts': full ? 'Escape' : undefined,
    onCancel: event => { if (full) { event.preventDefault(); exit() } },
    onKeyDownCapture: full ? event => exitGodotWebOnEscape(event, exit) : undefined,
    style: { '--godot-strength': strength / 100 } },
    url && h(GodotWebFrame, { key: attempt, url, active: full, title: t('roomTitle'), onReady, onExit: exit }),
    full && h('button', { type: 'button', className: 'alps-godot-exit', onClick: exit }, t('exit')))

  return h(React.Fragment, null,
    h('style', null, css),
    h('span', { ref: shellAnchor, hidden: true }),
    frame ? createPortal(game, frame) : game,
  )
}

function ChatAnchor({ children, hero, t, access, mount }) {
  const probe = useRef(null)
  const anchor = useSyncExternalStore(access.subscribe, access.snapshot, access.snapshot)
  useLayoutEffect(() => {
    const node = probe.current, body = node.closest('[data-conversation-content]')
    const parent = body?.parentElement
    const phase = parent?.matches('[data-phase]')
      ? parent
      : parent?.matches('[data-slot-factory="conversation.content"]') && parent.parentElement?.matches('[data-phase]')
        ? parent.parentElement
        : null
    if (!phase) return
    let registration
    function measure() {
      if (node.offsetWidth > 0) {
        const compact = body.clientWidth < 440
        if (registration) registration.resize(compact)
        else registration = mount.register(compact)
      } else if (registration) {
        registration.dispose()
        registration = undefined
      }
    }
    const resize = new node.ownerDocument.defaultView.ResizeObserver(measure)
    resize.observe(node)
    resize.observe(body)
    measure()
    return () => { resize.disconnect(); registration?.dispose() }
  }, [mount])
  return h(React.Fragment, null,
    h('span', { ref: probe, className: 'alps-godot-scope', 'aria-hidden': true }),
    children,
    hero && anchor && h(Controls, { anchor, t, hero: true }),
  )
}

export const inject = ['slots', 'locale']
export function apply(ctx) {
  const access = createAccess()
  const mount = createGodotWebAnchors()
  ctx.effect(() => ctx.locale.register(INS, { zh, en }), 'godot-web: dictionary')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'alps-godot-web-runtime', locale: INS },
    props => h(GodotWeb, { ...props, access, mount })))
  ctx.slots.inject(FRAME, () => ctx.slots.register({ name: FRAME, id: 'alps-godot-web', order: -60, locale: INS },
    props => h(ChatAnchor, { ...props, access, mount })))
  ctx.slots.inject(HEADER, () => ctx.slots.register({ name: HEADER, id: 'alps-godot-web-edit', order: 50, locale: INS },
    function HeaderEdit({ t }) {
      const anchor = useSyncExternalStore(access.subscribe, access.snapshot, access.snapshot)
      return anchor ? h(Controls, { anchor, t }) : null
    }))
}
