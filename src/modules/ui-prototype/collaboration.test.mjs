import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { DRAFT_ROOT, operateOnDraft, publicDraftError } from './collaboration-store.js'
import { blankPrototype, formatDraftReference, makeContainer } from './model.js'
import { computeLayout } from './geometry.js'

// The installed Host supplies dsh-tools as an optional peer. Keep the module
// test isolated from any live profile and inspect the declared tool contract.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools' && context.parentURL?.endsWith('/collaboration-host.js')) {
      return { url: 'data:text/javascript,export const defineTool = definition => definition', shortCircuit: true }
    }
    return next(specifier, context)
  },
})
let host
try {
  host = await import('./collaboration-host.js')
} finally {
  hook.deregister()
}
const { DRAFT_TOOL, registerCollaboration } = host
const { DRAFT_ROUTE, draftRequest } = await import('./shared-client.js')

const pathFor = (workspace, id) => `${workspace}/${DRAFT_ROOT}/${id}.json`
const policy = { mode: 'workspace-write', workspaceRoot: '/projects/one' }
const otherPolicy = { ...policy, workspaceRoot: '/projects/two' }
const signal = new AbortController().signal
const fsError = code => Object.assign(new Error(`private-path-error: ${code}`), { code })

function memoryFs() {
  const files = new Map()
  const aliases = new Map()
  const directories = new Set([policy.workspaceRoot, otherPolicy.workspaceRoot])
  const writes = []
  const deletes = []
  let counter = 0
  return {
    files, aliases, directories, writes, deletes,
    async resolve(path, { cwd } = {}) {
      const target = cwd ? `${cwd}/${path}` : path
      return aliases.get(target) ?? target
    },
    processPath: target => target,
    contains: (root, target) => target.startsWith(`${root}/`),
    async lstat(relative, { cwd } = {}) {
      const path = `${cwd}/${relative}`
      if (aliases.has(path)) return { type: 'symlink', version: 'link' }
      if (directories.has(path)) return { type: 'directory', version: 'dir' }
      const file = files.get(path)
      if (file) return { type: 'file', size: Buffer.byteLength(file.content), version: file.version }
    },
    async listDir(target) {
      return [...files.keys()].filter(path => path.startsWith(`${target}/`)).map(path => ({ name: path.slice(target.length + 1), type: 'file' }))
    },
    async readBytes(target, signal, maxBytes) {
      signal.throwIfAborted()
      const entry = files.get(target)
      if (!entry) throw fsError('FS_NOT_FOUND')
      const bytes = Buffer.from(entry.content)
      if (bytes.byteLength > maxBytes) throw fsError('FS_TOO_LARGE')
      return bytes
    },
    async readByteRange(target, { offset, length }, signal) {
      signal.throwIfAborted()
      const entry = files.get(target)
      if (!entry) throw fsError('FS_NOT_FOUND')
      return Buffer.from(entry.content).subarray(offset, offset + length)
    },
    async writeText(target, content, expected, signal, suppliedPolicy) {
      signal.throwIfAborted()
      assert.equal(suppliedPolicy.workspaceRoot, target.split('/').slice(0, 3).join('/'))
      writes.push({ target, expected })
      const before = files.get(target)
      if (expected.kind === 'createIfAbsent' && before) throw fsError('FS_NOT_OBSERVED')
      if (expected.kind === 'replaceIfVersion' && expected.version !== before?.version) throw fsError('FS_STALE_VERSION')
      const version = `fs-version-${++counter}`
      files.set(target, { content, version })
      directories.add(target.slice(0, target.lastIndexOf('/')))
      return { version }
    },
    async moveFile(source, destination, { expectedSource, expectedDestination }, signal, suppliedPolicy) {
      signal.throwIfAborted()
      const original = files.get(source)
      if (original?.version !== expectedSource?.version) throw fsError('FS_STALE_VERSION')
      const result = await this.writeText(destination, original.content, expectedDestination, signal, suppliedPolicy)
      await this.deleteFile(source, expectedSource, signal, suppliedPolicy)
      return { destination: result, sourceDeleted: true }
    },
    async deleteFile(target, expected, signal, suppliedPolicy) {
      signal.throwIfAborted()
      assert.equal(suppliedPolicy.workspaceRoot, target.split('/').slice(0, 3).join('/'))
      deletes.push({ target, expected })
      const before = files.get(target)
      if (!before || expected.version !== before.version) throw fsError('FS_STALE_VERSION')
      files.delete(target)
      return { before: before.content }
    },
  }
}

