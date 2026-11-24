import { CANVAS_WIDTH, DEFAULT_PAGE_ASPECT_RATIO, DEFAULT_PAGE_LAYOUT, MIN_NODE_SIZE } from './model.js'

function groupByParent(nodes) {
  const parents = new Map()
  for (const node of nodes) {
    const siblings = parents.get(node.parentId) ?? []
    siblings.push(node)
    parents.set(node.parentId, siblings)
  }
  return parents
}

function placeFreeAxis(position, size, dock, available, fill) {
  if (available === undefined) return [position, size]
  if (dock === 'stretch') return [0, Math.max(MIN_NODE_SIZE, available)]
  const slack = Math.max(0, available - size)
  if (dock === 'start') return [0, size]
  if (dock === 'center') return [slack / 2, size]
  if (dock === 'end') return [slack, size]
  return [position, fill ? Math.max(MIN_NODE_SIZE, available - position) : size]
}

function place(children, layout, sizes, available) {
  const { mode, gap, padding } = layout
  let cursor = padding
  let contentWidth = 0
  let contentHeight = 0
  const frames = children.map((node, index) => {
    const size = sizes[index]
    const fill = node.sizing === 'fill'
    const [left, width] = mode === 'free'
      ? placeFreeAxis(node.x, size.width, node.dockX, available?.width, fill)
      : [0, size.width]
    const [top, height] = mode === 'free'
      ? placeFreeAxis(node.y, size.height, node.dockY, available?.height, fill)
      : [0, size.height]
    const x = mode === 'horizontal' ? cursor : padding + left
    const y = mode === 'vertical' ? cursor : padding + top
    contentWidth = Math.max(contentWidth, x + width + padding)
    contentHeight = Math.max(contentHeight, y + height + padding)
    if (mode === 'horizontal') cursor += width + gap
    if (mode === 'vertical') cursor += height + gap
    return { x, y, width, height }
  })
  return { frames, contentWidth, contentHeight }
}

/** Logical canvas geometry, with weighted allocations independent of the view's zoom. */
export function computeLayout(page) {
  const containers = new Map()
  const grouped = groupByParent(page.nodes)
  const natural = new Map()

  function intrinsic(node) {
    if (natural.has(node.id)) return natural.get(node.id)
    const children = grouped.get(node.id) ?? []
    let size = { width: node.w, height: node.h }
    if (node.sizing === 'content' && children.length) {
      // Child docking uses the parent's final frame. Measure intrinsic content
      // from stored coordinates and sizes to avoid a sizing cycle.
      const { contentWidth, contentHeight } = place(children, node.layout, children.map(intrinsic))
      size = { width: Math.max(MIN_NODE_SIZE, contentWidth), height: Math.max(MIN_NODE_SIZE, contentHeight) }
    }
    natural.set(node.id, size)
    return size
  }

  function arrange(id, width, height, layout) {
    const children = grouped.get(id) ?? []
    const sizes = children.map(intrinsic)
    const horizontal = layout.mode === 'horizontal'
    const innerWidth = Math.max(0, width - 2 * layout.padding)
    const innerHeight = Math.max(0, height - 2 * layout.padding)
    if (layout.mode !== 'free') {
      const axis = horizontal ? 'width' : 'height'
      const fills = children.filter(node => node.sizing === 'fill')
      const fixed = children.reduce((total, node, index) => total + (node.sizing === 'fill' ? 0 : sizes[index][axis]), 0)
      const weight = fills.reduce((total, node) => total + (node.weight ?? 1), 0)
      const available = (horizontal ? innerWidth : innerHeight) - fixed - Math.max(0, children.length - 1) * layout.gap
      children.forEach((node, index) => {
        if (node.sizing !== 'fill') return
        const main = Math.max(MIN_NODE_SIZE, available * (node.weight ?? 1) / weight)
        sizes[index] = horizontal
          ? { width: main, height: Math.max(MIN_NODE_SIZE, innerHeight) }
          : { width: Math.max(MIN_NODE_SIZE, innerWidth), height: main }
      })
    }
    const { frames, contentWidth, contentHeight } = place(children, layout, sizes, { width: innerWidth, height: innerHeight })
    children.forEach((node, index) => {
      const frame = frames[index]
      const nested = arrange(node.id, frame.width, frame.height, node.layout)
      containers.set(node.id, { x: frame.x, y: frame.y, ...nested })
    })
    return { width, height, scrollWidth: Math.max(width, contentWidth), scrollHeight: Math.max(height, contentHeight) }
  }

  const [ratioWidth, ratioHeight] = (page.aspectRatio ?? DEFAULT_PAGE_ASPECT_RATIO).split(':').map(Number)
  const canvasHeight = Math.round(CANVAS_WIDTH * ratioHeight / ratioWidth)
  const root = arrange('', CANVAS_WIDTH, canvasHeight, page.layout ?? DEFAULT_PAGE_LAYOUT)
  return { width: root.width, height: root.height, containers, root }
}
