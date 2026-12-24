import test from 'node:test'
import assert from 'node:assert/strict'
import { createVoiceController } from './client/voice.js'

// No real composer or timers. Every submit records exactly what the fake editor
// would have sent, so an accidental send of an older partial is visible too.
function fixture(mode = 'mode2', draft = '') {
  let now = 0
  let nextId = 0
  const tasks = new Map()
  const setTimer = (fn, ms) => {
    const id = nextId++
    tasks.set(id, { fn, time: now + ms })
    return id
  }
  function advance(ms) {
    const until = now + ms
    while (tasks.size) {
      const [id, task] = [...tasks].sort((a, b) => a[1].time - b[1].time)[0]
      if (task.time > until) break
      tasks.delete(id)
      now = task.time
      task.fn()
    }
    now = until
  }
  const sent = []
  const toasts = []
  const state = { voice: { state: 'idle' } }
  const doc = { querySelector: () => null, hidden: false }
  const bridge = {
    sessionId: 'a', inputSnapshot: { draft, draftRev: 0, phase: 'plain' },
    inputActions: {
      captureInsertion: () => ({ draftRev: bridge.inputSnapshot.draftRev }),
      insertText(text, span) {
        const input = bridge.inputSnapshot
        assert.equal(span.draftRev, input.draftRev)
        input.draft = input.draft.slice(0, span.start) + text + input.draft.slice(span.end)
        input.draftRev++
        return true
      },
      submit() { sent.push([bridge.sessionId, bridge.inputSnapshot.draft]) },
    },
  }
  const ctrl = createVoiceController({
    bridge, patch: next => Object.assign(state, next), getState: () => state,
    translate: key => key, showToast: text => toasts.push(text), doc,
    setTimer, clearTimer: id => tasks.delete(id),
  })
  const voice = (voiceId, state, text, extra) => ctrl.handle({ type: 'voice', voiceId, state, voiceMode: mode, text, ...extra })
  const release = id => { voice(id, 'recording'); voice(id, 'finalizing') }
  const tap = (id, doubleClickMs) => { voice(id, 'recording'); voice(id, 'cancelled', '', { doubleClickMs }) }
  const double = voiceId => ctrl.handle({ type: 'action', action: 'voice.doubleTap', voiceId, voiceMode: mode })
  return { ctrl, voice, release, tap, double, tasks, advance, sent, state, bridge, doc, toasts }
}

test('phrases about navigation stay literal dictation, never remote commands', () => {
  const f = fixture('mode1', '保留原文')
  f.voice(1, 'recording')
  f.voice(1, 'partial', '遥控')
  f.voice(1, 'finalizing')
  f.voice(1, 'final', '遥控，下一页。')
  f.advance(1000)
  assert.equal(f.bridge.inputSnapshot.draft, '保留原文 遥控，下一页。')
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.toasts, [])
  f.ctrl.dispose()
})

test('mode1 double tap waits for pending finals and never sends the partial or the old draft', () => {
  const f = fixture('mode1', '原文')
  f.voice(1, 'recording')
  f.voice(1, 'partial', '临时')
  f.voice(1, 'finalizing')
  f.tap(2)
  f.double(2)
  f.advance(2000)
  assert.deepEqual(f.sent, [])
  f.voice(1, 'final', '定稿')
  f.voice(1, 'final', '重复')
  f.double(2)
  f.advance(0)
  assert.deepEqual(f.sent, [['a', '原文 定稿']])
  assert.equal(f.tasks.size, 0)
})

test('mode1 only a matching double tap submits a nonblank draft', () => {
  const f = fixture('mode1', '  ')
  f.tap(1)
  f.double(1)
  assert.deepEqual(f.toasts, ['tvRemote.hud.emptyDraft'])
  f.release(2)
  f.voice(2, 'final', '第一段')
  f.tap(3)
  f.double(300)
  f.advance(1000)
  assert.deepEqual(f.sent, [])
  f.tap(4)
  f.double(4)
  f.advance(0)
  assert.deepEqual(f.sent, [['a', '第一段']])
})

test('mode2 starts at release, not at ASR completion; waits for both', () => {
  for (const delay of [300, 1600]) {
    const f = fixture()
    f.release(1)
    f.advance(delay)
    assert.deepEqual(f.sent, [])
    f.voice(1, 'final', '结果')
    if (delay < 420) f.advance(419 - delay)
    assert.deepEqual(f.sent, [])
    f.advance(delay < 420 ? 1 : 0)
    assert.deepEqual(f.sent, [['a', '结果']])
  }
})