function putInLegacyDirectory(fs, id) {
  const primary = pathFor(policy.workspaceRoot, id)
  const legacy = `${policy.workspaceRoot}/.alps-ui-prototypes`
  const source = `${legacy}/${id}.json`
  fs.directories.add(legacy)
  fs.files.set(source, fs.files.get(primary))
  fs.files.delete(primary)
  return { source, primary }
}

test('legacy prototypes remain readable without writes and migrate their full record on update', async () => {
  const fs = memoryFs()
  const draft = await operateOnDraft(fs, policy, { action: 'create', document: documentFor('Original') }, signal)
  const { id } = draft
  await operateOnDraft(fs, policy, { action: 'save', id, revision: 1, document: documentFor('Official') }, signal)
  const begin = { action: 'begin', id, pageId: 'page-1', revision: 2 }
  const edit = await operateOnDraft(fs, policy, begin, signal)
  const patch = { action: 'patch', id, pageId: 'page-1', roundId: edit.round.id, revision: edit.revision, nodeId: 'orders', patch: { note: 'Pending' } }
  const updated = await operateOnDraft(fs, policy, patch, signal)
  const { source, primary } = putInLegacyDirectory(fs, id)
  const readOnly = { ...policy, mode: 'read-only' }
  assert.equal((await operateOnDraft(fs, readOnly, { action: 'list' }, signal)).drafts[0].id, id)
  assert.deepEqual(await operateOnDraft(fs, readOnly, { action: 'read', id, pageId: 'page-1' }, signal),
    Object.fromEntries(Object.entries(updated).filter(([key]) => key !== 'changed')))
  assert.equal(fs.files.has(primary), false)
  assert.deepEqual(await operateOnDraft(fs, policy, patch, signal), { code: 'conflict', id, revision: updated.revision })
  assert.equal(fs.files.has(primary), false)
  const pending = await operateOnDraft(fs, policy, { action: 'finish', id, roundId: edit.round.id, revision: updated.revision }, signal)
  assert.equal(fs.files.has(source), false)
  assert.equal(pending.page.nodes[0].note, 'Pending')
  assert.equal(pending.appliedRevision, 2)
  const saved = JSON.parse(fs.files.get(primary).content)
  assert.deepEqual(saved.history, [draft.document])
  assert.equal(saved.round.status, 'pending')
})

test('migration protects a different destination and removes an identical retained source on delete', async () => {
  const fs = memoryFs()
  const { id } = await operateOnDraft(fs, policy, { action: 'create', document: documentFor('Original') }, signal)
  const { source, primary } = putInLegacyDirectory(fs, id)
  const original = fs.files.get(source)
  fs.files.set(primary, { content: original.content.replaceAll('Original', 'Different'), version: 'different' })
  const remove = { action: 'delete', id, revision: 1 }
  assert.equal((await operateOnDraft(fs, policy, { action: 'list' }, signal)).drafts.length, 1)
  await assert.rejects(operateOnDraft(fs, policy, remove, signal), /Resolve the duplicate/)
  assert.equal(fs.files.get(source), original)
  assert.equal(fs.files.get(primary).version, 'different')
  fs.files.set(primary, { ...original, version: 'identical-copy' })
  assert.deepEqual(await operateOnDraft(fs, policy, remove, signal), { id, deleted: true })
  assert.equal(fs.files.size, 0)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list' }, signal), { drafts: [] })
})

test('prototype storage rejects a link in the new parent directory', async () => {
  const fs = memoryFs()
  fs.aliases.set(`${policy.workspaceRoot}/.alps-dsh`, '/other-project')
  await assert.rejects(operateOnDraft(fs, policy, { action: 'create' }, signal), /real directory/)
  assert.deepEqual(fs.writes, [])
})

