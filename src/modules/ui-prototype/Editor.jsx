import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CANVAS_WIDTH, CANVAS_HEIGHT, DEFAULT_PAGE_ASPECT_RATIO, PAGE_ASPECT_RATIOS,
  MIN_NODE_SIZE, MAX_NODE_SIZE, MAX_COORDINATE, MAX_NOTE_LENGTH, MAX_PAGES, MAX_NODES, MAX_DEPTH,
  DEFAULT_PAGE_LAYOUT, PAGE_LAYOUT_MODES,
  makeContainer, childrenOf, reparentContainer, moveContainer, removeContainer,
} from './model.js'
import { computeLayout } from './geometry.js'
import { snapBox } from './snapping.js'
import CSS from './styles.css'

const LAYOUT_LABELS = { free: 'layoutFree', vertical: 'layoutVertical', horizontal: 'layoutHorizontal' }
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
const HISTORY_LIMIT = 40
const layoutOf = (page, parentId) => page.nodes.find(node => node.id === parentId)?.layout ?? page.layout ?? DEFAULT_PAGE_LAYOUT
const integer = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)))
const changed = (object, patch) => Object.keys(patch).some(key => object[key] !== patch[key])
const updateNode = (page, id, patch) => ({ ...page, nodes: page.nodes.map(node => node.id === id ? { ...node, ...patch } : node) })

function InlineName({ label, value, onCommit, onEditState, ...props }) {
  const draft = useRef(null)
  const [text, setText] = useState(null)
  return <input {...props} aria-label={label} title={label} value={text ?? value}
    onChange={event => {
      if (draft.current === null) onEditState?.(true)
      draft.current = event.target.value.replace(/\0/g, '')
      setText(draft.current)
    }}
    onBlur={() => {
      const next = draft.current
      draft.current = null
      setText(null)
      if (next !== null && next !== value) onCommit(next)
      onEditState?.(false)
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && draft.current !== null) {
        event.preventDefault()
        event.stopPropagation()
        draft.current = null
        event.currentTarget.blur()
      } else if (event.key === 'Enter') {
        event.preventDefault()
        event.currentTarget.blur()
      }
    }} />
}

function containerName(node, label, page) {
  // An untitled sibling remains identifiable while comments and ordering change.
  return node.note.trim().split('\n')[0].slice(0, 80) || `${label('container')} ${page.nodes.indexOf(node) + 1}`
}

function Hierarchy({ page, parentId = '', selectedId, onSelect, label, depth = 0 }) {
  const children = childrenOf(page, parentId)
  if (!children.length) return null
  return <ul className="ap-editor__tree">
    {children.map(node => <li key={node.id}>
      <button type="button" aria-pressed={selectedId === node.id} title={containerName(node, label, page)}
        style={{ '--ap-tree-indent': `${Math.min(depth, 6) * 10}px` }} onClick={() => onSelect(node.id)}>
        {containerName(node, label, page)}
      </button>
      <Hierarchy {...{ page, selectedId, onSelect, label }} parentId={node.id} depth={depth + 1} />
    </li>)}
  </ul>
}

function viewportStyle(box, scroll) {
  if (!scroll) return { overflow: 'clip' }
  const overflowX = box.scrollWidth > box.width
  const overflowY = box.scrollHeight > box.height
  return {
    overflowX: overflowX ? 'auto' : 'hidden',
    overflowY: overflowY ? 'auto' : 'hidden',
    overscrollBehaviorX: overflowX ? 'contain' : undefined,
    overscrollBehaviorY: overflowY ? 'contain' : undefined,
  }
}

function InsertionMarker({ drop }) {
  if (!drop?.marker) return null
  return <span className="ap-editor__insertion" data-free={drop.free} style={drop.marker} aria-hidden="true" />
}

function SnapGuides({ guide, scale }) {
  if (!guide) return null
  const { lines, bounds, stretch } = guide
  const thickness = 1 / scale
  return <>
    {lines.x >= 0 && lines.x <= bounds.width && <span className="ap-editor__snap-guide" aria-hidden="true"
      style={{ left: Math.min(lines.x, Math.max(0, bounds.width - thickness)) + bounds.padding,
        top: bounds.padding, height: bounds.height, width: thickness }} />}
    {lines.y >= 0 && lines.y <= bounds.height && <span className="ap-editor__snap-guide" aria-hidden="true"
      style={{ left: bounds.padding, top: Math.min(lines.y, Math.max(0, bounds.height - thickness)) + bounds.padding,
        width: bounds.width, height: thickness }} />}
    {stretch && <span className="ap-editor__snap-label" aria-hidden="true"
      style={{ left: bounds.width / 2 + bounds.padding, top: bounds.height / 2 + bounds.padding }}>{stretch}</span>}
  </>
}

const ANCHOR_PRESET_AXES = ['free', 'start', 'center', 'end', 'stretch']
const ANCHOR_NAMES_X = { start: 'dockLeft', center: 'dockCenterX', end: 'dockRight', stretch: 'dockStretchX' }
const ANCHOR_NAMES_Y = { start: 'dockTop', center: 'dockCenterY', end: 'dockBottom', stretch: 'dockStretchY' }

function AnchorGlyph({ x, y }) {
  return <span className="ap-editor__anchor-glyph" data-x={x ?? 'free'} data-y={y ?? 'free'} aria-hidden="true">
    <span className="ap-editor__anchor-outline" />
    <span className="ap-editor__anchor-shape" />
    {x === 'stretch' && <span className="ap-editor__anchor-stretch-x" />}
    {y === 'stretch' && <span className="ap-editor__anchor-stretch-y" />}
    {x !== 'stretch' && y !== 'stretch' && <span className="ap-editor__anchor-point" />}
  </span>
}

