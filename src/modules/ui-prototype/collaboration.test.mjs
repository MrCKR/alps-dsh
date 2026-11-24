import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { DRAFT_ROOT, operateOnDraft, publicDraftError } from './collaboration-store.js'
import { blankPrototype, makeContainer } from './model.js'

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

test('the background draft route and model tool share workspace, data and disposal', async () => {
  const fs = memoryFs()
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
  assert.equal(route.path, DRAFT_ROUTE)
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'streaming')
  assert.equal(tool.name, DRAFT_TOOL)
  const fetcher = (path, init) => {
    assert.equal(path, DRAFT_ROUTE.slice(1))
    return route.fetch(new Request(`http://localhost/${path}`, init))
  }
  const ui = request => draftRequest(fetcher, 'session-a', request, signal)
  const design = async request => JSON.parse(await tool.execute(request, { agent, signal }))
  const initial = await design({ action: 'create', document_json: JSON.stringify(documentFor('AI 起稿')) })
  assert.deepEqual(await ui({ action: 'read', id: initial.id }), initial)
  const edited = await ui({ action: 'save', id: initial.id, revision: initial.revision, document: documentFor('手动调整') })
  assert.deepEqual(await design({ action: 'read', id: initial.id }), edited)
  assert.deepEqual(tool.parameters.action.enum, ['list', 'read', 'create', 'save', 'undo'])
  const unopened = await design({ action: 'create', document_json: JSON.stringify(documentFor('未打开的草稿')) })
  const listed = await ui({ action: 'list', includeArchived: true })
  const row = listed.drafts.find(item => item.id === unopened.id)
  assert.deepEqual(await ui({ action: 'delete', id: row.id, revision: row.revision }), { id: unopened.id, deleted: true })
  assert.deepEqual(await ui({ action: 'read', id: edited.id }), edited)
  assert.deepEqual((await ui({ action: 'list', includeArchived: true })).drafts.map(item => item.id), [edited.id])
  const deletion = { action: 'delete', id: edited.id, revision: edited.revision }
  const deletesBeforeToolCall = fs.deletes.length
  await assert.rejects(design(deletion), /Choose list, read, create, save or undo/)
  assert.equal(fs.deletes.length, deletesBeforeToolCall)
  for (const action of ['archive', 'restore']) {
    await assert.rejects(ui({ ...deletion, action }), /Choose list, read, create, save, undo or delete/)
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
  assert.equal(route, undefined)
  assert.equal(tool, undefined)
  await assert.rejects(oldTool.execute({ action: 'list' }, { agent, signal }), /cancelled/)
  assert.equal((await oldRoute.fetch(new Request(`http://localhost${DRAFT_ROUTE}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sessionId":"session-a","request":{"action":"list"}}',
  }))).status, 400)
})
