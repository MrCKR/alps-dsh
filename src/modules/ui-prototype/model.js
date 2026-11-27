export const CANVAS_WIDTH = 800
export const CANVAS_HEIGHT = 520
export const DEFAULT_PAGE_ASPECT_RATIO = '20:13'
export const PAGE_ASPECT_RATIOS = Object.freeze([DEFAULT_PAGE_ASPECT_RATIO, '16:9', '16:10', '4:3', '1:1', '9:16'])
export const MIN_NODE_SIZE = 16
export const MAX_NODE_SIZE = 4096
export const MAX_COORDINATE = 16384
export const MAX_NOTE_LENGTH = 1000
export const PAGE_LAYOUT_MODES = Object.freeze(['free', 'vertical', 'horizontal'])
export const NODE_DOCK_MODES = Object.freeze(['start', 'center', 'end', 'stretch'])
export const DEFAULT_PAGE_LAYOUT = Object.freeze({ mode: 'free', gap: 12, padding: 0 })
export const MAX_LAYOUT_GAP = 96
export const MAX_LAYOUT_PADDING = 96
export const MAX_PAGES = 8
export const MAX_NODES = 64
export const MAX_DEPTH = 8
export const MAX_COMMAND_BYTES = 384 * 1024
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function isDraftId(value) {
  return typeof value === 'string' && value.length === 36 && DRAFT_ID.test(value)
}

export function isPrototypeId(value) {
  return typeof value === 'string' && !/[^a-z0-9-]/u.test(value) && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)
}