function DockPresets({ node, label, onPick }) {
  function onGridKey(event) {
    const movement = ARROWS[event.key]
    if (!movement) return
    const button = event.target.closest('[data-anchor-cell]')
    if (!button || !event.currentTarget.contains(button)) return
    const [column, row] = button.dataset.anchorCell.split(',').map(Number)
    const next = event.currentTarget.querySelector(`[data-anchor-cell="${column + movement[0]},${row + movement[1]}"]`)
    event.preventDefault()
    event.stopPropagation()
    next?.focus()
  }

  return <div className="ap-editor__dock-grid" role="group" aria-label={label('dock')} onKeyDown={onGridKey}>
    {ANCHOR_PRESET_AXES.flatMap((y, row) => ANCHOR_PRESET_AXES.map((x, column) => {
      const reset = x === 'free' && y === 'free'
      const combined = x !== 'free' && y !== 'free'
      const selected = reset ? !node.dockX && !node.dockY
        : (x === 'free' || node.dockX === x) && (y === 'free' || node.dockY === y)
      const name = reset ? label('dockFree') : [ANCHOR_NAMES_X[x], ANCHOR_NAMES_Y[y]].filter(Boolean).map(label).join(' · ')
      function applyPreset() {
        if (reset) {
          if (!selected) onPick({ dockX: undefined, dockY: undefined })
          return
        }
        if (combined && selected) return
        const axes = {}
        if (x !== 'free') axes.dockX = !combined && selected ? undefined : x
        if (y !== 'free') axes.dockY = !combined && selected ? undefined : y
        onPick(axes)
      }
      return <button key={`${x}:${y}`} type="button" className="ap-editor__anchor-preset"
        role={combined || reset ? 'menuitemradio' : 'menuitemcheckbox'} aria-checked={selected}
        aria-label={name} title={name} tabIndex={-1} data-anchor-cell={`${column},${row}`}
        data-axis-only={!reset && !combined} onClick={applyPreset}>
        <AnchorGlyph x={x} y={y} />
      </button>
    }))}
  </div>
}

function Dividers({ page, parentId, geometry, label, onSplit, onSplitKey }) {
  const mode = layoutOf(page, parentId).mode
  if (mode === 'free') return null
  const vertical = mode === 'vertical'
  const siblings = childrenOf(page, parentId)
  return siblings.slice(0, -1).map((node, index) => {
    const next = siblings[index + 1]
    const before = geometry.containers.get(node.id)
    const after = geometry.containers.get(next.id)
    const style = vertical
      ? { top: (before.y + before.height + after.y) / 2, left: before.x, width: Math.min(before.width, after.width) }
      : { left: (before.x + before.width + after.x) / 2, top: before.y, height: Math.min(before.height, after.height) }
    const size = vertical ? 'height' : 'width'
    return <div key={`${node.id}:${next.id}`} className="ap-editor__divider" data-vertical={vertical} style={style}
      role="separator" tabIndex={0} aria-label={label('splitResize')} aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * before[size] / (before[size] + after[size]))}
      onPointerDown={event => onSplit(event, node, next, vertical)} onKeyDown={event => onSplitKey(event, node, next, vertical)}
      onClick={event => event.stopPropagation()} />
  })
}

function Containers({ page, parentId, geometry, selectedId, onSelect, onGesture, onSplit, onSplitKey, onNote, preview, drop, label }) {
  return childrenOf(page, parentId).map(node => {
    const box = geometry.containers.get(node.id)
    const selected = node.id === selectedId
    const candidate = drop?.parentId === node.id
    const handles = layoutOf(page, parentId).mode === 'free' ? HANDLES : ['e', 'se', 's']
    const scrollable = preview && node.scroll === true
    return <div key={node.id} className="ap-editor__frame" data-ap-frame={node.id} data-selected={!preview && selected} data-drop={candidate}
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
       <div className="ap-editor__frame-viewport" data-ap-viewport={node.id} style={viewportStyle(box, scrollable)}
         tabIndex={scrollable && (box.scrollWidth > box.width || box.scrollHeight > box.height) ? 0 : -1}
         aria-label={containerName(node, label, page)}
         onClick={preview ? undefined : event => { event.stopPropagation(); onSelect(node.id) }}
         onDoubleClick={preview ? undefined : event => { event.stopPropagation(); onNote(event, node.id) }}>
         <div className="ap-editor__frame-surface" style={{ width: box.scrollWidth, height: box.scrollHeight }}>
           <Containers {...{ page, geometry, selectedId, onSelect, onGesture, onSplit, onSplitKey, onNote, preview, drop, label }} parentId={node.id} />
           {!preview && <Dividers {...{ page, geometry, label, onSplit, onSplitKey }} parentId={node.id} />}
           {candidate && <InsertionMarker drop={drop} />}
            {drop?.guide?.parentId === node.id && <SnapGuides guide={drop.guide} scale={drop.scale} />}
         </div>
       </div>
      {node.note.trim() && <span className="ap-editor__frame-note" title={node.note}>{node.note}</span>}
      {!preview && <>
        <button type="button" className="ap-editor__grip" title={containerName(node, label, page)} aria-label={containerName(node, label, page)}
          aria-pressed={selected} data-ap-node={node.id} onFocus={() => onSelect(node.id)}
          onClick={event => { event.stopPropagation(); onSelect(node.id) }}
          onDoubleClick={event => onNote(event, node.id)}
          onPointerDown={event => onGesture(event, node)}>⠿</button>
        {selected && node.sizing === 'fixed' && handles.map(handle => <span key={handle} className="ap-editor__handle" data-handle={handle}
          aria-hidden="true" onClick={event => event.stopPropagation()} onPointerDown={event => onGesture(event, node, handle)} />)}
      </>}
    </div>
  })
}

function CompactButton({ label, danger, children, ...props }) {
  return <button type="button" className={`ap-editor__compact${danger ? ' ap-editor__danger' : ''}`}
    title={label} aria-label={label} {...props}>{children}</button>
}

function WorkspaceToolbar({ t, toolbar, editor, title, onTitleCommit, onEditState, readOnly }) {
  const [dropdown, setDropdown] = useState(null)
  const trigger = useRef(null)
  function close(restoreFocus = false) {
    setDropdown(null)
    if (restoreFocus) trigger.current?.focus({ preventScroll: true })
  }
  const dropdownLabel = t(`uiPrototype.editor.${toolbar.dropdownAttention ? 'draftsAttention' : 'drafts'}`)
  return <div className="ap-editor__title-row" onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !dropdown) return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }}>
    <div className="ap-editor__name-switch">
      {title === undefined ? <strong className="ap-editor__empty-title">{t('title')}</strong>
        : <InlineName label={t('uiPrototype.editor.title')} value={title} maxLength={80}
            onCommit={onTitleCommit} onEditState={onEditState} readOnly={readOnly} />}
      <div className="ap-editor__dropdown">
        <button type="button" ref={trigger} title={dropdownLabel}
          aria-label={dropdownLabel} aria-haspopup="dialog" aria-expanded={Boolean(dropdown)}
          disabled={toolbar.dropdownDisabled} onClick={event => {
            if (dropdown) { close(); return }
            const anchor = event.currentTarget
            const { right, bottom } = anchor.getBoundingClientRect()
            setDropdown({ kind: 'drafts', anchor, x: right, y: bottom })
          }}>{dropdownLabel}</button>
      </div>
    </div>
    <div className="ap-editor__toolbar-actions">
      <CompactButton label={t('sharedNew')} onClick={toolbar.onNew} disabled={toolbar.newDisabled}>+</CompactButton>
      <CompactButton label={t('sharedReference')} onClick={toolbar.onReference} disabled={toolbar.referenceDisabled}>@</CompactButton>
      <CompactButton label={t('sharedDelete')} onClick={toolbar.onDelete} disabled={toolbar.deleteDisabled} danger>×</CompactButton>
    </div>
    {dropdown && <CanvasPopup popup={dropdown} editor={editor} onClose={close} title={t('uiPrototype.editor.drafts')}>
      <div onClick={event => {
        const action = event.target.closest('[data-ap-close-dropdown]')
        if (action && !action.disabled) close(action.dataset.apCloseDropdown === 'focus')
      }}>{toolbar.dropdown}</div>
    </CanvasPopup>}
  </div>
}

