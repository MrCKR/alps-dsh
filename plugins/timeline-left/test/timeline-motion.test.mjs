import assert from 'node:assert/strict'
import test from 'node:test'
import { animateRecordArrival, appendedRecordIds } from '../src/modules/timeline/motion.js'

const row = (id, seq) => ({ id, seq })

test('only new tail rows animate, not initial history, prepends, or stream updates', () => {
  const older = row('old', 1)
  const tail = row('live', 4)
  const next = row('tool', 5)
  assert.deepEqual(appendedRecordIds([], [tail]), [])
  assert.deepEqual(appendedRecordIds([tail], [older, tail]), [])
  assert.deepEqual(appendedRecordIds([tail], [{ ...tail, detail: 'stream update' }]), [])
  assert.deepEqual(appendedRecordIds([tail], [next]), [])
  assert.deepEqual(appendedRecordIds([tail], [older, tail, next]), ['tool'])
})

test('arrival animates only matching visible-list rows and honors reduced motion', () => {
  const played = []
  const children = ['old', 'new'].map(recordId => ({ dataset: { recordId }, animate: () => played.push(recordId) }))
  let visible = true
  let reduced = false
  const list = { children, getClientRects: () => visible ? [{}] : [] }
  globalThis.window = { matchMedia: () => ({ matches: reduced }) }
  try {
    animateRecordArrival(list, ['new'])
    reduced = true
    animateRecordArrival(list, ['old'])
    reduced = false
    visible = false
    animateRecordArrival(list, ['old'])
    assert.deepEqual(played, ['new'])
  } finally {
    delete globalThis.window
  }
})