function referenceLabel(value) {
  // Keep display names on the same line and prevent nested @file tokens.
  return JSON.stringify(value).replace(/[@\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function formatDraftReference({ id, title, page }) {
  if (!isDraftId(id) || typeof title !== 'string') return undefined
  if (page !== undefined && (!isPrototypeId(page?.id) || typeof page.name !== 'string')) return undefined
  // Space after @ keeps this text reference outside the host's @path grammar.
  const target = page ? `scope=page draftId=${id} pageId=${page.id}` : `scope=draft draftId=${id}`
  const label = page ? `title=${referenceLabel(title)} page=${referenceLabel(page.name)}` : `title=${referenceLabel(title)}`
  return `@ [ui-prototype-draft ${target}] ${label}`
}

export function blankPrototype(title, pageName) {
  return { title, pages: [{ id: 'page-1', name: pageName, nodes: [], layout: DEFAULT_PAGE_LAYOUT }] }
}

export function makeContainer(id, parentId = '', geometry = {}) {
  return {
    id, parentId, x: geometry.x ?? 24, y: geometry.y ?? 24, w: geometry.w ?? 240, h: geometry.h ?? 140,
    note: '', layout: DEFAULT_PAGE_LAYOUT, sizing: 'fixed', weight: 1, scroll: false,
  }
}

export function childrenOf(page, parentId = '') {
  return page.nodes.filter(node => node.parentId === parentId)
}

function invalid() {
  throw new TypeError('Invalid UI prototype document')
}

function string(value, max) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) invalid()
  return value
}

function id(value) {
  if (!isPrototypeId(value)) invalid()
  return value
}

function coordinate(value, min, max) {
  if (!Number.isFinite(value)) invalid()
  return Math.max(min, Math.min(max, Math.round(value)))
}

function normalizeLayout(layout) {
  if (!layout || !PAGE_LAYOUT_MODES.includes(layout.mode)) invalid()
  return {
    mode: layout.mode,
    gap: coordinate(layout.gap, 0, MAX_LAYOUT_GAP),
    padding: coordinate(layout.padding, 0, MAX_LAYOUT_PADDING),
  }
}

function legacyNote(node, pageNames) {
  const labels = { box: '容器', text: '文本', button: '按钮', input: '输入框', image: '图片占位', list: '列表' }
  if (!Object.hasOwn(labels, node.type)) invalid()
  const text = string(node.text, 800).trim()
  const notes = string(node.notes, 400).trim()
  const target = pageNames.get(node.target)
  return [labels[node.type], text, notes, target && `点击后跳转至「${target}」`].filter(Boolean).join('\n').slice(0, MAX_NOTE_LENGTH)
}

function normalizeContainer(node, pageNames) {
  const containerId = id(node?.id)
  const legacy = node.type !== undefined && node.note === undefined
  const parentId = legacy || node.parentId === '' ? '' : id(node.parentId)
  const sizing = legacy ? 'fixed' : node.sizing
  if (!['fixed', 'content', 'fill'].includes(sizing) || (node.scroll !== undefined && typeof node.scroll !== 'boolean')) invalid()
  const { dockX, dockY } = node
  if ((dockX !== undefined && !NODE_DOCK_MODES.includes(dockX))
    || (dockY !== undefined && !NODE_DOCK_MODES.includes(dockY))) invalid()
  return {
    id: containerId,
    parentId,
    x: coordinate(node.x ?? (legacy ? undefined : 24), 0, MAX_COORDINATE),
    y: coordinate(node.y ?? (legacy ? undefined : 24), 0, MAX_COORDINATE),
    w: coordinate(node.w ?? (legacy ? undefined : 240), MIN_NODE_SIZE, MAX_NODE_SIZE),
    h: coordinate(node.h ?? (legacy ? undefined : 140), MIN_NODE_SIZE, MAX_NODE_SIZE),
    note: legacy ? legacyNote(node, pageNames) : string(node.note ?? '', MAX_NOTE_LENGTH),
    layout: legacy || node.layout === undefined ? DEFAULT_PAGE_LAYOUT : normalizeLayout(node.layout),
    sizing,
    weight: coordinate(node.weight ?? 1, 1, 1000),
    scroll: node.scroll ?? false,
    ...(dockX === undefined ? {} : { dockX }),
    ...(dockY === undefined ? {} : { dockY }),
  }
}

function groupContainers(nodes) {
  const byParent = new Map()
  for (const node of nodes) {
    if (!byParent.has(node.parentId)) byParent.set(node.parentId, [])
    byParent.get(node.parentId).push(node)
  }
  return byParent
}

function flattenContainers(byParent, expectedCount) {
  const ordered = []
  function visit(parentId, depth) {
    const children = byParent.get(parentId) ?? []
    if (children.length && depth > MAX_DEPTH) return false
    for (const node of children) {
      ordered.push(node)
      if (!visit(node.id, depth + 1)) return false
    }
    return true
  }
  // Missing parents and cycles are unreachable from the page's root.
  return visit('', 1) && ordered.length === expectedCount ? ordered : undefined
}

export function normalizePrototype(value) {
  if (!Array.isArray(value?.pages) || value.pages.length < 1 || value.pages.length > MAX_PAGES) invalid()
  const title = string(value.title, 80)
  const pageNames = new Map(value.pages.map(page => [id(page?.id), string(page.name, 80)]))
  if (pageNames.size !== value.pages.length) invalid()
  const pages = value.pages.map(page => {
    if (!Array.isArray(page.nodes) || page.nodes.length > MAX_NODES) invalid()
    const nodes = page.nodes.map(node => normalizeContainer(node, pageNames))
    if (new Set(nodes.map(node => node.id)).size !== nodes.length) invalid()
    const ordered = flattenContainers(groupContainers(nodes), nodes.length)
    if (!ordered) invalid()
    const { aspectRatio } = page
    if (aspectRatio !== undefined && !PAGE_ASPECT_RATIOS.includes(aspectRatio)) invalid()
    return {
      id: page.id, name: pageNames.get(page.id), nodes: ordered,
      layout: page.layout === undefined ? DEFAULT_PAGE_LAYOUT : normalizeLayout(page.layout),
      ...(aspectRatio === undefined ? {} : { aspectRatio }),
    }
  })
  return { title, pages }
}

export function reparentContainer(page, id, targetParentId, { index, x, y } = {}) {
  const node = page.nodes.find(node => node.id === id)
  if (!node || id === targetParentId || (targetParentId !== '' && !page.nodes.some(node => node.id === targetParentId))) return page
  const grouped = groupContainers(page.nodes.filter(node => node.id !== id))
  const siblings = grouped.get(targetParentId) ?? []
  const previousIndex = node.parentId === targetParentId
    ? childrenOf(page, node.parentId).findIndex(item => item.id === id)
    : -1
  const destination = Number.isInteger(index)
    ? Math.max(0, Math.min(siblings.length, index))
    : previousIndex >= 0 ? previousIndex : siblings.length
  const moved = { ...node, parentId: targetParentId }
  if (Number.isFinite(x)) moved.x = coordinate(x, 0, MAX_COORDINATE)
  if (Number.isFinite(y)) moved.y = coordinate(y, 0, MAX_COORDINATE)
  if (previousIndex === destination && node.x === moved.x && node.y === moved.y) return page
  siblings.splice(destination, 0, moved)
  grouped.set(targetParentId, siblings)
  const nodes = flattenContainers(grouped, page.nodes.length)
  return nodes ? { ...page, nodes } : page
}

export function moveContainer(page, id, delta) {
  if (delta !== 1 && delta !== -1) return page
  const node = page.nodes.find(node => node.id === id)
  if (!node) return page
  const siblings = childrenOf(page, node.parentId)
  const destination = siblings.findIndex(item => item.id === id) + delta
  if (destination < 0 || destination >= siblings.length) return page
  return reparentContainer(page, id, node.parentId, { index: destination })
}

export function removeContainer(page, id) {
  if (!page.nodes.some(node => node.id === id)) return page
  const grouped = groupContainers(page.nodes)
  const remove = new Set([id])
  function visit(parentId) {
    for (const child of grouped.get(parentId) ?? []) {
      remove.add(child.id)
      visit(child.id)
    }
  }
  visit(id)
  return { ...page, nodes: page.nodes.filter(node => !remove.has(node.id)) }
}

export function prepareChatInsertion(inputActions, phase) {
  if (phase !== 'plain' || typeof inputActions?.captureInsertion !== 'function'
    || typeof inputActions.insertText !== 'function') return undefined
  const span = inputActions.captureInsertion()
  if (!span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) return undefined
  // Place the reference beside a selection. Existing text and chips stay intact.
  return reference => reference ? inputActions.insertText(`\n${reference}\n`, { ...span, start: span.end }) : false
}
