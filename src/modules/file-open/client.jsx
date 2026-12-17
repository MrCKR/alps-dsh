import React, { useEffect, useId, useRef, useState } from 'react'
import { createFace, isHtml, labels } from './model.js'

export const inject = ['slots','locale','remote','remote.desktopFiles']
const slot = 'sidebar.right.tab.document.actions'
const ns = 'alps-dsh.file-open'
const zh = { title:'用浏览器打开', choose:'选择其他应用…', loading:'正在查找浏览器…', empty:'未找到浏览器，请使用原生打开菜单。', failed:'无法打开，请检查文件与浏览器。' }
const en = { title:'Open in browser', choose:'Choose another app…', loading:'Finding browsers…', empty:'No browser found. Use the native Open menu.', failed:'Unable to open. Check the file and browser.' }
const css = `
.alps-file-open { display:inline-flex; flex:none; align-items:center }
.alps-file-open button { color:inherit; border:0; background:transparent; padding:0; font:inherit; display:flex; align-items:center; cursor:pointer; border-radius:9px }
.alps-file-open button:hover,.alps-file-open button:focus-visible { background:color-mix(in srgb,currentColor 10%,transparent) }
.alps-file-open button:disabled { opacity:.6; cursor:default }
.alps-file-open>button { justify-content:center; width:24px; height:24px }
.alps-file-open [popover] { position:fixed; inset:auto; margin:0; color:light-dark(#24272b,#eceef2); background:light-dark(#fff,#28292e); font:13px/18px system-ui,sans-serif; width:min(224px,calc(100vw - 12px)); padding:5px; box-sizing:border-box; border:1px solid color-mix(in srgb,currentColor 12%,transparent); border-radius:12px; box-shadow:0 4px 16px #0002,0 1px 4px #0001; overflow:auto }
.alps-file-open [popover] button,.alps-file-open [role=status] { width:100%; padding:7px 10px; text-align:start; gap:9px; border-radius:7px }
.alps-file-open [popover] button svg { opacity:.8; flex:none }
.alps-file-open [popover] button + button:last-of-type { margin-top:3px }
.alps-file-open>button:has(+ [popover]:popover-open) { background:color-mix(in srgb,currentColor 12%,transparent) }
`
function BrowserButton({ sessionId, absolutePath, face, t }) {
  const [enabled, enable] = useState(false)
  const [list, setList] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const button = useRef(null)
  const pending = useRef(null)
  const opening = useRef(null)
  const id = useId()
  useEffect(() => {
    let active = true
    face.desktop().then(ok => { if (active) enable(ok) }, () => {})
    return () => { active = false; pending.current?.abort(); opening.current?.abort() }
  },[face])
  if (!enabled) return null
  async function toggle(event) {
    pending.current?.abort()
    const menu = event.currentTarget
    if (!menu.matches(':popover-open')) return
    const rect = button.current.getBoundingClientRect()
    const below = innerHeight - rect.bottom > rect.top
    menu.style.left = `${Math.max(6,Math.min(innerWidth-menu.offsetWidth-6,rect.right-menu.offsetWidth))}px`
    menu.style.top = below ? `${rect.bottom+4}px` : 'auto'
    menu.style.bottom = below ? 'auto' : `${innerHeight-rect.top+4}px`
    menu.style.maxHeight = `${Math.max(0,(below ? innerHeight-rect.bottom : rect.top)-10)}px`
    const {signal} = pending.current = new AbortController()
    setList(null); fail(false)
    try {
      const items = await face.list(sessionId,absolutePath,signal)
      if (!signal.aborted) setList(items)
    } catch { if (!signal.aborted) fail(true) }
  }
  async function launch(event, item) {
    if (opening.current || !event.nativeEvent.isTrusted) return
    const menu = event.currentTarget.parentElement
    const {signal} = opening.current = new AbortController()
    setBusy(true); fail(false)
    try {
      await face.launch(sessionId,absolutePath,item,signal)
      if (!signal.aborted) menu.hidePopover()
    } catch { if (!signal.aborted) fail(true) }
    finally { opening.current = null; if (!signal.aborted) setBusy(false) }
  }
  return <span className="alps-file-open">
    <style>{css}</style>
    <button ref={button} type="button" title={t(isHtml(absolutePath) ? 'title' : 'choose')} aria-label={t(isHtml(absolutePath) ? 'title' : 'choose')} popoverTarget={id}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
        {isHtml(absolutePath) ? <><circle cx="8" cy="8" r="6.3"/><ellipse cx="8" cy="8" rx="2.9" ry="6.3"/><path d="M2 8h12"/></> : <path d="M2 2h4v4H2zM10 2h4v4h-4zM2 10h4v4H2zM9 12h6M12 9v6"/>}
      </svg>
    </button>
    <div popover="auto" id={id} role="group" aria-label={t(isHtml(absolutePath) ? 'title' : 'choose')} onToggle={toggle}>
      {list?.map(item => <button key={item.key} type="button" disabled={busy} onClick={e => launch(e,item)}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        {item.key === 'choose' ? <path d="M2 2h4v4H2zM10 2h4v4h-4zM2 10h4v4H2zM9 12h6M12 9v6"/> : <><rect x="1.5" y="2" width="13" height="12" rx="2"/><path d="M2 5.5h12M4 3.8h.1M6 3.8h.1"/></>}
      </svg>{item.key === 'choose' ? t('choose') : labels[item.key]}</button>)}
      {(error || !list?.length) && <div role="status">{t(error ? 'failed' : list ? 'empty' : 'loading')}</div>}
    </div>
  </span>
}
export function FileAction(props) {
  if (!isHtml(props.absolutePath) && !/^[a-z]:[\\/]/i.test(props.absolutePath)) return null
  return <BrowserButton key={JSON.stringify([props.sessionId,props.absolutePath])} {...props}/>
}
export function apply(ctx) {
  const face = createFace(ctx.remote.desktopFiles,globalThis.fetch)
  ctx.effect(() => ctx.locale.register(ns,{zh,en}), 'file-open: locale')
  ctx.effect(() => ctx.slots.inject(slot,() => ctx.slots.register({name:slot,id:ns,locale:ns,inject:()=>({face})},FileAction)), 'file-open: document actions')
}
