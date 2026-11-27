import test from 'node:test'
import assert from 'node:assert/strict'
import { blankPrototype } from './model.js'
import { createSharedDraft, draftOptionLabels, nextDraftTitle, watchWorkspacePath } from './shared-client.js'

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const draft = (revision, title) => ({ id, revision, document: blankPrototype(title, 'Page 1') })

function waitUntil(store, check) {
  if (check(store.getSnapshot())) return Promise.resolve()
  return new Promise(resolve => {
    const stop = store.subscribe(() => {
      if (!check(store.getSnapshot())) return
      stop()
      resolve()
    })
  })
}

test('shared canvas serializes local gestures and consumes an external revision', async () => {
  let release
  const first = new Promise(resolve => { release = resolve })
  const requests = []
  const store = createSharedDraft(draft(1, 'Start'), request => {
    requests.push(request)
    if (request.action === 'read') return draft(4, 'AI changed')
    if (request.revision === 1) return first
    return draft(3, request.document.title)
  })
  store.commit(draft(0, 'First edit').document)
  store.commit(draft(0, 'Latest edit').document)
  assert.equal(store.getSnapshot().document.title, 'Latest edit')
  assert.equal(requests.length, 1)
  release(draft(2, 'First edit'))
  await waitUntil(store, state => state.revision === 3 && !state.dirty)
  assert.deepEqual(requests.map(request => request.revision), [1, 2])
  await waitUntil(store, state => !state.dirty)
  void store.refresh()
  await waitUntil(store, state => state.revision === 4)
  assert.equal(store.getSnapshot().document.title, 'AI changed')
  assert.equal(store.getSnapshot().remoteEdit, 1)
  store.dispose()
})

test('a conflicting save preserves the canvas changes and refuses to retry blindly', async () => {
  const operations = []
  const store = createSharedDraft(draft(1, 'Start'), request => {
    operations.push(request)
    return { code: 'conflict', id, revision: 2 }
  })
  store.commit(draft(0, 'My changes').document)
  await waitUntil(store, state => state.failure?.kind === 'conflict')
  await store.refresh()
  await store.retry()
  assert.equal(store.getSnapshot().document.title, 'My changes')
  assert.equal(store.getSnapshot().dirty, true)
  assert.equal(operations.filter(item => item.action === 'save').length, 1)
  assert.ok(operations.some(item => item.action === 'read'))
  store.dispose()
})

test('a round locks hand edits, shows successive commits and retains a racing manual copy', async () => {
  const round = { id: '12345678-bbbb-cccc-dddd-eeeeeeeeeeee', pageId: 'page-1', status: 'editing' }
  let server = { ...draft(2, 'Editing'), round, appliedRevision: 1 }
  const store = createSharedDraft(draft(1, 'Base'), request => request.action === 'save'
    ? { code: 'conflict', id, revision: server.revision } : server)
  assert.equal(store.commit(draft(0, 'Unsent manual edit').document), true)
  await waitUntil(store, state => state.round?.status === 'editing')
  assert.equal(store.getSnapshot().document.title, 'Editing')
  assert.equal(store.getSnapshot().pendingDocument.title, 'Unsent manual edit')
  assert.equal(store.commit(draft(0, 'Another edit').document), false)
  for (const [revision, title, status] of [[3, 'First commit', 'editing'], [4, 'Second commit', 'editing'], [5, 'Second commit', 'pending']]) {
    server = { ...draft(revision, title), round: { ...round, status }, appliedRevision: 1 }
    await store.refresh()
    assert.equal(store.getSnapshot().document.title, title)
    assert.equal(store.getSnapshot().round.status, status)
    assert.equal(store.getSnapshot().pendingDocument.title, 'Unsent manual edit')
  }
  server = { ...draft(6, 'Base'), appliedRevision: 1 }
  await store.refresh()
  assert.equal(store.getSnapshot().round, undefined)
  assert.equal(store.getSnapshot().document.title, 'Unsent manual edit')
  assert.equal(store.getSnapshot().failure.kind, 'conflict')
  store.dispose()
})