test('mode2 first tap pauses even at 419 ms; double tap survives a late final and the next hold appends', () => {
  for (const order of ['early', 'during', 'late']) {
    const f = fixture()
    f.release(1)
    if (order === 'early') f.voice(1, 'final', '暂存')
    f.advance(419)
    f.voice(2, 'recording')
    f.advance(120)
    f.voice(2, 'cancelled', null, { doubleClickMs: 650 })
    if (order === 'during') f.voice(1, 'final', '暂存')
    f.advance(640)
    f.double(2)
    if (order === 'late') f.voice(1, 'final', '暂存')
    f.advance(1000)
    assert.deepEqual(f.sent, [])
    assert.equal(f.bridge.inputSnapshot.draft, '暂存')
    f.release(3)
    f.voice(3, 'final', '续写')
    f.advance(420)
    assert.deepEqual(f.sent, [['a', '暂存 续写']])
  }
})

test('mode2 single tap does not discard an armed send', () => {
  const f = fixture()
  f.release(1)
  f.voice(1, 'final', '完整')
  f.advance(400)
  f.tap(2, 500)
  f.advance(499)
  assert.deepEqual(f.sent, [])
  f.advance(100)
  assert.deepEqual(f.sent, [['a', '完整']])
})

test('out-of-order finals retain recording order and only the latest release can trigger sending', () => {
  for (const mode of ['mode1', 'mode2']) {
    const f = fixture(mode, '开头\n')
    f.voice(1, 'recording')
    f.voice(1, 'partial', '错字')
    f.voice(1, 'finalizing')
    f.advance(300)
    f.voice(2, 'recording')
    f.voice(2, 'partial', '暂定')
    f.voice(1, 'partial', '过期')
    f.voice(2, 'finalizing')
    f.voice(2, 'final', '第二段')
    f.advance(1200)
    assert.deepEqual(f.sent, [])
    f.voice(1, 'final', '第一段')
    assert.equal(f.bridge.inputSnapshot.draft, '开头\n第一段 第二段')
    if (mode === 'mode1') { f.tap(3); f.double(3) }
    f.advance(0)
    assert.deepEqual(f.sent, [['a', '开头\n第一段 第二段']])
  }
})

test('empty, failed or cancelled speech restores only its own partial', () => {
  for (const state of ['final', 'error', 'cancelled', 'unprepared']) {
    const f = fixture('mode2', '保留')
    f.voice(1, 'recording')
    f.voice(1, 'partial', '噪音')
    f.voice(1, state, '  ')
    f.advance(999)
    assert.equal(f.bridge.inputSnapshot.draft, '保留')
    assert.deepEqual(f.sent, [])
    assert.equal(f.tasks.size, 0)
  }
})

test('manual edits before final and before delayed submit win, even if text is subsequently restored', () => {
  for (const beforeFinal of [true, false]) {
    for (const undo of [false, true]) {
      const f = fixture()
      f.voice(1, 'recording')
      f.voice(1, 'partial', '部分')
      f.voice(1, 'finalizing')
      if (!beforeFinal) f.voice(1, 'final', '全部')
      const input = f.bridge.inputSnapshot
      const expected = undo ? input.draft : '键盘编辑'
      input.draft = expected
      input.draftRev += 2
      if (beforeFinal) f.voice(1, 'final', '全部')
      f.advance(1000)
      assert.equal(input.draft, expected)
      assert.deepEqual(f.sent, [])
    }
  }
})

test('reset forgets pending recognition, first taps and scheduled submits across session changes', () => {
  const f = fixture('mode1', '旧草稿')
  f.release(1)
  f.tap(2)
  f.ctrl.reset()
  f.bridge.sessionId = 'b'
  f.bridge.inputSnapshot.draft = '新草稿'
  f.double(2)
  f.voice(1, 'partial', '旧临时')
  f.voice(1, 'final', '旧定稿')
  assert.equal(f.bridge.inputSnapshot.draft, '新草稿')
  f.tap(3)
  f.double(3)
  const queued = [...f.tasks.values()][0].fn
  f.ctrl.reset()
  assert.equal(f.tasks.size, 0)
  queued()
  assert.deepEqual(f.sent, [])
})

test('changing focus, settings, attachments, phase or composer invalidates an armed submit', () => {
  for (const change of [
    f => { f.bridge.sessionId = 'b' },
    f => { f.bridge.inputActions = { ...f.bridge.inputActions } },
    f => { f.doc.querySelector = () => ({}) },
    f => { f.doc.hidden = true },
    f => { f.bridge.inputSnapshot.attachmentIds = ['new'] },
    f => { f.bridge.inputSnapshot.phase = 'sending' },
    f => f.ctrl.dispose(),
  ]) {
    const f = fixture()
    f.release(1)
    f.voice(1, 'final', '待发送')
    change(f)
    f.advance(999)
    assert.deepEqual(f.sent, [])
    assert.equal(f.tasks.size, 0)
  }
})

