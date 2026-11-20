import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { edgeGeometry } from '../surface.js'

const body = { top: 115, width: 580, height: 640 }
const panel = { top: 40, width: 340, height: 715 }

test('right rail reserves space inside the first docked tab body without moving panel chrome', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /\[data-sidebar-right-panel\]:has\(> \.alps-rightbar-edge\[data-edge-side='panel'\]\)\s*\{/)
  assert.match(css, /\[data-dockkit-pane\]\[data-dockkit-host='dock'\]\[data-dockkit-column='0'\]\s+\[data-sidebar-right-tab\]:has\(> \[data-slot='sidebar\.right\.pane\.tab'\]\)\s*\{[^}]*padding-left: 26px/)
})

test('split rails align below both headers, using the actual tab body', () => {
  assert.deepEqual(edgeGeometry('split', body, panel, 78), { conversationTop: 0, panelTop: 75 })
  assert.deepEqual(edgeGeometry('split', body, panel, 129.2), { conversationTop: 15, panelTop: 90 })
  assert.deepEqual(edgeGeometry('split', { ...body, width: 400 }, { ...panel, width: 299.5 }, 78), { conversationTop: 0, panelTop: 75 })
})

test('a single rail starts at its own content boundary', () => {
  assert.deepEqual(edgeGeometry('closed', body, undefined, undefined), { conversationTop: 0, panelTop: undefined })
  assert.deepEqual(edgeGeometry('fullscreen', undefined, panel, 78), { conversationTop: undefined, panelTop: 38 })
})

test('split rails never leave a lone action when the other side cannot fit', () => {
  const hidden = { conversationTop: undefined, panelTop: undefined }
  assert.deepEqual(edgeGeometry('split', { ...body, width: 399 }, panel, 80), hidden)
  assert.deepEqual(edgeGeometry('split', body, { ...panel, width: 279 }, 78), hidden)
  assert.deepEqual(edgeGeometry('split', body, panel, undefined), hidden)
  assert.deepEqual(edgeGeometry('split', body, { ...panel, height: 82 }, 78), hidden)
})
