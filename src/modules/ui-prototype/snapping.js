import { MAX_COORDINATE, MAX_NODE_SIZE, MIN_NODE_SIZE } from './model.js'

const SNAP_DISTANCE = 7
const RELEASE_DISTANCE = 11

function snapAxis(start, size, parentSize, siblings, positionKey, sizeKey, resizeEdge, scale, previous) {
  // Resize uses the raw rectangle's opposite edge as its anchor.
  const fixedEdge = resizeEdge === 'start' ? start + size : start
  if (resizeEdge && size < MIN_NODE_SIZE) {
    size = MIN_NODE_SIZE
    if (resizeEdge === 'start') start = fixedEdge - size
  }

  const offsets = { start: 0, center: size / 2, end: size }
  let nearest
  let locked

  function consider(edge, target, parent = false) {
    if (!Number.isFinite(target) || (resizeEdge && resizeEdge !== edge)) return
    const nextStart = resizeEdge === 'end' ? fixedEdge : target - (resizeEdge === 'start' ? 0 : offsets[edge])
    if (nextStart < 0 || nextStart > MAX_COORDINATE) return
    if (resizeEdge) {
      const snappedSize = resizeEdge === 'start' ? fixedEdge - target : target - fixedEdge
      if (snappedSize < MIN_NODE_SIZE || snappedSize > MAX_NODE_SIZE) return
    }
    const distance = Math.abs(target - (start + offsets[edge])) * scale
    if (distance <= RELEASE_DISTANCE && previous?.edge === edge && previous.target === target) {
      locked = { edge, target }
    }
    if (distance > SNAP_DISTANCE) return
    const preferred = !nearest || distance < nearest.distance || (distance === nearest.distance && (
      (parent && !nearest.parent) || (parent === nearest.parent && target < nearest.target)
    ))
    if (preferred) nearest = { edge, target, distance, parent }
  }

  consider('start', 0, true)
  consider('center', parentSize / 2, true)
  consider('end', parentSize, true)

  for (const sibling of siblings) {
    const siblingStart = sibling[positionKey]
    const siblingSize = sibling[sizeKey]
    const siblingEnd = siblingStart + siblingSize
    consider('start', siblingStart)
    consider('start', siblingEnd)
    consider('end', siblingStart)
    consider('end', siblingEnd)
    consider('center', siblingStart + siblingSize / 2)
  }

  const selected = locked ?? nearest
  if (!selected) return { start, size }
  const { edge, target } = selected
  const lock = { edge, target }
  if (resizeEdge === 'start') return { start: target, size: fixedEdge - target, lock }
  if (resizeEdge === 'end') return { start, size: target - fixedEdge, lock }
  return { start: target - offsets[edge], size, lock }
}

/** Snap a move or resize in parent-content coordinates. The caller excludes the manipulated box from siblings. */
export function snapBox(box, { width, height, siblings = [], scale = 1, handle = '', previous, disabled = false }) {
  const raw = { x: box.x, y: box.y, w: box.w, h: box.h }
  const guides = {}
  const locks = {}
  if (disabled) return { box: raw, guides, locks }

  const screenScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const axes = [
    { position: 'x', size: 'w', bound: width, startHandle: 'w', endHandle: 'e' },
    { position: 'y', size: 'h', bound: height, startHandle: 'n', endHandle: 's' },
  ]
  for (const { position, size, bound, startHandle, endHandle } of axes) {
    let edge
    if (handle) {
      if (handle.includes(startHandle)) edge = 'start'
      else if (handle.includes(endHandle)) edge = 'end'
      else continue
    }
    const result = snapAxis(raw[position], raw[size], bound, siblings, position, size, edge, screenScale, previous?.[position])
    raw[position] = result.start
    raw[size] = result.size
    if (result.lock) {
      guides[position] = result.lock.target
      locks[position] = result.lock
    }
  }
  return { box: raw, guides, locks }
}
