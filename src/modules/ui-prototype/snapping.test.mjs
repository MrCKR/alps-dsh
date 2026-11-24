import assert from 'node:assert/strict'
import test from 'node:test'
import { MIN_NODE_SIZE } from './model.js'
import { snapBox } from './snapping.js'

const rect = (x, y, w, h) => ({ x, y, w, h })

function bounds(width, height, options) {
  return { width, height, ...options }
}

test('moving snaps each edge to its corresponding parent edge', () => {
  const topLeft = snapBox(rect(6, 4, 30, 20), bounds(100, 80))
  assert.deepEqual(topLeft.box, rect(0, 0, 30, 20))
  assert.deepEqual(topLeft.guides, { x: 0, y: 0 })

  const bottomRight = snapBox(rect(65, 55, 30, 20), bounds(100, 80))
  assert.deepEqual(bottomRight.box, rect(70, 60, 30, 20))
  assert.deepEqual(bottomRight.guides, { x: 100, y: 80 })
})

test('moving centers the shape within a nested parent’s usable dimensions', () => {
  const result = snapBox(rect(33, 33, 30, 20), bounds(100, 80))
  assert.deepEqual(result.box, rect(35, 30, 30, 20))
  assert.deepEqual(result.guides, { x: 50, y: 40 })
})

test('siblings offer cross-edge adjacency, same-edge alignment, and center alignment', () => {
  const sibling = rect(125, 56, 80, 60)
  const adjacent = snapBox(rect(92, 58, 30, 25), bounds(400, 300, { siblings: [sibling] }))
  assert.deepEqual(adjacent.box, rect(95, 56, 30, 25))
  assert.deepEqual(adjacent.guides, { x: 125, y: 56 })

  const centered = snapBox(rect(140, 68, 40, 30), bounds(400, 300, { siblings: [sibling] }))
  assert.deepEqual(centered.box, rect(145, 71, 40, 30))
  assert.deepEqual(centered.guides, { x: 165, y: 86 })
})

test('a parent guide wins an equal-distance tie and peer ties are deterministic', () => {
  const parentTie = snapBox(rect(5, 52, 30, 20), bounds(200, 180, { siblings: [rect(10, 22, 75, 20)] }))
  assert.equal(parentTie.box.x, 0)
  assert.equal(parentTie.guides.x, 0)

  const siblings = [rect(104, 102, 80, 50), rect(96, 220, 70, 25)]
  const box = rect(100, 71, 30, 36)
  const first = snapBox(box, bounds(400, 300, { siblings }))
  assert.equal(first.guides.x, 96)
  assert.deepEqual(first, snapBox(box, bounds(400, 300, { siblings: [...siblings].reverse() })))
})

test('zoom converts engagement and release to screen pixels', () => {
  const options = bounds(300, 200, { scale: 2 })
  const first = snapBox(rect(3.5, 36, 25, 35), options)
  assert.deepEqual(first.guides, { x: 0 })

  const held = snapBox(rect(5.5, 36, 25, 35), { ...options, previous: first.locks })
  assert.equal(held.box.x, 0)
  const releasedBox = rect(5.51, 36, 25, 35)
  assert.deepEqual(snapBox(releasedBox, { ...options, previous: first.locks }), { box: releasedBox, guides: {}, locks: {} })

  const zoomedOut = snapBox(rect(13, 36, 25, 35), bounds(300, 200, { scale: 0.5 }))
  assert.deepEqual(zoomedOut.guides, { x: 0 })
})

test('an engaged guide holds near a competing target and clears when disabled', () => {
  const first = snapBox(rect(3, 62, 25, 25), bounds(200, 200))
  const box = rect(8, 62, 25, 25)
  const siblings = [rect(8, 130, 51, 20)]
  const opts = bounds(200, 200, { siblings, previous: first.locks })
  const held = snapBox(box, opts)
  assert.deepEqual(held.guides, { x: 0 })
  assert.deepEqual(snapBox(box, { ...opts, disabled: true }), { box, guides: {}, locks: {} })
  assert.deepEqual(snapBox(box, { ...opts, previous: undefined }).guides, { x: 8 })
  assert.deepEqual(box, rect(8, 62, 25, 25))
})

test('a lock expires if its sibling guide disappears', () => {
  const sibling = rect(110, 111, 27, 30)
  const first = snapBox(rect(80, 29, 26, 25), bounds(300, 200, { siblings: [sibling] }))
  assert.equal(first.guides.x, 110)
  const box = rect(79, 29, 26, 25)
  assert.deepEqual(snapBox(box, bounds(300, 200, { previous: first.locks })), { box, guides: {}, locks: {} })
})

test('corner resize snaps requested edges while preserving the opposite corner', () => {
  const nw = snapBox(rect(3, 4, 57, 36), bounds(120, 80, { handle: 'nw' }))
  assert.deepEqual(nw.box, rect(0, 0, 60, 40))
  assert.deepEqual(nw.guides, { x: 0, y: 0 })

  const se = snapBox(rect(60, 40, 57, 35), bounds(120, 80, { handle: 'se' }))
  assert.deepEqual(se.box, rect(60, 40, 60, 40))
  assert.deepEqual(se.guides, { x: 120, y: 80 })
})

test('resizing opposing edges separately produces exact parent bounds', () => {
  const left = snapBox(rect(4, 5, 84, 25), bounds(100, 80, { handle: 'w' }))
  assert.deepEqual(left.box, rect(0, 5, 88, 25))
  assert.deepEqual(left.guides, { x: 0 })
  const right = snapBox(rect(left.box.x, left.box.y, 96, left.box.h), bounds(100, 80, { handle: 'e' }))
  assert.deepEqual(right.box, rect(0, 5, 100, 25))
  assert.deepEqual(right.guides, { x: 100 })
})

test('resize rejects guides that would move a fixed edge or violate the minimum size', () => {
  const start = rect(40, 32, MIN_NODE_SIZE, 31)
  const sibling = rect(52, 101, 30, 20)
  assert.deepEqual(snapBox(start, bounds(300, 200, { handle: 'e', siblings: [sibling] })), { box: start, guides: {}, locks: {} })

  const west = snapBox(rect(8, 32, 6, 31), bounds(300, 200, { handle: 'w' }))
  assert.deepEqual(west.box, rect(-2, 32, MIN_NODE_SIZE, 31))
  assert.deepEqual(west.guides, {})
})