function WorkspaceStatus({ t, status }) {
  const [copyResult, setCopyResult] = useState(null)
  const label = key => t(`uiPrototype.editor.${key}`)
  if (!status) return null
  async function copyReference(mention) {
    try { await navigator.clipboard.writeText(mention); setCopyResult({ mention, key: 'copied' }) }
    catch { setCopyResult({ mention, key: 'copyFailed' }) }
  }
  const content = status.code ?? status.mention
  return <div className="ap-editor__status" data-kind={status.kind}>
    <p title={status.text} role={status.kind === 'error' ? 'alert' : 'status'}>{status.text}</p>
    {content && <><div className="ap-editor__row">
      <button type="button" onClick={() => copyReference(content)}>{label(status.code ? 'copyHtml' : 'copy')}</button>
      {copyResult?.mention === content && <small role="status">{label(status.code ? `${copyResult.key}Html` : copyResult.key)}</small>}
    </div><details><summary>{label(status.code ? 'showHtml' : 'showReference')}</summary>
      {status.code ? <pre><code>{content}</code></pre> : <code>{content}</code>}
    </details></>}
  </div>
}

export function EmptyWorkspace({ t, toolbar, status }) {
  const editor = useRef(null)
  return <div className="ap-editor" ref={editor}>
    <style>{CSS}</style>
    <header className="ap-editor__header ap-editor__section">
      <WorkspaceToolbar {...{ t, toolbar, editor }} />
    </header>
    <div className="ap-editor__feedback ap-editor__section">{toolbar.messages()}<WorkspaceStatus {...{ t, status }} /></div>
  </div>
}

