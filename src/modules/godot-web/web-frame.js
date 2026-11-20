import React from 'react'
import { exitGodotWebOnEscape } from './presentation.js'

const { createElement: h, useRef, useLayoutEffect } = React

export function GodotWebFrame({ url, active, title, onReady, onExit }) {
  const frame = useRef(null)
  useLayoutEffect(() => {
    const node = frame.current
    let observer
    const timer = setTimeout(() => {
      observer?.disconnect()
      onReady(false, true)
    }, 35000)
    const report = (ready, problem) => {
      observer?.disconnect()
      clearTimeout(timer)
      onReady(ready, problem)
    }
    function loaded() {
      observer?.disconnect()
      onReady(false)
      try {
        const inside = node.contentDocument
        if (!inside || !inside.querySelector('canvas#canvas')) {
          report(false, true)
          return
        }
        const check = () => {
          const notice = inside.querySelector('#status-notice')
          if (!inside.querySelector('#status')) report(true)
          else if (notice?.textContent.trim() && notice.style.display !== 'none') report(false, true)
        }
        observer = new node.ownerDocument.defaultView.MutationObserver(check)
        observer.observe(inside.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
        check()
      } catch { report(false, true) }
    }
    node.addEventListener('load', loaded)
    return () => {
      node.removeEventListener('load', loaded)
      observer?.disconnect()
      clearTimeout(timer)
    }
  }, [url, onReady])
  useLayoutEffect(() => {
    const node = frame.current
    node.inert = !active
    if (!active) return
    const window = node.ownerDocument.defaultView
    const handleKey = event => exitGodotWebOnEscape(event, onExit)
    let keyboardTarget
    function listen() {
      keyboardTarget?.removeEventListener('keydown', handleKey, true)
      keyboardTarget = node.contentWindow
      keyboardTarget?.addEventListener('keydown', handleKey, true)
    }
    listen()
    node.addEventListener('load', listen)
    const id = window.requestAnimationFrame(() => node.contentDocument?.querySelector('canvas#canvas')?.focus({ preventScroll: true }))
    return () => {
      window.cancelAnimationFrame(id)
      node.removeEventListener('load', listen)
      keyboardTarget?.removeEventListener('keydown', handleKey, true)
    }
  }, [active, onExit])
  return h('div', { className: 'alps-godot-web-stage' },
    h('iframe', { ref: frame, src: url, title, sandbox: 'allow-scripts allow-same-origin', tabIndex: active ? 0 : -1,
      'aria-hidden': active ? undefined : true, 'data-active': active ? 'true' : 'false' }))
}
