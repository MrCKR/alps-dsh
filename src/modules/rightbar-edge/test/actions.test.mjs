import assert from 'node:assert/strict'
import test from 'node:test'
import { activateEdge, surfaceMode, surfaces } from '../actions.js'

function fixture({ expanded, mounted = 's1', target = { sessionId: 's1', host: 'dock' } }) {
  const calls = []
  return {
    calls,
    sidebar: {
      mounted: { getSnapshot: () => mounted },
      isExpanded: () => expanded,
      toggleExpanded: () => calls.push('toggle'),
      commandTarget: element => { assert.equal(element, null); return target },
      toggleFullscreen: value => calls.push(['fullscreen', value]),
    },
  }
}

test('controls match the four agreed placements and disappear without a recognised surface', () => {
  assert.equal(surfaceMode('unknown', false), undefined)
  assert.equal(surfaceMode('fullscreen', false), 'closed')
  for (const [presentation, expanded, expected] of [
    ['push', false, [['conversation', 'open']]],
    ['push', true, [['conversation', 'collapse'], ['panel', 'fullscreen']]],
    ['fullscreen', true, [['panel', 'restore']]],
  ]) {
    assert.deepEqual(surfaces[surfaceMode(presentation, expanded)].map(({ side, action }) => [side, action]), expected)
  }
})

test('each edge invokes only the native sidebar command for its current layout', () => {
  for (const [mode, action, expected] of [
    ['closed', 'open', 'toggle'], ['split', 'collapse', 'toggle'],
    ['split', 'fullscreen', ['fullscreen', { sessionId: 's1', host: 'dock' }]],
    ['fullscreen', 'restore', ['fullscreen', { sessionId: 's1', host: 'dock' }]],
  ]) {
    const { sidebar, calls } = fixture({ expanded: mode !== 'closed' })
    assert.equal(activateEdge(sidebar, 's1', mode, action), true)
    assert.deepEqual(calls, [expected])
  }
})

test('stale clicks and unavailable or floating targets do not change the layout', () => {
  for (const [options, mode, action] of [
    [{ expanded: true, mounted: 's2' }, 'split', 'collapse'],
    [{ expanded: true }, 'closed', 'open'],
    [{ expanded: false }, 'split', 'collapse'],
    [{ expanded: true }, 'fullscreen', 'fullscreen'],
    [{ expanded: true }, undefined, 'restore'],
    [{ expanded: true, target: null }, 'split', 'fullscreen'],
    [{ expanded: true, target: { sessionId: 's2', host: 'dock' } }, 'fullscreen', 'restore'],
    [{ expanded: true, target: { sessionId: 's1', host: 'float' } }, 'fullscreen', 'restore'],
  ]) {
    const { sidebar, calls } = fixture(options)
    assert.equal(activateEdge(sidebar, 's1', mode, action), false)
    assert.deepEqual(calls, [])
  }
})
