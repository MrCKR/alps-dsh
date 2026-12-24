import React, { useLayoutEffect, useRef } from 'react'
import { createHistoryCursor, sentMessages } from './history.js'

const SLOT = 'conversation.composer.dock'
// DSH 0.2.2 has no public hook for bare composer arrow keys; verified on rc.3 and rc.5.
const COMPOSER = '[data-composer-seat]'
const EDITOR = '[data-composer-input][contenteditable="true"][data-phase="plain"]'

function HistoryKeys({ useChat, useInput, inputActions, cursors }) {
  const marker = useRef(null)
  const latest = useRef({ chat: undefined, input: undefined })
  useChat(snapshot => { latest.current.chat = snapshot; return 0 })
  useInput(snapshot => { latest.current.input = snapshot; return 0 })

  useLayoutEffect(() => {
    const seat = marker.current?.closest(COMPOSER)
    if (!seat || typeof inputActions?.captureInsertion !== 'function' || typeof inputActions.setDraft !== 'function') return
    let cursor = cursors.get(inputActions)
    if (!cursor) {
      cursor = createHistoryCursor()
      cursors.set(inputActions, cursor)
    }
    function editorOf(event) {
      const editor = event.target?.closest?.(EDITOR)
      return editor?.closest(COMPOSER) === seat ? editor : null
    }
    function onInput(event) {
      if (editorOf(event)) cursor.reset()
    }
    function keydown(event) {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const editor = editorOf(event)
      if (!editor || editor.ownerDocument.activeElement !== editor || editor.matches('[data-composer-composing], [aria-disabled="true"]')) return
      if (seat.querySelector('[data-composer-overlay] [role="listbox"]')) return
      const { chat, input } = latest.current ?? {}
      if (input?.phase !== 'plain' || input.occurrences.length || input.attachmentIds.length || editor.querySelector('[data-composer-quote]')) return
      const selection = inputActions.captureInsertion()
      if (selection.start !== selection.end || selection.draftRev !== input.draftRev) return
      const direction = event.key === 'ArrowUp' ? 'older' : 'newer'
      const next = cursor.move(direction, () => sentMessages(chat), input.draft, selection.start === 0)
      if (next === undefined) return
      event.preventDefault()
      event.stopPropagation()
      if (next !== input.draft) inputActions.setDraft(next)
    }
    // Leave an open suggestion list to the host; otherwise handle history before Lexical moves the caret.
    seat.addEventListener('keydown', keydown, true)
    seat.addEventListener('beforeinput', onInput)
    return () => {
      seat.removeEventListener('keydown', keydown, true)
      seat.removeEventListener('beforeinput', onInput)
    }
  }, [inputActions, cursors])
  return React.createElement('span', { ref: marker, hidden: true })
}

function ComposerHistory(props) {
  if (!props.sessionId || typeof props.useChat !== 'function' || typeof props.useInput !== 'function') return null
  return React.createElement(HistoryKeys, { ...props, key: props.sessionId })
}

export const inject = ['slots']
export function apply(ctx) {
  const cursors = new WeakMap()
  ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: 'alps-dsh-input-history' },
    props => React.createElement(ComposerHistory, { ...props, cursors })))
}