export default function Editor({ t, document, commit, publishing, publishDisabled, status, publish, toolbar,
  readOnly = false, remoteEdit, setInteracting, onReferencePage, referenceDisabled, initialPageId }) {
  const label = key => t(`uiPrototype.editor.${key}`)
  const [pageId, setPageId] = useState(initialPageId ?? document.pages[0].id)
  const [selectedId, setSelectedId] = useState('')
  const [previewing, setPreview] = useState(false)
  const preview = previewing || readOnly
  const [available, setAvailable] = useState({ width: CANVAS_WIDTH, height: CANVAS_HEIGHT })
  const [confirmation, setConfirmation] = useState(null)
  const [history, setHistory] = useState({ past: [], future: [] })
  const [gestureDraw, setGestureDraw] = useState(null)
  const [editingField, setEditingField] = useState(false)
  const [popup, setPopup] = useState(null)
  const editor = useRef(null)
  const commandButton = useRef(null)
  const workspace = useRef(null)
  const rootViewport = useRef(null)
  const activeGesture = useRef(null)
  const swallowClick = useRef(false)
  const previewToggle = useRef(null)
  const pageSwitcher = useRef(null)
  const page = document.pages.find(item => item.id === pageId) ?? document.pages[0]
  const selected = page.nodes.find(node => node.id === selectedId)
  const pageLayout = page.layout ?? DEFAULT_PAGE_LAYOUT
  const actualLayout = useMemo(() => computeLayout(page), [page])
  const drawnPage = gestureDraw?.page ?? page
  const geometry = useMemo(() => computeLayout(drawnPage), [drawnPage])
  const scale = Math.max(0.001, Math.min(available.width / geometry.width, available.height / geometry.height))

  const interacting = Boolean(gestureDraw || popup?.kind === 'note' || editingField)
  useLayoutEffect(() => {
    setInteracting?.(interacting)
    return () => setInteracting?.(false)
  }, [setInteracting, interacting])

  useLayoutEffect(() => {
    endGesture()
    setHistory({ past: [], future: [] })
    setConfirmation(null)
    setPopup(null)
    setSelectedId('')
  }, [remoteEdit, setInteracting])

  useLayoutEffect(() => {
    if (!readOnly) return
    endGesture()
    setPopup(null)
    setConfirmation(null)
  }, [readOnly])

  useLayoutEffect(() => {
    const element = workspace.current
    const measure = () => {
      const width = element.clientWidth
      const height = element.clientHeight
      setAvailable(previous => previous.width === width && previous.height === height ? previous : { width, height })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  function save(next) {
    if (next === document || commit(next) === false) return
    setHistory(previous => ({ past: [...previous.past, document].slice(-HISTORY_LIMIT), future: [] }))
  }

  function updatePage(next) {
    if (next !== page) save({ ...document, pages: document.pages.map(item => item.id === page.id ? next : item) })
  }

  function updateSelected(patch) {
    if (selected && changed(selected, patch)) updatePage(updateNode(page, selected.id, patch))
  }

  function undo() {
    if (!history.past.length || activeGesture.current) return
    setConfirmation(null)
    setHistory({ past: history.past.slice(0, -1), future: [document, ...history.future] })
    commit(history.past.at(-1))
  }

  function redo() {
    if (!history.future.length || activeGesture.current) return
    const [next, ...future] = history.future
    setConfirmation(null)
    setHistory({ past: [...history.past, document].slice(-HISTORY_LIMIT), future })
    commit(next)
  }

  function navigate(id) {
    endGesture()
    setConfirmation(null)
    setPageId(id)
    setSelectedId('')
  }

  function addPage() {
    if (document.pages.length >= MAX_PAGES) return
    let number = document.pages.length + 1
    while (document.pages.some(item => item.name === `${label('newPage')} ${number}`)) number++
    const next = { id: crypto.randomUUID(), name: `${label('newPage')} ${number}`.slice(0, 80), nodes: [], layout: DEFAULT_PAGE_LAYOUT }
    navigate(next.id)
    save({ ...document, pages: [...document.pages, next] })
  }

  function deletePage() {
    if (document.pages.length <= 1) return
    const pages = document.pages.filter(item => item.id !== page.id)
    navigate(pages[Math.min(document.pages.indexOf(page), pages.length - 1)].id)
    save({ ...document, pages })
  }

  function depthOf(id) {
    let depth = 0
    while (id) {
      id = page.nodes.find(node => node.id === id)?.parentId
      depth++
    }
    return depth
  }

  function select(id) {
    setConfirmation(null)
    setSelectedId(id)
  }

  function openPopup(kind, id, event, usePointer = false) {
    if (activeGesture.current || preview || (kind === 'note' && !id)) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget
    const anchor = target.getBoundingClientRect()
    if (kind === 'menu' || kind === 'note') select(id)
    setPopup({ kind, id, x: usePointer ? event.clientX : anchor.left,
      y: usePointer ? event.clientY : anchor.bottom, anchor: usePointer ? null : target })
  }

  function closePopup(restoreFocus = false) {
    setPopup(null)
    setConfirmation(null)
    if (restoreFocus) (popup?.anchor?.isConnected ? popup.anchor : commandButton.current)?.focus({ preventScroll: true })
  }

  function deleteContainer(node) {
    if (!node || preview || activeGesture.current) return
    updatePage(removeContainer(page, node.id))
    closePopup()
    select(node.parentId)
    commandButton.current?.focus({ preventScroll: true })
  }

  function onCanvasContext(event) {
    if (preview) return
    const hit = event.target.closest('[data-ap-frame], [data-ap-viewport]')
    const id = hit?.dataset.apFrame ?? hit?.dataset.apViewport ?? ''
    openPopup('menu', id, event, event.clientX !== 0 || event.clientY !== 0)
  }

  function addContainer(parentId = '') {
    if (page.nodes.length >= MAX_NODES || depthOf(parentId) >= MAX_DEPTH) return
    const id = crypto.randomUUID()
    const offset = 20 + childrenOf(page, parentId).length % 12 * 14
    const { width, height } = parentBounds(parentId)
    const w = integer(width, MIN_NODE_SIZE, 240)
    const h = integer(height, MIN_NODE_SIZE, 140)
    const node = makeContainer(id, parentId, {
      x: integer(offset, 0, Math.max(0, width - w)),
      y: integer(offset, 0, Math.max(0, height - h)),
      w, h,
    })
    updatePage({ ...page, nodes: [...page.nodes, node] })
    select(id)
  }

  function togglePreview() {
    endGesture()
    setConfirmation(null)
    setPreview(value => !value)
  }

  function startGesture(event, node, handle) {
    if (!event.isPrimary || event.button !== 0 || activeGesture.current) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget
    if (!handle) target.focus({ preventScroll: true })
    try { target.setPointerCapture(event.pointerId) } catch { return }
    const frame = target.parentElement.getBoundingClientRect()
    const box = actualLayout.containers.get(node.id)
    select(node.id)
    activeGesture.current = {
      id: event.pointerId, target, node, handle, box, clientX: event.clientX, clientY: event.clientY,
      offsetX: (event.clientX - frame.left) / scale, offsetY: (event.clientY - frame.top) / scale,
    }
  }

  function pointerStart(event, target = event.currentTarget) {
    if (!event.isPrimary || event.button !== 0 || activeGesture.current) return false
    event.preventDefault()
    event.stopPropagation()
    try { target.setPointerCapture(event.pointerId) } catch { return false }
    return true
  }

  function splitState(before, after, vertical) {
    const axis = vertical ? 'height' : 'width'
    const beforeSize = actualLayout.containers.get(before.id)[axis]
    const totalSize = beforeSize + actualLayout.containers.get(after.id)[axis]
    // Retain the pair's combined allocation when other fill siblings share this axis.
    const existing = [before, after].filter(item => item.sizing === 'fill')
    const existingWeight = existing.reduce((sum, item) => sum + (item.weight ?? 1), 0)
    const existingSize = existing.reduce((sum, item) => sum + actualLayout.containers.get(item.id)[axis], 0)
    const totalWeight = integer(existingSize ? existingWeight / existingSize * totalSize : 200, 2, 2000)
    return { before, after, beforeSize, totalSize, totalWeight, vertical }
  }

  function splitPage(active, delta) {
    const low = Math.max(1, active.totalWeight - 1000)
    const high = Math.min(1000, active.totalWeight - 1)
    const ratio = (active.beforeSize + delta) / Math.max(1, active.totalSize)
    const weight = integer(ratio * active.totalWeight, low, high)
    const before = { sizing: 'fill', weight }
    const after = { sizing: 'fill', weight: active.totalWeight - weight }
    if (!changed(active.before, before) && !changed(active.after, after)) return page
    return updateNode(updateNode(page, active.before.id, before), active.after.id, after)
  }

  function startSplit(event, before, after, vertical) {
    if (!pointerStart(event)) return
    const target = event.currentTarget
    target.focus({ preventScroll: true })
    activeGesture.current = {
      kind: 'split', id: event.pointerId, target, clientX: event.clientX, clientY: event.clientY,
      ...splitState(before, after, vertical),
    }
  }

  function splitKey(event, before, after, vertical) {
    const delta = ARROWS[event.key]?.[vertical ? 1 : 0]
    if (!delta) return
    event.preventDefault()
    event.stopPropagation()
    updatePage(splitPage(splitState(before, after, vertical), delta * (event.shiftKey ? 24 : 8)))
  }

  function parentBounds(parentId) {
    const frame = parentId ? actualLayout.containers.get(parentId) : actualLayout.root
    const padding = layoutOf(page, parentId).padding
    return { width: Math.max(0, frame.width - padding * 2), height: Math.max(0, frame.height - padding * 2), padding }
  }

  function setDock(node, axes) {
    const frame = actualLayout.containers.get(node.id)
    const { padding } = parentBounds(node.parentId)
    const patch = { sizing: 'fixed' }
    if (node.sizing !== 'fixed') {
      patch.x = integer(frame.x - padding, 0, MAX_COORDINATE)
      patch.y = integer(frame.y - padding, 0, MAX_COORDINATE)
      patch.w = integer(frame.width, MIN_NODE_SIZE, MAX_NODE_SIZE)
      patch.h = integer(frame.height, MIN_NODE_SIZE, MAX_NODE_SIZE)
    }
    if ('dockX' in axes) {
      patch.dockX = axes.dockX
      patch.x = integer(frame.x - padding, 0, MAX_COORDINATE)
      if (node.sizing !== 'fixed' || (node.dockX === 'stretch' && !axes.dockX)) patch.w = integer(frame.width, MIN_NODE_SIZE, MAX_NODE_SIZE)
    }
    if ('dockY' in axes) {
      patch.dockY = axes.dockY
      patch.y = integer(frame.y - padding, 0, MAX_COORDINATE)
      if (node.sizing !== 'fixed' || (node.dockY === 'stretch' && !axes.dockY)) patch.h = integer(frame.height, MIN_NODE_SIZE, MAX_NODE_SIZE)
    }
    if (changed(node, patch)) updatePage(updateNode(page, node.id, patch))
  }

  function snapInParent(rect, parentId, active, event, handle = '') {
    const bounds = parentBounds(parentId)
    const siblings = childrenOf(page, parentId).filter(node => node.id !== active.node?.id).map(node => {
      const { x, y, width, height } = actualLayout.containers.get(node.id)
      return { x: x - bounds.padding, y: y - bounds.padding, w: width, h: height }
    })
    const result = snapBox(rect, {
      ...bounds, siblings, scale, handle, disabled: event.altKey,
      previous: active.snapParent === parentId ? active.snapLocks : undefined,
    })
    active.snapParent = parentId
    active.snapLocks = result.locks
    return { box: result.box, guide: { parentId, bounds, lines: result.guides }, scale }
  }

  function resizePage(active, event) {
    const { node, handle, box } = active
    const dx = (event.clientX - active.clientX) / scale
    const dy = (event.clientY - active.clientY) / scale
    const free = layoutOf(page, node.parentId).mode === 'free'
    const left = handle.includes('w')
    const top = handle.includes('n')
    const horizontal = left || handle.includes('e')
    const vertical = top || handle.includes('s')
    const bounds = parentBounds(node.parentId)
    const startX = Math.max(0, box.x - bounds.padding)
    const startY = Math.max(0, box.y - bounds.padding)
    const widthLimit = left && free ? Math.min(MAX_NODE_SIZE, startX + box.width) : MAX_NODE_SIZE
    const heightLimit = top && free ? Math.min(MAX_NODE_SIZE, startY + box.height) : MAX_NODE_SIZE
    const w = horizontal ? integer(box.width + (left ? -dx : dx), MIN_NODE_SIZE, widthLimit) : node.w
    const h = vertical ? integer(box.height + (top ? -dy : dy), MIN_NODE_SIZE, heightLimit) : node.h
    if (!free) return { page: changed(node, { w, h }) ? updateNode(page, node.id, { w, h }) : page }

    const rect = {
      x: left ? Math.max(0, startX + box.width - w) : startX,
      y: top ? Math.max(0, startY + box.height - h) : startY,
      w: horizontal ? w : box.width,
      h: vertical ? h : box.height,
    }
    const snapped = snapInParent(rect, node.parentId, active, event, handle)
    const { x, y, w: width, h: height } = snapped.box
    const patch = {}
    // Keep the untouched axis anchored. The resized axis only becomes stretched when both edges meet the parent.
    if (horizontal) {
      patch.x = integer(x, 0, MAX_COORDINATE)
      patch.w = integer(width, MIN_NODE_SIZE, MAX_NODE_SIZE)
      patch.dockX = !event.altKey && Math.abs(x) < 0.5 && Math.abs(x + width - bounds.width) < 0.5 ? 'stretch' : undefined
    }
    if (vertical) {
      patch.y = integer(y, 0, MAX_COORDINATE)
      patch.h = integer(height, MIN_NODE_SIZE, MAX_NODE_SIZE)
      patch.dockY = !event.altKey && Math.abs(y) < 0.5 && Math.abs(y + height - bounds.height) < 0.5 ? 'stretch' : undefined
    }
    if (patch.dockX === 'stretch' || patch.dockY === 'stretch') {
      const key = patch.dockX === 'stretch' && patch.dockY === 'stretch' ? 'dockStretchBoth'
        : patch.dockX === 'stretch' ? 'dockStretchX' : 'dockStretchY'
      snapped.guide.stretch = label(key)
    }
    return { ...snapped, page: changed(node, patch) ? updateNode(page, node.id, patch) : page }
  }

  function locateDrop(active, event) {
    const root = rootViewport.current
    const hit = root.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest('[data-ap-viewport], .ap-editor__frame')
    let viewport = hit?.hasAttribute('data-ap-viewport') ? hit : hit?.firstElementChild
    const excluded = new Set([active.node.id])
    for (const node of page.nodes) if (excluded.has(node.parentId)) excluded.add(node.id)
    while (viewport && root.contains(viewport)) {
      const parentId = viewport.dataset.apViewport
      if (!excluded.has(parentId) && !nearFlowEdge(viewport, parentId, event)) {
        const result = computeDrop(active, event, viewport, parentId)
        if (result) return result
      }
      viewport = viewport.parentElement.closest('[data-ap-viewport]')
    }
    return null
  }

  function nearFlowEdge(viewport, id, { clientX, clientY }) {
    const candidate = page.nodes.find(node => node.id === id)
    if (!candidate) return false
    const { mode } = layoutOf(page, candidate.parentId)
    const rect = viewport.getBoundingClientRect()
    const x = clientX - rect.left
    const y = clientY - rect.top
    const bandX = Math.min(12, rect.width / 4)
    const bandY = Math.min(12, rect.height / 4)
    const nearX = x < bandX || x > rect.width - bandX
    const nearY = y < bandY || y > rect.height - bandY
    if (mode === 'free') return nearX || nearY
    return mode === 'horizontal' ? nearX : nearY
  }

  function computeDrop(active, event, viewport, parentId) {
    const parentLayout = layoutOf(page, parentId)
    const rect = viewport.getBoundingClientRect()
    const px = (event.clientX - rect.left) / scale + viewport.scrollLeft
    const py = (event.clientY - rect.top) / scale + viewport.scrollTop
    let options
    let marker
    let snapped
    if (parentLayout.mode === 'free') {
      snapped = snapInParent({
        x: integer(px - active.offsetX - parentLayout.padding, 0, MAX_COORDINATE),
        y: integer(py - active.offsetY - parentLayout.padding, 0, MAX_COORDINATE),
        w: active.box.width,
        h: active.box.height,
      }, parentId, active, event)
      options = { x: integer(snapped.box.x, 0, MAX_COORDINATE), y: integer(snapped.box.y, 0, MAX_COORDINATE) }
      marker = { left: options.x + parentLayout.padding, top: options.y + parentLayout.padding, width: active.box.width, height: active.box.height }
    } else {
      active.snapParent = undefined
      active.snapLocks = undefined
      const vertical = parentLayout.mode === 'vertical'
      const siblings = childrenOf(page, parentId).filter(node => node.id !== active.node.id)
      const count = siblings.findIndex(node => {
        const box = actualLayout.containers.get(node.id)
        return vertical ? py < box.y + box.height / 2 : px < box.x + box.width / 2
      })
      const index = count < 0 ? siblings.length : count
      options = { index }
      const neighbor = siblings[index] ?? siblings.at(-1)
      const box = neighbor && actualLayout.containers.get(neighbor.id)
      const after = index === siblings.length
      const position = box ? (vertical ? box.y + (after ? box.height : 0) : box.x + (after ? box.width : 0)) : parentLayout.padding
      marker = vertical
        ? { top: position, left: parentLayout.padding, width: Math.max(16, box?.width ?? 32), height: 2 / scale }
        : { left: position, top: parentLayout.padding, height: Math.max(16, box?.height ?? 32), width: 2 / scale }
    }
    let next = reparentContainer(page, active.node.id, parentId, options)
    if (next === page && parentId !== active.node.parentId) return null
    const { node, box } = active
    const switchedParent = parentId !== node.parentId
    if (switchedParent || snapped) {
      const patch = {}
      const padding = parentLayout.padding
      if (node.dockX && (switchedParent || Math.abs(options.x - (box.x - padding)) > 0.5)) {
        patch.dockX = undefined
        if (node.dockX === 'stretch') patch.w = integer(box.width, MIN_NODE_SIZE, MAX_NODE_SIZE)
      }
      if (node.dockY && (switchedParent || Math.abs(options.y - (box.y - padding)) > 0.5)) {
        patch.dockY = undefined
        if (node.dockY === 'stretch') patch.h = integer(box.height, MIN_NODE_SIZE, MAX_NODE_SIZE)
      }
      if (changed(node, patch)) next = updateNode(next, node.id, patch)
    }
    return { parentId, page: next, marker, free: parentLayout.mode === 'free', guide: snapped?.guide, scale }
  }

  function moveGesture(event) {
    const active = activeGesture.current
    if (!active || active.id !== event.pointerId) return
    if (Math.hypot(event.clientX - active.clientX, event.clientY - active.clientY) < 3 && !active.moved) return
    active.moved = true
    if (active.kind === 'split') {
      const delta = active.vertical ? event.clientY - active.clientY : event.clientX - active.clientX
      setGestureDraw({ page: splitPage(active, delta / scale) })
    } else if (active.handle) {
      const { page: next, guide } = resizePage(active, event)
      setGestureDraw({ page: next, drop: { guide, scale } })
    } else setGestureDraw({ drop: locateDrop(active, event) })
  }

  function endGesture(event, apply = false) {
    const active = activeGesture.current
    if (!active || (event && event.pointerId !== active.id)) return
    activeGesture.current = null
    setGestureDraw(null)
    if (active.target.hasPointerCapture(active.id)) active.target.releasePointerCapture(active.id)
    if (!apply || !active.moved) return
    swallowClick.current = true
    if (active.kind === 'split') {
      const delta = active.vertical ? event.clientY - active.clientY : event.clientX - active.clientX
      updatePage(splitPage(active, delta / scale))
      return
    }
    const next = active.handle ? resizePage(active, event).page : locateDrop(active, event)?.page
    if (next) updatePage(next)
  }

  function onKeys(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && (popup || activeGesture.current || confirmation || previewing)) {
      event.preventDefault()
      event.stopPropagation()
      if (popup) closePopup(true)
      else if (activeGesture.current) endGesture()
      else if (confirmation) setConfirmation(null)
      else { setPreview(false); previewToggle.current?.focus() }
      return
    }
    if (popup || confirmation || preview || activeGesture.current || event.altKey
      || !event.target.closest('.ap-editor__drawing') || event.target.closest('input, select, textarea, [contenteditable=true]')) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      openPopup('menu', selected?.id ?? '', { ...event, currentTarget: event.target,
        preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation() })
      return
    }
    const key = event.key.toLowerCase()
    if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
      event.preventDefault()
      event.stopPropagation()
      if (key === 'y' || event.shiftKey) redo()
      else undo()
      return
    }
    if (!selected) return
    if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) deleteContainer(selected)
      return
    }
    if (event.target.dataset.apNode !== selected.id) return
    const delta = ARROWS[event.key]
    if (delta && layoutOf(page, selected.parentId).mode === 'free') {
      event.preventDefault()
      event.stopPropagation()
      const step = event.shiftKey ? 10 : 1
      const frame = actualLayout.containers.get(selected.id)
      const { padding } = parentBounds(selected.parentId)
      const patch = {}
      if (delta[0]) {
        patch.x = integer(frame.x - padding + delta[0] * step, 0, MAX_COORDINATE)
        patch.dockX = undefined
        if (selected.dockX === 'stretch') patch.w = integer(frame.width, MIN_NODE_SIZE, MAX_NODE_SIZE)
      }
      if (delta[1]) {
        patch.y = integer(frame.y - padding + delta[1] * step, 0, MAX_COORDINATE)
        patch.dockY = undefined
        if (selected.dockY === 'stretch') patch.h = integer(frame.height, MIN_NODE_SIZE, MAX_NODE_SIZE)
      }
      updateSelected(patch)
    }
  }

  async function copyReference(mention) {
    try { await navigator.clipboard.writeText(mention); setCopyResult({ mention, key: 'copied' }) }
    catch { setCopyResult({ mention, key: 'copyFailed' }) }
  }

  const root = geometry.root
  const drop = gestureDraw?.drop
  const popupNode = popup && page.nodes.find(node => node.id === popup.id)
  const popupLayout = popupNode?.layout ?? pageLayout
  const popupSiblings = popupNode ? childrenOf(page, popupNode.parentId) : []
  const popupIndex = popupSiblings.findIndex(node => node.id === popup?.id)
  const popupTitle = popupNode ? containerName(popupNode, label, page) : label('root')
  const runCommand = (action, restoreFocus = true) => {
    closePopup(restoreFocus)
    action()
  }

  return <div className="ap-editor" ref={editor} onKeyDown={onKeys}
    onPointerDownCapture={() => { swallowClick.current = false }}
    onClickCapture={event => {
      if (!swallowClick.current) return
      swallowClick.current = false
      event.stopPropagation()
      event.preventDefault()
    }}>
    <style>{CSS}</style>
    <header className="ap-editor__header ap-editor__section">
      <WorkspaceToolbar {...{ t, toolbar, editor }} title={document.title} readOnly={preview} onEditState={setEditingField}
        onTitleCommit={value => { const title = value.trim(); if (title && title !== document.title) save({ ...document, title }) }} />
      <div className="ap-editor__page-row">
        <div className="ap-editor__dropdown">
          <select aria-label={label('aspectRatio')} title={label('aspectRatio')} disabled={preview}
            value={page.aspectRatio ?? DEFAULT_PAGE_ASPECT_RATIO} onChange={event => {
              const aspectRatio = event.target.value
              if (aspectRatio !== (page.aspectRatio ?? DEFAULT_PAGE_ASPECT_RATIO)) updatePage({ ...page, aspectRatio })
            }}>
            {PAGE_ASPECT_RATIOS.map(ratio => <option key={ratio} value={ratio}>{ratio}</option>)}
          </select>
        </div>
        <div className="ap-editor__name-switch">
          <InlineName key={page.id} label={label('pageName')} maxLength={80} value={page.name} readOnly={preview}
            onEditState={setEditingField}
            onCommit={value => { const name = value.trim(); if (name && name !== page.name) updatePage({ ...page, name }) }} />
          <div className="ap-editor__dropdown">
            <select ref={pageSwitcher} aria-label={label('switchPage')} title={label('switchPage')} value={page.id} onChange={event => navigate(event.target.value)}>
              {document.pages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
        </div>
        <div className="ap-editor__toolbar-actions">
          <CompactButton label={label('addPage')} disabled={preview || document.pages.length >= MAX_PAGES} onClick={addPage}>+</CompactButton>
          <CompactButton label={label('referencePage')} disabled={!onReferencePage || referenceDisabled || Boolean(gestureDraw)}
            onClick={() => onReferencePage?.(page)}>@</CompactButton>
          <CompactButton label={label('deletePage')} danger disabled={preview || document.pages.length <= 1}
            onClick={() => setConfirmation({ pageId: page.id })}>×</CompactButton>
        </div>
      </div>
      {confirmation?.pageId === page.id && <Confirm {...{ label }} prompt="confirmDeletePage"
        onConfirm={() => { deletePage(); pageSwitcher.current?.focus() }}
        onCancel={() => { setConfirmation(null); pageSwitcher.current?.focus() }} />}
      <div className="ap-editor__feedback">{toolbar.messages(page.id, id => {
        navigate(id)
        pageSwitcher.current?.focus({ preventScroll: true })
      })}</div>
    </header>
    <section className="ap-editor__section ap-editor__drawing" aria-label={label('canvas')}>
        <div className="ap-editor__row">
          {!preview && <>
            <button type="button" disabled={page.nodes.length >= MAX_NODES} onClick={() => addContainer()}>{label('addContainer')}</button>
            <button ref={commandButton} type="button" aria-haspopup="menu" aria-expanded={popup?.kind === 'menu'}
              onClick={event => openPopup('menu', selected?.id ?? '', event)}>{label('canvasCommands')}</button>
            <button type="button" className="ap-editor__danger" disabled={!selected}
              onClick={() => deleteContainer(selected)}>{label('deleteContainer')}</button>
            <button type="button" disabled={!history.past.length || !!gestureDraw} onClick={undo}>{label('undo')}</button>
            <button type="button" disabled={!history.future.length || !!gestureDraw} onClick={redo}>{label('redo')}</button>
            <button type="button" aria-haspopup="dialog" aria-expanded={popup?.kind === 'hierarchy'}
              onClick={event => openPopup('hierarchy', '', event)}>{label('hierarchy')}</button>
          </>}
          {!readOnly && <button ref={previewToggle} type="button" className="ap-editor__push" onClick={togglePreview}>{label(preview ? 'edit' : 'preview')}</button>}
        </div>
        <div className="ap-editor__workspace" ref={workspace} onContextMenu={onCanvasContext}>
          <div className="ap-editor__canvas" key={page.id}
            style={{ zoom: scale, width: root.width, height: root.height, '--ap-scale': scale }}
            data-preview={preview} data-drop={drop?.parentId === ''}>
            <div className="ap-editor__frame-viewport ap-editor__page-viewport" ref={rootViewport} data-ap-viewport=""
              style={{ overflow: 'clip' }} tabIndex={0} aria-label={page.name}
              onClick={preview ? undefined : () => select('')}
              onPointerMove={moveGesture} onPointerUp={event => endGesture(event, true)}
              onPointerCancel={event => endGesture(event)} onLostPointerCapture={event => endGesture(event)}>
              <div className="ap-editor__frame-surface" style={{ width: root.scrollWidth, height: root.scrollHeight }}>
                 {!preview && !page.nodes.length && <p className="ap-editor__empty">{label('addHint')}</p>}
                 <Containers page={drawnPage} parentId="" {...{ geometry, selectedId, preview, drop, label }} onSelect={select}
                   onSplit={startSplit} onSplitKey={splitKey} onGesture={startGesture}
                   onNote={(event, id) => openPopup('note', id, event, true)} />
                 {!preview && <Dividers page={drawnPage} parentId="" {...{ geometry, label }} onSplit={startSplit} onSplitKey={splitKey} />}
                {drop?.parentId === '' && <InsertionMarker drop={drop} />}
                {drop?.guide?.parentId === '' && <SnapGuides guide={drop.guide} scale={drop.scale} />}
              </div>
            </div>
          </div>
        </div>
    </section>
    {popup && <CanvasPopup popup={popup} editor={editor} onClose={closePopup}
      title={popup.kind === 'menu' ? popupTitle : label({ note: 'note', hierarchy: 'hierarchy' }[popup.kind])}>
      {popup.kind === 'hierarchy' && (page.nodes.length
        ? <Hierarchy {...{ page, selectedId, label }} onSelect={id => { select(id); closePopup(true) }} />
        : <p className="ap-editor__popup-empty">{label('addHint')}</p>)}
      {popup.kind === 'note' && popupNode && <NoteEditor key={popupNode.id} node={popupNode} label={label} onCancel={() => closePopup(true)}
        onSave={note => runCommand(() => { if (note !== popupNode.note) updatePage(updateNode(page, popupNode.id, { note })) })} />}
      {popup.kind === 'menu' && <>
        <Command disabled={page.nodes.length >= MAX_NODES || depthOf(popup.id) >= MAX_DEPTH}
          onClick={() => runCommand(() => addContainer(popup.id))}>{label(popup.id ? 'addChild' : 'addContainer')}</Command>
        <div className="ap-editor__menu-heading" role="presentation">{label('layout')}</div>
        <div role="group" aria-label={label('layout')}>
          {PAGE_LAYOUT_MODES.map(mode => <Command key={mode} checked={mode === popupLayout.mode} onClick={() => runCommand(() => {
            if (mode === popupLayout.mode) return
            const layout = { ...popupLayout, mode }
            updatePage(popupNode ? updateNode(page, popupNode.id, { layout }) : { ...page, layout })
          })}>{label(LAYOUT_LABELS[mode])}</Command>)}
        </div>
        {popupNode && <>
          {layoutOf(page, popupNode.parentId).mode === 'free' && <>
            <div className="ap-editor__menu-heading" role="presentation">{label('dock')}</div>
            <DockPresets node={popupNode} label={label} onPick={axes => runCommand(() => setDock(popupNode, axes))} />
          </>}
          <div className="ap-editor__menu-heading" role="presentation">{label('sizing')}</div>
          <div role="group" aria-label={label('sizing')}>
            {['fixed', 'content', 'fill'].map(sizing => <Command key={sizing} checked={popupNode.sizing === sizing}
              onClick={() => runCommand(() => { if (popupNode.sizing !== sizing) updatePage(updateNode(page, popupNode.id, { sizing })) })}>
              {label({ fixed: 'sizingProportional', content: 'sizingContent', fill: 'sizingFill' }[sizing])}
            </Command>)}
          </div>
          <Command checked={popupNode.scroll !== false} checkbox onClick={() => runCommand(() =>
            updatePage(updateNode(page, popupNode.id, { scroll: popupNode.scroll === false })))}>{label('scrolling')}</Command>
          <Command onClick={() => setPopup({ ...popup, kind: 'note' })}>{label('editNotes')}</Command>
          <Command disabled={popupIndex <= 0} onClick={() => runCommand(() => updatePage(moveContainer(page, popupNode.id, -1)))}>{label('moveUp')}</Command>
          <Command disabled={popupIndex >= popupSiblings.length - 1} onClick={() => runCommand(() => updatePage(moveContainer(page, popupNode.id, 1)))}>{label('moveDown')}</Command>
          <Command disabled={!popupNode.parentId} onClick={() => runCommand(() => {
            const grandparent = page.nodes.find(node => node.id === popupNode.parentId)?.parentId ?? ''
            updatePage(reparentContainer(page, popupNode.id, grandparent))
          })}>{label('lift')}</Command>
          <Command danger onClick={() => deleteContainer(popupNode)}>{label('deleteContainer')}</Command>
        </>}
      </>}
    </CanvasPopup>}
    <footer className="ap-editor__section ap-editor__publish">
      <div className="ap-editor__row">
        <button type="button" className="ap-editor__publish-button" disabled={publishDisabled || !!gestureDraw}
          onClick={() => publish(page.id)}>{label(publishing ? 'publishing' : 'publishPage')}</button>
        <button type="button" disabled={publishDisabled || !!gestureDraw}
          onClick={() => publish()}>{label('publishPrototype')}</button>
      </div>
      <WorkspaceStatus {...{ t, status }} />
    </footer>
  </div>
}