test('an external archive preserves a racing edit and blocks later saves', async () => {
  const archived = { ...draft(2, 'Original'), archived: true }
  const requests = []
  const store = createSharedDraft(draft(1, 'Original'), request => {
    requests.push(request)
    if (request.action === 'save') return { code: 'conflict', id, revision: 2 }
    return archived
  })
  store.commit(draft(0, 'Unsent edit').document)
  await waitUntil(store, state => state.archived === true)
  assert.equal(store.getSnapshot().revision, 2)
  assert.equal(store.getSnapshot().document.title, 'Unsent edit')
  assert.equal(store.getSnapshot().dirty, true)
  assert.equal(store.commit(draft(0, 'New edit').document), false)
  await store.retry()
  assert.deepEqual(requests.map(item => item.action), ['save', 'read'])
  store.dispose()
})

test('a clean draft tracks another tab archiving and restoring it', async () => {
  let server = { ...draft(2, 'Original'), archived: true }
  const store = createSharedDraft(draft(1, 'Original'), () => server)
  await store.refresh()
  assert.equal(store.getSnapshot().archived, true)
  assert.equal(store.getSnapshot().dirty, false)
  server = draft(3, 'Original')
  await store.refresh()
  assert.equal(store.getSnapshot().archived, undefined)
  assert.equal(store.getSnapshot().revision, 3)
  store.dispose()
})

test('an external deletion preserves a racing edit and blocks further saves', async () => {
  const requests = []
  const store = createSharedDraft(draft(1, 'Original'), request => {
    requests.push(request)
    if (request.action === 'save') throw new Error('Draft was not found')
    return { id, deleted: true }
  })
  store.commit(draft(0, 'Unsent edit').document)
  await waitUntil(store, state => state.deleted === true)
  assert.equal(store.getSnapshot().failure.kind, 'deleted')
  assert.equal(store.getSnapshot().document.title, 'Unsent edit')
  assert.equal(store.getSnapshot().dirty, true)
  assert.equal(store.commit(draft(0, 'Next edit').document), false)
  await store.retry()
  assert.deepEqual(requests.map(item => item.action), ['save', 'read'])
  store.dispose()
})

test('draft titles disambiguate repeated titles and increment default names', () => {
  const drafts = [
    { id, title: '原型' },
    { id: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', title: '原型' },
    { id: 'dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee', title: '原型 2' },
  ]
  assert.deepEqual(draftOptionLabels(drafts, '原型'), ['原型 · aaaaaaaa', '原型 · cccccccc', '原型 2'])
  assert.equal(nextDraftTitle('原型', drafts), '原型 3')
  assert.equal(nextDraftTitle('新草稿', drafts), '新草稿')
})

test('remote refresh waits for an active canvas edit to finish', async () => {
  let reads = 0
  const store = createSharedDraft(draft(1, 'Start'), () => {
    reads++
    return draft(2, 'Updated by AI')
  })
  store.setInteracting(true)
  await store.refresh()
  assert.equal(reads, 0)
  assert.equal(store.getSnapshot().revision, 1)
  store.setInteracting(false)
  await waitUntil(store, state => state.revision === 2)
  assert.equal(reads, 1)
  store.dispose()
})

test('workspace watch forwards readiness and updates, and honors cancellation', async () => {
  const abort = new AbortController()
  const received = []
  const remote = { workspaceFiles: { async *changes(sessionId, path, signal) {
    assert.equal(sessionId, 'session-a')
    assert.equal(path, 'draft.json')
    assert.equal(signal, abort.signal)
    yield { ok: true, value: { kind: 'ready' } }
    yield { ok: true, value: { kind: 'change' } }
    abort.abort()
    yield { ok: true, value: { kind: 'change' } }
  } } }
  await watchWorkspacePath(remote, 'session-a', 'draft.json', abort.signal, frame => received.push(frame.kind))
  assert.deepEqual(received, ['ready', 'change'])
})