function documentFor(title) {
  const document = blankPrototype(title, '订单')
  document.pages[0].layout = { mode: 'horizontal', gap: 8, padding: 0 }
  document.pages[0].nodes.push({ ...makeContainer('orders'), sizing: 'fill', weight: 3, scroll: true, note: '订单列表，触底加载' })
  return document
}

test('workspaces share durable prototypes and list only compact draft metadata', async () => {
  const fs = memoryFs()
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list' }, signal), { drafts: [] })
  const document = documentFor('订单草稿')
  const draft = await operateOnDraft(fs, policy, { action: 'create', document }, signal)
  assert.deepEqual(draft.document, document)
  assert.equal(draft.revision, 1)
  assert.equal(draft.canUndo, false)
  assert.deepEqual(fs.writes[0], { target: pathFor(policy.workspaceRoot, draft.id), expected: { kind: 'createIfAbsent' } })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list' }, signal), {
    drafts: [{ id: draft.id, title: document.title, revision: 1 }],
  })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id: draft.id }, signal), draft)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id: draft.id, revision: 1 }, signal), { id: draft.id, revision: 1, unchanged: true })
  assert.deepEqual(await operateOnDraft(fs, otherPolicy, { action: 'list' }, signal), { drafts: [] })
  await assert.rejects(operateOnDraft(fs, otherPolicy, { action: 'read', id: draft.id }, signal), /not found in this workspace/)
})

test('simultaneous UI and AI saves compare filesystem versions and accept only one edit', async () => {
  const fs = memoryFs()
  const draft = await operateOnDraft(fs, policy, { action: 'create', title: '原始' }, signal)
  const { id, revision } = draft
  const results = await Promise.all(['画布编辑', 'AI 编辑'].map(title => operateOnDraft(fs, policy, {
    action: 'save', id, revision, document: documentFor(title),
  }, signal)))
  const winner = results.find(result => result.document)
  const loser = results.find(result => result.code === 'conflict')
  assert.equal(winner.revision, 2)
  assert.deepEqual(loser, { code: 'conflict', id, revision: 2 })
  assert.equal(winner.canUndo, true)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id }, signal), winner)
  const saveWrites = fs.writes.filter(write => write.expected.kind === 'replaceIfVersion')
  assert.equal(saveWrites.length, 2)
  assert.equal(saveWrites[0].expected.version, saveWrites[1].expected.version)
})

test('shared undo moves history and document atomically using the expected workspace revision', async () => {
  const fs = memoryFs()
  const original = await operateOnDraft(fs, policy, { action: 'create', document: documentFor('第一版') }, signal)
  const { id } = original
  const second = await operateOnDraft(fs, policy, { action: 'save', id, revision: 1, document: documentFor('第二版') }, signal)
  const third = await operateOnDraft(fs, policy, { action: 'save', id, revision: 2, document: documentFor('第三版') }, signal)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'undo', id, revision: 1 }, signal), { code: 'conflict', id, revision: 3 })
  const undo = await operateOnDraft(fs, policy, { action: 'undo', id, revision: third.revision }, signal)
  assert.deepEqual(undo, { ...second, revision: 4 })
  const repeated = await operateOnDraft(fs, policy, { action: 'undo', id, revision: 4 }, signal)
  assert.deepEqual(repeated, { ...original, revision: 5 })
  await assert.rejects(operateOnDraft(fs, policy, { action: 'undo', id, revision: 5 }, signal), /no retained revision/)
  const noOp = await operateOnDraft(fs, policy, { action: 'save', id, revision: 5, document: original.document }, signal)
  assert.deepEqual(noOp, repeated)
})

test('guarded deletion removes the draft and history and signals an absent known revision', async () => {
  const fs = memoryFs()
  const original = await operateOnDraft(fs, policy, { action: 'create', document: documentFor('Original') }, signal)
  const { id } = original
  const edited = await operateOnDraft(fs, policy, { action: 'save', id, revision: 1, document: documentFor('Edited') }, signal)
  const path = pathFor(policy.workspaceRoot, id)
  const { version } = fs.files.get(path)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'delete', id, revision: 1 }, signal), {
    code: 'conflict', id, revision: 2,
  })
  assert.deepEqual(fs.deletes, [])
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'delete', id, revision: edited.revision }, signal), { id, deleted: true })
  assert.deepEqual(fs.deletes, [{ target: path, expected: { version } }])
  assert.equal(fs.files.has(path), false)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list', includeArchived: true }, signal), { drafts: [] })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id, revision: 2 }, signal), { id, deleted: true })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'delete', id, revision: 2 }, signal), { code: 'conflict', id, revision: null })
  await assert.rejects(operateOnDraft(fs, policy, { action: 'read', id }, signal), /not found in this workspace/)
  await assert.rejects(operateOnDraft(fs, policy, { action: 'save', id, revision: 2, document: edited.document }, signal), /not found in this workspace/)
  assert.equal(fs.files.has(path), false)
})

