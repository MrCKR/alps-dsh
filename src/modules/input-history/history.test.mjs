import test from 'node:test'
import assert from 'node:assert/strict'
import { createHistoryCursor, sentMessages } from './history.js'

const message = (seq, text, kind = 'user', source = 'user', visibility = 'visible') => ({
  kind, visibility, data: { seq, source: { kind: source }, content: [{ type: 'text', text }, { type: 'image' }] },
})

test('selects only visible sent text in the order it was sent', () => {
  const nodes = new Map([
    ['old', message(12, '第一条')],
    ['agent', message(30, '代理通知', 'user', 'relay')],
    ['rewound', message(31, '已撤回', 'user', 'user', 'hidden')],
    ['steer', message(29, '保留\n换行', 'steering')],
    ['reply', message(33, '助手回复', 'assistant')],
    ['blank', message(34, ' ')],
  ])
  assert.deepEqual(sentMessages({ order: [...nodes.keys()], nodes }), [
    { key: 'steer', seq: 29, text: '保留\n换行' },
    { key: 'old', seq: 12, text: '第一条' },
  ])
})

test('moves across sent messages and restores the original draft at the end', () => {
  const cursor = createHistoryCursor()
  const history = () => [{ key: 'b', text: 'new' }, { key: 'a', text: 'old' }]
  assert.equal(cursor.move('older', history, 'unsent', false), undefined)
  assert.equal(cursor.move('older', history, 'unsent', true), 'new')
  assert.equal(cursor.move('older', history, 'new', false), 'old')
  assert.equal(cursor.move('older', history, 'old', false), 'old')
  assert.equal(cursor.move('newer', history, 'old', false), 'new')
  assert.equal(cursor.move('newer', history, 'new', false), 'unsent')
  assert.equal(cursor.move('newer', history, 'unsent', true), undefined)
})

test('preserves edits and leaves browsing when the selected message disappears', () => {
  const cursor = createHistoryCursor()
  const history = () => [{ key: 'a', text: 'sent' }]
  assert.equal(cursor.move('older', history, '', true), 'sent')
  assert.equal(cursor.move('newer', history, 'edited', true), undefined)
  assert.equal(cursor.move('older', history, 'edited', true), 'sent')
  assert.equal(cursor.move('older', () => [], 'sent', true), 'edited')
})