test('a recording started in settings stays preview-only even when settings closes', () => {
  const f = fixture('mode2', '后台')
  f.doc.querySelector = () => ({})
  f.voice(1, 'recording')
  f.doc.querySelector = () => null
  f.voice(1, 'partial', '临时')
  f.voice(1, 'final', '预览')
  f.advance(999)
  assert.equal(f.bridge.inputSnapshot.draft, '后台')
  assert.deepEqual(f.toasts, ['预览'])
  assert.deepEqual(f.sent, [])
})

test('back-to-back segments can arrive before useInput publishes, without flattening reference chips', () => {
  const f = fixture('mode1', '@文件')
  const { inputActions: actions, inputSnapshot: input } = f.bridge
  input.occurrences = [{ length: 3 }]
  let editor = '\ufffc'
  let rev = 0
  actions.captureInsertion = () => ({ draftRev: rev })
  actions.insertText = (text, span) => {
    assert.equal(span.draftRev, rev)
    assert.ok(span.start >= 1)
    assert.equal(span.end, editor.length)
    editor = editor.slice(0, span.start) + text
    rev++
    return true
  }
  f.release(1)
  f.voice(1, 'final', '前')
  f.voice(2, 'recording')
  f.voice(2, 'partial', '中')
  f.voice(2, 'final', '后')
  assert.equal(editor, '\ufffc 前 后')
  input.draftRev = rev
  input.draft = '@文件 前 后'
  f.tap(3)
  f.double(3)
  f.advance(0)
  assert.deepEqual(f.sent, [['a', '@文件 前 后']])
})

test('a failed guarded write never falls back to setDraft or sends the old draft', () => {
  const f = fixture('mode2', '保持不变')
  f.bridge.inputActions.insertText = () => false
  f.bridge.inputActions.setDraft = () => assert.fail('must not replace the document')
  f.release(1)
  f.voice(1, 'final', '识别结果')
  f.advance(999)
  assert.equal(f.bridge.inputSnapshot.draft, '保持不变')
  assert.deepEqual(f.sent, [])
})

test('legacy untagged send and rollback still work with a setDraft-only snapshot bridge', () => {
  const f = fixture()
  const writes = []
  f.bridge.inputSnapshot = { draft: '原文' }
  f.bridge.inputActions = { setDraft: text => writes.push(text), submit: () => f.sent.push('sent') }
  for (const text of ['定稿', '  ']) {
    f.ctrl.handle({ type: 'voice', state: 'recording' })
    f.ctrl.handle({ type: 'voice', state: 'partial', text: '临时' })
    f.ctrl.handle({ type: 'voice', state: 'final', text, releaseAction: 'send' })
    f.advance(0)
  }
  assert.deepEqual(writes, ['原文 临时', '原文 定稿', '原文 临时', '原文'])
  assert.deepEqual(f.sent, ['sent'])
})

test('legacy finalizing without mode measures from release but does not assume permission to send', () => {
  for (const mode of ['mode1', 'mode2']) {
    const f = fixture(mode)
    f.ctrl.handle({ type: 'voice', state: 'recording' })
    f.ctrl.handle({ type: 'voice', state: 'finalizing' })
    f.advance(500)
    f.voice(undefined, 'final', '结果')
    f.advance(0)
    assert.deepEqual(f.sent, mode === 'mode2' ? [['a', '结果']] : [])
    assert.equal(f.tasks.size, 0)
  }
})

test('recording HUD waits 180ms so quick taps never flash listening, while short-hold cancel rolls back draft', () => {
  const f = fixture('mode1', '原文')
  f.voice(1, 'recording')
  assert.equal(f.state.voice.state, 'idle')
  f.voice(1, 'level', '', { level: 0.9 })
  assert.equal(f.state.voice.state, 'idle')
  f.advance(179)
  assert.equal(f.state.voice.state, 'idle')
  f.advance(1)
  assert.equal(f.state.voice.state, 'recording')
  f.voice(1, 'partial', '噪音')
  assert.equal(f.bridge.inputSnapshot.draft, '原文 噪音')
  f.voice(1, 'finalizing')
  f.voice(1, 'cancelled', '', { doubleClickMs: 320 })
  assert.equal(f.bridge.inputSnapshot.draft, '原文')
  f.double(1)
  f.advance(0)
  assert.deepEqual(f.sent, [['a', '原文']])
  assert.equal(f.tasks.size, 0)
})