test('legacy archives can be listed with active drafts, read and permanently deleted', async () => {
  const fs = memoryFs()
  const legacy = await operateOnDraft(fs, policy, { action: 'create', title: 'Legacy' }, signal)
  const active = await operateOnDraft(fs, policy, { action: 'create', title: 'Active' }, signal)
  const path = pathFor(policy.workspaceRoot, legacy.id)
  const entry = fs.files.get(path)
  entry.content = entry.content.replace(',\n', ',"archived":true,\n')
  const activeRow = { id: active.id, title: 'Active', revision: 1 }
  const legacyRow = { id: legacy.id, title: 'Legacy', revision: 1, archived: true }
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list' }, signal), { drafts: [activeRow] })
  const combined = await operateOnDraft(fs, policy, { action: 'list', includeArchived: true }, signal)
  assert.deepEqual(new Map(combined.drafts.map(draft => [draft.id, draft])), new Map([[active.id, activeRow], [legacy.id, legacyRow]]))
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id: legacy.id }, signal), { ...legacy, archived: true })
  for (const action of ['save', 'undo']) {
    await assert.rejects(operateOnDraft(fs, policy, { action, id: legacy.id, revision: 1 }, signal), /archived.*read-only/)
  }
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'delete', id: legacy.id, revision: 1 }, signal), { id: legacy.id, deleted: true })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'list', includeArchived: true }, signal), { drafts: [activeRow] })
})

test('a newer save between the revision check and delete survives the filesystem guard', async () => {
  const fs = memoryFs()
  const { id, revision } = await operateOnDraft(fs, policy, { action: 'create', title: 'Original' }, signal)
  const deleteFile = fs.deleteFile
  let updated
  fs.deleteFile = async (...args) => {
    updated = await operateOnDraft(fs, policy, { action: 'save', id, revision, document: documentFor('Edited') }, signal)
    return deleteFile(...args)
  }
  const result = await operateOnDraft(fs, policy, { action: 'delete', id, revision }, signal)
  assert.deepEqual(result, { code: 'conflict', id, revision: 2 })
  assert.equal(fs.deletes[0].expected.version, fs.writes[1].expected.version)
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id }, signal), updated)
})

