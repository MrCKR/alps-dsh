import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { activateEdge, surfaces } from './actions.js'
import { getMode, observeSurface } from './surface.js'
import { en, zh } from './locales.js'
import CSS from './styles.css'

const NS = 'alps-dsh.rightbar-edge'
const h = React.createElement
export const inject = ['slots', 'locale', 'sidebarRight']

function Edges({ sidebar, useRightbarSession, t }) {
  const anchor = useRef(null)
  const conversationButton = useRef(null)
  const restoreFocusFor = useRef(undefined)
  const [surface, setSurface] = useState()
  const sessionId = useRightbarSession(value => value)
  useLayoutEffect(() => observeSurface(anchor.current, sessionId, setSurface), [sessionId])
  useLayoutEffect(() => {
    if (restoreFocusFor.current === undefined) return
    if (restoreFocusFor.current === sessionId && surface?.sessionId === sessionId) {
      if (surface.mode === 'fullscreen') return
      if (surface.mode === 'closed') conversationButton.current?.focus({ preventScroll: true })
    }
    restoreFocusFor.current = undefined
  }, [sessionId, surface])

  // Anchor each button to its own content surface, including in fullscreen.
  const controls = surface?.sessionId === sessionId && surface
    ? surfaces[surface.mode].flatMap(({ side, action, direction }) => {
      const top = side === 'panel' ? surface.panelTop : surface.conversationTop
      const target = side === 'panel' ? surface.panel : surface.conversation
      if (!target || top === undefined) return []
      return [createPortal(h('button', {
        type: 'button',
        className: 'alps-rightbar-edge',
        'data-edge-side': side,
        'data-edge-mode': surface.mode,
        'data-edge-action': action,
        'data-edge-direction': direction,
        style: { '--alps-rightbar-edge-top': `${top}px` },
        title: t(action),
        'aria-label': t(action),
        ref: side === 'conversation' ? conversationButton : undefined,
        onClick: event => {
          if (!target.isConnected || target.closest('[inert]')
            || surface.column.parentElement?.matches('[data-dragging], [data-animating]')
            || surface.panel.hasAttribute('data-sidebar-right-opening')) return
          const retainFocus = action === 'restore' && event.detail === 0
          if (retainFocus) restoreFocusFor.current = sessionId
          if (!activateEdge(sidebar, sessionId, getMode(surface.panel), action) && retainFocus) {
            restoreFocusFor.current = undefined
          }
        },
      }, h('span', { 'aria-hidden': true })), target, side)]
    })
    : null
  return h(React.Fragment, null, h('style', null, CSS), h('span', { ref: anchor, hidden: true }), controls)
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'rightbar-edge: dictionary')
  const sidebar = ctx.sidebarRight
  // Fullscreen commands are version-bound controller methods; a changed Host
  // keeps its native controls and does not mount an incomplete edge control.
  if (typeof sidebar.commandTarget !== 'function' || typeof sidebar.toggleFullscreen !== 'function') return
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'alps-dsh-rightbar-edge', locale: NS,
    inject: () => ({ sidebar, hooks: { rightbarSession: sidebar.mounted } }),
  }, Edges))
}
