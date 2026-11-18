import React, { useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

export function Button({ size = 'md', variant = 'default', className = '', children, ...props }) {
  return <button type="button" {...props} className={`my-dsh-rewind-button my-dsh-rewind-button--${size} my-dsh-rewind-button--${variant} ${className}`}>{children}</button>
}

export function Tooltip({ label, children }) {
  return React.isValidElement(children)
    ? React.cloneElement(children, { title: children.props.title ?? label })
    : <span title={label}>{children}</span>
}

const modalStack = []
const focusableSelector = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

/** DOM-only helper, also used to test keyboard handling without a React runtime. */
export function manageModalFocus(dialog, close, doc = document) {
  const previous = doc.activeElement
  const token = {}
  modalStack.push(token)
  const top = () => modalStack.at(-1) === token
  const focusable = () => [...dialog.querySelectorAll(focusableSelector)]
    .filter(node => !node.disabled && !node.hidden && node.getAttribute('aria-hidden') !== 'true' && node.getClientRects().length)
  const focusFirst = () => (focusable()[0] ?? dialog).focus()
  function keydown(event) {
    if (!top()) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'Tab') {
      const items = focusable(), first = items[0], last = items.at(-1)
      if (!first) { event.preventDefault(); dialog.focus() }
      else if (event.shiftKey && (doc.activeElement === first || !dialog.contains(doc.activeElement))) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (doc.activeElement === last || !dialog.contains(doc.activeElement))) {
        event.preventDefault(); first.focus()
      }
    }
  }
  function focusin(event) {
    if (top() && !dialog.contains(event.target)) focusFirst()
  }
  doc.addEventListener('keydown', keydown, true)
  doc.addEventListener('focusin', focusin, true)
  focusFirst()
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const wasTop = top()
    modalStack.splice(modalStack.indexOf(token), 1)
    doc.removeEventListener('keydown', keydown, true)
    doc.removeEventListener('focusin', focusin, true)
    if (wasTop && previous?.isConnected) previous.focus()
  }
}

export function Modal({ open, title, closeLabel = '关闭', onClose, footer, children }) {
  const titleId = useId(), dialogRef = useRef(null), closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => {
    if (!open || !dialogRef.current) return
    return manageModalFocus(dialogRef.current, () => closeRef.current?.())
  }, [open])
  if (!open || typeof document === 'undefined') return null
  return createPortal(
    <div className="my-dsh-rewind-backdrop" onClick={event => {
      if (event.target === event.currentTarget) closeRef.current?.()
    }}>
      <section ref={dialogRef} className="my-dsh-rewind-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header className="my-dsh-rewind-modal-header">
          <h2 id={titleId}>{title}</h2>
          <Button variant="ghost" aria-label={closeLabel} onClick={() => closeRef.current?.()}>×</Button>
        </header>
        <div className="my-dsh-rewind-modal-body">{children}</div>
        {footer && <footer className="my-dsh-rewind-modal-footer">{footer}</footer>}
      </section>
    </div>, document.body,
  )
}