test('prototype drafts reject traversal, symlinks, invalid documents, read-only writes and cancellation', async () => {
  const fs = memoryFs()
  await assert.rejects(operateOnDraft(fs, policy, { action: 'read', id: '../escape' }, signal), /valid prototype draft ID/)
  await assert.rejects(operateOnDraft(fs, { ...policy, mode: 'read-only' }, { action: 'create' }, signal), /read-only/)
  await assert.rejects(operateOnDraft(fs, policy, { action: 'create', document: { title: 'invalid' } }, signal), /Invalid UI prototype/)
  await assert.rejects(operateOnDraft(fs, policy, { action: 'create' }, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(fs.writes.length, 0)
  const draft = await operateOnDraft(fs, policy, { action: 'create' }, signal)
  assert.deepEqual(await operateOnDraft(fs, { ...policy, mode: 'read-only' }, { action: 'read', id: draft.id }, signal), draft)
  const deletion = { action: 'delete', id: draft.id, revision: draft.revision }
  const path = pathFor(policy.workspaceRoot, draft.id)
  await assert.rejects(operateOnDraft(fs, { ...policy, mode: 'read-only' }, deletion, signal), /read-only/)
  await assert.rejects(operateOnDraft(fs, policy, deletion, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(operateOnDraft(fs, policy, { ...deletion, id: '../escape' }, signal), /valid prototype draft ID/)
  assert.deepEqual(await operateOnDraft(fs, otherPolicy, deletion, signal), { code: 'conflict', id: draft.id, revision: null })
  fs.aliases.set(path, '/hidden/other.json')
  await assert.rejects(operateOnDraft(fs, policy, { action: 'read', id: draft.id }, signal), /regular file/)
  await assert.rejects(operateOnDraft(fs, policy, deletion, signal), /regular file/)
  fs.aliases.set(`${policy.workspaceRoot}/${DRAFT_ROOT}`, '/hidden')
  await assert.rejects(operateOnDraft(fs, policy, { action: 'list' }, signal), /real directory/)
  await assert.rejects(operateOnDraft(fs, policy, deletion, signal), /real directory/)
  assert.deepEqual(fs.deletes, [])
  assert.equal(fs.files.has(path), true)
  assert.equal(publicDraftError(fsError('FS_PERMISSION_DENIED')), 'The workspace denied access to the prototype draft.')
})

function collaborationFixture(fs = memoryFs()) {
  const disposers = []
  let route
  let tool
  const workspace = cwd => ({ session: { header: { cwd } } })
  const agent = workspace(policy.workspaceRoot)
  const ctx = {
    fs,
    sandboxPolicy: { resolve: ({ session }) => ({ ...policy, workspaceRoot: session.header.cwd }) },
    connection: { fetch: { register(value) { route = value; return () => { route = undefined } } } },
    sessionController: { async resolveAgent(id) { return id === 'session-a' ? { agent } : { error: {} } } },
    tools: { register(value) { tool = value; return () => { tool = undefined } } },
    effect(callback) { disposers.push(callback()) },
    inject(keys, callback) { assert.deepEqual(keys, ['tools']); callback(ctx) },
  }
  registerCollaboration(ctx)
  const execute = async (request, caller = agent) => JSON.parse(await tool.execute(request, { agent: caller, signal }))
  return { fs, execute, workspace, agent, get route() { return route }, get tool() { return tool }, disposers }
}

test('the background draft route and model tool share workspace, data and disposal', async () => {
  const fixture = collaborationFixture()
  const { agent, disposers, execute: design, fs, route, tool } = fixture
  assert.equal(route.path, DRAFT_ROUTE)
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'streaming')
  assert.equal(tool.name, DRAFT_TOOL)
  const fetcher = (path, init) => {
    assert.equal(path, DRAFT_ROUTE.slice(1))
    return route.fetch(new Request(`http://localhost/${path}`, init))
  }
  const ui = request => draftRequest(fetcher, 'session-a', request, signal)
  const initial = await design({ action: 'create', document_json: JSON.stringify(documentFor('AI 起稿')) })
  assert.deepEqual(await ui({ action: 'read', id: initial.id }), initial)
  const edited = await ui({ action: 'save', id: initial.id, revision: initial.revision, document: documentFor('手动调整') })
  assert.deepEqual(await design({ action: 'read', id: initial.id }), edited)
  assert.deepEqual(tool.parameters.action.enum, ['list', 'read', 'begin', 'patch', 'replace_page', 'finish', 'create', 'save', 'undo'])
  const unopened = await design({ action: 'create', document_json: JSON.stringify(documentFor('未打开的草稿')) })
  const listed = await ui({ action: 'list', includeArchived: true })
  const row = listed.drafts.find(item => item.id === unopened.id)
  assert.deepEqual(await ui({ action: 'delete', id: row.id, revision: row.revision }), { id: unopened.id, deleted: true })
  assert.deepEqual(await ui({ action: 'read', id: edited.id }), edited)
  assert.deepEqual((await ui({ action: 'list', includeArchived: true })).drafts.map(item => item.id), [edited.id])
  const deletion = { action: 'delete', id: edited.id, revision: edited.revision }
  const deletesBeforeToolCall = fs.deletes.length
  await assert.rejects(design(deletion), /Choose one of/)
  for (const action of ['apply', 'withdraw', 'import']) await assert.rejects(design({ action }), /Choose one of/)
  assert.equal(fs.deletes.length, deletesBeforeToolCall)
  for (const action of ['archive', 'restore']) {
    await assert.rejects(ui({ ...deletion, action }), /Choose one of/)
  }
  assert.deepEqual(await ui({ ...deletion, revision: initial.revision }), { code: 'conflict', id: edited.id, revision: edited.revision })
  assert.deepEqual(await ui(deletion), { id: edited.id, deleted: true })
  assert.deepEqual(await ui({ action: 'read', id: edited.id, revision: edited.revision }), { id: edited.id, deleted: true })
  assert.deepEqual(await design({ action: 'list' }), { drafts: [] })
  await assert.rejects(draftRequest(fetcher, 'missing', { action: 'list' }, signal), /session is unavailable/)
  const excess = await fetcher(DRAFT_ROUTE.slice(1), { method: 'POST', headers: { 'content-type': 'application/json' }, body: ' '.repeat(400 * 1024) })
  assert.equal(excess.status, 400)
  const oldTool = tool
  const oldRoute = route
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(fixture.route, undefined)
  assert.equal(fixture.tool, undefined)
  await assert.rejects(oldTool.execute({ action: 'list' }, { agent, signal }), /cancelled/)
  assert.equal((await oldRoute.fetch(new Request(`http://localhost${DRAFT_ROUTE}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sessionId":"session-a","request":{"action":"list"}}',
  }))).status, 400)
})

test('a page reference guides a new caller to a scoped, guarded container edit', async t => {
  const collaboration = collaborationFixture()
  const { agent, disposers, execute, fs, tool, workspace } = collaboration
  t.after(() => disposers.reverse().forEach(dispose => dispose()))
  const document = blankPrototype('运营台', '统计')
  const [page] = document.pages
  page.id = 'overview'
  page.layout = { mode: 'free', gap: 12, padding: 16 }
  page.nodes.push(
    { ...makeContainer('summary', '', { x: 8, y: 20, w: 320 }), note: '左侧概览' },
    { ...makeContainer('activity-rail', '', { x: 460, y: 80, w: 280 }), note: '右侧面板，最近活动', dockX: 'end' },
    { ...makeContainer('activity-list', 'activity-rail'), note: '活动列表', scroll: true },
  )
  document.pages.push({ ...blankPrototype('', '设置').pages[0], id: 'settings', nodes: [{ ...makeContainer('activity-rail'), note: '设置面板' }] })
  const initial = await execute({ action: 'create', document_json: JSON.stringify(document) })
  const id = initial.id
  const reference = formatDraftReference({ id, title: document.title, page })
  const whole = formatDraftReference({ id, title: document.title })
  const target = Object.fromEntries([...reference.matchAll(/\b(draftId|pageId)=([a-z0-9-]+)/gu)].map(match => [match[1], match[2]]))
  const read = { action: 'read', id: target.draftId, pageId: target.pageId }
  // The editing session is new and only resolved to the current workspace.
  const freshAgent = workspace(agent.session.header.cwd)
  const call = request => execute(request, freshAgent)
  assert.deepEqual(await call({ action: 'list' }), { drafts: [{ id, revision: 1, title: document.title }] })
  const scoped = await call(read)
  assert.deepEqual(scoped, { id, revision: 1, title: document.title, page, canUndo: false })
  assert.equal(whole, `@ [ui-prototype-draft scope=draft draftId=${id}] title="运营台"`)
  assert.deepEqual(await call({ action: 'read', id }), initial)
  assert.match(tool.description, /UUID.*whole-draft reference/)
  assert.match(tool.description, /HTML code block.*legacy HTML @file reference/)
  const begin = { ...read, action: 'begin', revision: scoped.revision }
  await assert.rejects(execute(begin, workspace(otherPolicy.workspaceRoot)), /not found in this workspace/)
  await assert.rejects(operateOnDraft(fs, { ...policy, mode: 'read-only' }, begin, signal), /read-only/)
  await assert.rejects(call({ ...read, pageId: 'wrong' }), /Page ID not found/)
  const opened = await call(begin)
  assert.equal(opened.round.status, 'editing')
  assert.equal(opened.appliedRevision, 1)
  assert.equal(opened.revision, 2)
  assert.deepEqual((await call({ action: 'list' })).drafts[0].round, opened.round)
  const roundId = opened.round.id
  const nodeId = opened.page.nodes.find(node => node.note.includes('右侧面板')).id
  const patch = { ...read, action: 'patch', roundId, nodeId, revision: opened.revision, patch_json: '{"dockY":"stretch"}' }
  assert.match(tool.parameters.patch_json.description, /vertical stretch only.*"dockY":"stretch"/)
  await assert.rejects(call({ ...begin, revision: 2, pageId: 'settings' }), /already active/)
  await assert.rejects(call({ action: 'save', id, revision: 2, document_json: JSON.stringify(document) }), /already active/)
  await assert.rejects(call({ ...patch, pageId: 'settings' }), /does not match/)
  await assert.rejects(call({ ...patch, nodeId: 'wrong' }), /Container ID not found/)
  await assert.rejects(call({ ...patch, revision: undefined }), /latest draft read/)
  await assert.rejects(call({ ...patch, patch_json: '{"parentId":"summary"}' }), /Invalid patch/)
  const ui = request => draftRequest((path, init) => collaboration.route.fetch(new Request(`http://localhost/${path}`, init)), 'session-a', request, signal)
  await assert.rejects(ui({ action: 'apply', id, roundId, revision: 2 }), /before applying/)
  await assert.rejects(ui({ action: 'delete', id, revision: 2 }), /already active/)
  assert.equal(fs.writes.length, 2)
  const result = await call(patch)
  const expected = structuredClone(initial.document)
  expected.pages[0].nodes[1].dockY = 'stretch'
  assert.deepEqual(result.page, expected.pages[0])
  assert.equal(result.revision, 3)
  assert.equal(result.appliedRevision, 1)
  assert.equal(result.canUndo, false)
  assert.equal(result.changed, true)
  assert.deepEqual((await ui({ action: 'read', id })).document, expected)
  const { containers, height } = computeLayout(result.page)
  assert.equal(containers.get(nodeId).y, page.layout.padding)
  assert.equal(containers.get(nodeId).height, height - 2 * page.layout.padding)
  const conflict = await call(patch)
  assert.deepEqual(conflict, {
    code: 'conflict', id, revision: 3, retryRead: read,
    message: 'Requested revision 2. Current revision 3. No change was saved. Read again, verify the target and reapply the intended edit using the returned revision.',
  })
  assert.deepEqual(await call({ ...patch, revision: 3 }), { ...result, changed: false })
  const reopened = collaborationFixture(fs)
  t.after(() => reopened.disposers.reverse().forEach(dispose => dispose()))
  const resumed = await reopened.execute(conflict.retryRead)
  assert.deepEqual(resumed, Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'changed')))
  const batch = { ...read, action: 'patch', roundId, revision: resumed.revision }
  const changes = [{ nodeId, patch: { layout: { padding: 5 } } }, { nodeId: 'activity-list', patch: { scroll: false } }]
  await assert.rejects(call({ ...batch, changes_json: JSON.stringify([...changes, { nodeId: 'missing', patch: { scroll: true } }]) }), /Container ID not found/)
  assert.equal((await ui({ action: 'read', id })).revision, 3)
  const second = await call({ ...batch, changes_json: JSON.stringify(changes) })
  assert.equal(second.revision, 4)
  expected.pages[0].nodes[1].layout.padding = 5
  expected.pages[0].nodes[2].scroll = false
  assert.deepEqual((await ui({ action: 'read', id })).document, expected)
  const pending = await call({ ...read, action: 'finish', roundId, revision: second.revision })
  assert.equal(pending.round.status, 'pending')
  assert.equal((await ui({ action: 'read', id })).appliedRevision, 1)
  await assert.rejects(call({ ...patch, revision: pending.revision }), /pending user review/)
  const applied = await ui({ action: 'apply', id, roundId, revision: pending.revision })
  assert.equal(applied.revision, applied.appliedRevision)
  assert.equal(applied.round, undefined)
  assert.deepEqual(applied.document, expected)
  assert.deepEqual((await ui({ action: 'undo', id, revision: applied.revision })).document, initial.document)

  const current = await call(read)
  const redesign = await call({ ...begin, revision: current.revision })
  const pageReplacement = { id: page.id, name: '三栏', layout: { mode: 'horizontal', gap: 12, padding: 16 },
    nodes: ['left', 'middle', 'right'].map(id => ({ ...makeContainer(id), sizing: 'fill' })) }
  const replace = { ...read, action: 'replace_page', roundId: redesign.round.id, revision: redesign.revision, page_json: JSON.stringify(pageReplacement) }
  await assert.rejects(call({ ...replace, page_json: JSON.stringify({ ...pageReplacement, id: 'settings' }) }), /retain/)
  const replaced = await call(replace)
  assert.deepEqual(replaced.page, pageReplacement)
  assert.deepEqual((await ui({ action: 'read', id })).document.pages[1], initial.document.pages[1])
  const withdrawn = await ui({ action: 'withdraw', id, roundId: redesign.round.id, revision: replaced.revision })
  assert.equal(withdrawn.appliedRevision, current.appliedRevision)
  assert.deepEqual(withdrawn.document, initial.document)
  assert.equal(withdrawn.round, undefined)
  assert.equal((await call(replace)).code, 'conflict')
  await assert.rejects(call({ ...replace, revision: withdrawn.revision }), /no longer active/)
  assert.deepEqual((await ui({ action: 'read', id })).document, initial.document)
  if (process.env.ALPS_UI_PROTOTYPE_TRACE === '1') {
    const { name, description, parameters } = tool
    t.diagnostic(JSON.stringify({ tool: { name, description, parameters }, reference, readOutput: scoped, beginOutput: opened, patchOutput: result }))
  }
})

test('begin and patch use filesystem CAS against simultaneous manual save or withdrawal', async () => {
  const fs = memoryFs()
  const document = documentFor('订单草稿')
  const { id, revision } = await operateOnDraft(fs, policy, { action: 'create', document }, signal)
  const begin = { action: 'begin', id, revision, pageId: 'page-1' }
  const writeText = fs.writeText
  function raceWith(operation) {
    fs.writeText = async (...args) => {
      fs.writeText = writeText
      await operateOnDraft(fs, policy, operation, signal)
      return writeText(...args)
    }
  }
  const latestDocument = { ...document, title: '先保存' }
  raceWith({ action: 'save', id, revision, document: latestDocument })
  assert.deepEqual(await operateOnDraft(fs, policy, begin, signal), { code: 'conflict', id, revision: 2 })
  const active = await operateOnDraft(fs, policy, { ...begin, revision: 2 }, signal)
  const patch = { ...begin, action: 'patch', revision: active.revision, nodeId: 'orders', roundId: active.round.id }
  await assert.rejects(operateOnDraft(fs, policy, { ...patch, patch: { dockY: 'stretch' } }, signal), /Docking requires a free-layout parent/)
  raceWith({ action: 'withdraw', id, roundId: active.round.id, revision: active.revision })
  assert.deepEqual(await operateOnDraft(fs, policy, { ...patch, patch: { note: '本次不应写入' } }, signal), { code: 'conflict', id, revision: 4 })
  assert.deepEqual(await operateOnDraft(fs, policy, { action: 'read', id }, signal), {
    id, revision: 4, appliedRevision: 2, document: latestDocument, canUndo: true,
  })
})

test('legacy imports are idempotent and cannot resurrect a stale template over edits', async () => {
  const fs = memoryFs()
  const importRequest = { action: 'import', importKey: 'session-a', document: documentFor('旧画布') }
  const [one, two] = await Promise.all([importRequest, importRequest].map(request => operateOnDraft(fs, policy, request, signal)))
  assert.deepEqual(one, two)
  const renamed = await operateOnDraft(fs, policy, { action: 'save', id: one.id, revision: 1, document: documentFor('已改名') }, signal)
  assert.deepEqual(await operateOnDraft(fs, policy, importRequest, signal), renamed)
  const separate = await operateOnDraft(fs, otherPolicy, importRequest, signal)
  assert.notEqual(separate.id, one.id)
  assert.deepEqual(separate.document, one.document)
  await assert.rejects(operateOnDraft(fs, otherPolicy, { action: 'read', id: one.id }, signal), /not found in this workspace/)
  assert.equal(fs.files.size, 2)
})