function CanvasPopup({ popup, editor, onClose, title, children }) {
  const panel = useRef(null)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const surface = editor.current
    const element = panel.current
    const win = surface.ownerDocument.defaultView
    function place() {
      const bounds = surface.getBoundingClientRect()
      const left = Math.max(bounds.left, 0) + 8
      const right = Math.min(bounds.right, win.innerWidth) - 8
      const top = Math.max(bounds.top, 0) + 8
      const bottom = Math.min(bounds.bottom, win.innerHeight) - 8
      element.style.maxHeight = `${Math.max(0, bottom - top)}px`
      const { width, height } = element.getBoundingClientRect()
      const anchor = popup.anchor?.getBoundingClientRect()
      element.style.left = `${Math.max(left, Math.min(right - width, anchor?.left ?? popup.x)) - bounds.left + surface.scrollLeft}px`
      element.style.top = `${Math.max(top, Math.min(bottom - height, anchor?.bottom ?? popup.y)) - bounds.top + surface.scrollTop}px`
    }
    place()
    const focusTarget = popup.kind === 'menu' ? '[role^="menuitem"]:not(:disabled)'
      : 'textarea, input:not(:disabled), select:not(:disabled), button:not(:disabled)'
    const firstControl = element.querySelector(focusTarget) ?? element
    firstControl.focus({ preventScroll: true })
    win.addEventListener('resize', place)
    surface.addEventListener('scroll', place)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    observer?.observe(surface)
    observer?.observe(element)
    return () => { win.removeEventListener('resize', place); surface.removeEventListener('scroll', place); observer?.disconnect() }
  }, [editor, popup])

  useEffect(() => {
    const element = panel.current
    function outside(event) {
      if (!element.contains(event.target) && !(popup.kind === 'drafts' && popup.anchor?.contains(event.target))) close.current()
    }
    element.ownerDocument.addEventListener('pointerdown', outside, true)
    return () => element.ownerDocument.removeEventListener('pointerdown', outside, true)
  }, [popup])

  function onKeyDown(event) {
    if (popup.kind !== 'menu') return
    if (event.key === 'Tab') { onClose(); return }
    const items = [...panel.current.querySelectorAll('[role^="menuitem"]:not(:disabled)')]
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const current = items.indexOf(event.target)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[index].focus()
  }

  return <div ref={panel} className="ap-editor__popup" role={popup.kind === 'menu' ? 'menu' : 'dialog'} tabIndex={-1}
    aria-label={title} onKeyDown={onKeyDown}>
    <strong className="ap-editor__popup-title">{title}</strong>{children}
  </div>
}

function Command({ checked, checkbox, danger, children, ...props }) {
  const role = checked === undefined ? 'menuitem' : checkbox ? 'menuitemcheckbox' : 'menuitemradio'
  return <button type="button" className={`ap-editor__command${danger ? ' ap-editor__danger' : ''}`} role={role} aria-checked={checked} tabIndex={-1} {...props}>
    <span aria-hidden="true">{checked ? '✓' : ''}</span>{children}
  </button>
}

function NoteEditor({ node, label, onCancel, onSave }) {
  const [note, setNote] = useState(node.note)
  return <form className="ap-editor__note-editor" onSubmit={event => { event.preventDefault(); onSave(note) }}>
    <textarea rows={5} aria-label={label('note')} maxLength={MAX_NOTE_LENGTH} value={note} onChange={event => setNote(event.target.value.replace(/\0/g, ''))} />
    <div className="ap-editor__row">
      <button type="submit">{label('saveNote')}</button><button type="button" onClick={onCancel}>{label('cancel')}</button>
    </div>
  </form>
}

function Confirm({ label, prompt, onConfirm, onCancel }) {
  return <div className="ap-editor__confirm" role="group" aria-label={label(prompt)}>
    <span>{label(prompt)}</span><div className="ap-editor__row">
      <button type="button" autoFocus onClick={onCancel}>{label('cancel')}</button>
      <button type="button" className="ap-editor__danger" onClick={onConfirm}>{label('confirm')}</button>
    </div>
  </div>
}
