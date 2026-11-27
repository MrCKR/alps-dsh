import { createHash, randomUUID } from 'node:crypto'
import { blankPrototype, isDraftId, isPrototypeId, MAX_COMMAND_BYTES, MAX_NODES, NODE_DOCK_MODES, normalizePrototype, PAGE_LAYOUT_MODES } from './model.js'
import { DRAFT_DIRECTORY } from './shared-client.js'

export const DRAFT_ROOT = DRAFT_DIRECTORY
const LEGACY_DRAFT_ROOT = '.alps-ui-prototypes'
const FORMAT = 1
const MAX_HEADER_BYTES = 1024
const MAX_DRAFT_BYTES = 2 * MAX_COMMAND_BYTES + MAX_HEADER_BYTES
// Older archive writes could add metadata or a revision digit to an existing record.
// The working page has a separate byte allowance so starting a round does not evict history.
const MAX_STORED_DRAFT_BYTES = MAX_DRAFT_BYTES + MAX_COMMAND_BYTES + MAX_HEADER_BYTES
const MAX_HISTORY = 12
const PAGE_SIZE = 32
const decoder = new TextDecoder('utf-8', { fatal: true })

class DraftError extends Error {}

export function parseDraftJson(input) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_COMMAND_BYTES + MAX_HEADER_BYTES) {
    throw new DraftError('The prototype request exceeds the size limit.')
  }
  try {
    return JSON.parse(input)
  } catch {
    throw new DraftError('The prototype request must be valid JSON.')
  }
}

function normalizeDocument(value) {
  let document
  try {
    document = normalizePrototype(value)
  } catch {
    throw new DraftError('Invalid UI prototype document. Check the pages, containers and layout fields.')
  }
  if (Buffer.byteLength(JSON.stringify(document)) > MAX_COMMAND_BYTES) {
    throw new DraftError('The prototype document exceeds the size limit.')
  }
  return document
}

function validDraftId(id) {
  if (!isDraftId(id)) throw new DraftError('A valid prototype draft ID is required.')
  return id
}

function isRevision(revision) {
  return Number.isSafeInteger(revision) && revision > 0
}

function validRevision(revision) {
  if (!isRevision(revision)) throw new DraftError('Pass the revision returned by the latest draft read.')
  return revision
}

function normalizedPath(path) {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(path)
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/$/u, '')
}

async function resolveOwned(fs, root, cwd, relative, signal) {
  const target = await fs.resolve(relative, { cwd, signal })
  if (!fs.contains(root, target)
    || normalizedPath(fs.processPath(target)) !== `${normalizedPath(fs.processPath(root))}/${relative}`) {
    throw new DraftError('The prototype draft path must stay in the workspace and cannot use a link.')
  }
  return target
}

async function resolveDirectory(fs, root, cwd, relative, signal) {
  // lstat each component before resolving so links are rejected even if they point inside the workspace.
  const parts = relative.split('/')
  let info
  for (let index = 1; index <= parts.length; index++) {
    info = await fs.lstat(parts.slice(0, index).join('/'), { cwd }, signal)
    if (info && info.type !== 'directory') throw new DraftError('The prototype draft folder must be a real directory.')
  }
  const target = await resolveOwned(fs, root, cwd, relative, signal)
  return { root, cwd, relative, target, exists: Boolean(info) }
}

async function locateDraft(fs, directory, id, signal) {
  const relative = `${directory.relative}/${id}.json`
  const info = await fs.lstat(relative, { cwd: directory.cwd }, signal)
  if (info && info.type !== 'file') throw new DraftError('The prototype draft must be a regular file.')
  return {
    target: await resolveOwned(fs, directory.root, directory.cwd, relative, signal),
    info,
  }
}

function validateHeader(header, expectedId) {
  if (header?.format !== FORMAT || header.id !== expectedId || !isRevision(header.revision)
    || typeof header.title !== 'string' || header.title.length > 80 || header.title.includes('\0')
    || (header.archived !== undefined && typeof header.archived !== 'boolean')
    || (header.appliedRevision !== undefined && (!isRevision(header.appliedRevision) || header.appliedRevision > header.revision))
    || (header.round !== undefined && (header.archived || !isDraftId(header.round?.id) || !isPrototypeId(header.round.pageId)
      || !['editing', 'pending'].includes(header.round.status) || !(header.appliedRevision < header.revision)))) {
    throw new DraftError('Invalid prototype draft header.')
  }
  return header
}

function archiveMarker(archived) {
  return archived ? { archived: true } : {}
}

function roundMetadata(round) {
  const { id, pageId, status } = round
  return { id, pageId, status }
}

function withPage(document, page) {
  return { ...document, pages: document.pages.map(item => item.id === page.id ? page : item) }
}

function visibleDocument(record) {
  return record.workingPage ? withPage(record.document, record.workingPage) : record.document
}

function publicRoundState(record) {
  return {
    ...(record.round && { round: roundMetadata(record.round) }),
    ...(record.appliedRevision !== undefined && { appliedRevision: record.appliedRevision }),
  }
}

function toPublic(record) {
  return {
    id: record.id, revision: record.revision, document: visibleDocument(record), canUndo: record.history.length > 0,
    ...archiveMarker(record.archived), ...publicRoundState(record),
  }
}

function encodeDraft(record) {
  const { id, revision, document, workingPage } = record
  const history = record.history.slice(-MAX_HISTORY)
  // A short first line supports list without reading the documents.
  const header = JSON.stringify({ format: FORMAT, id, revision, title: document.title, ...publicRoundState(record) }).slice(0, -1)
  // Two documents plus record delimiters always fit. Keep the previous formal version.
  while (history.length > 1 && Buffer.byteLength(JSON.stringify({ document, history })) > MAX_DRAFT_BYTES - MAX_HEADER_BYTES) {
    history.shift()
  }
  const text = `${header},\n${JSON.stringify({ document, history, ...(workingPage && { workingPage }) }).slice(1)}`
  return { text, record: { ...record, history } }
}

function decodeDraft(bytes, id) {
  try {
    const text = decoder.decode(bytes)
    const separator = text.indexOf('\n')
    if (separator < 0 || Buffer.byteLength(text.slice(0, separator)) >= MAX_HEADER_BYTES) throw new DraftError('Invalid prototype draft header.')
    const data = validateHeader(JSON.parse(text), id)
    const document = normalizeDocument(data.document)
    if (document.title !== data.title || !Array.isArray(data.history) || data.history.length > MAX_HISTORY) {
      throw new DraftError('Invalid prototype draft record.')
    }
    if (data.round && !document.pages.some(page => page.id === data.round.pageId)) throw new DraftError('Invalid round page.')
    let workingPage
    if (data.workingPage !== undefined) {
      if (!data.round || data.workingPage?.id !== data.round.pageId) throw new DraftError('Invalid working page.')
      workingPage = normalizeDocument(withPage(document, data.workingPage)).pages.find(page => page.id === data.round.pageId)
    }
    return {
      id, revision: data.revision, document, history: data.history.map(normalizeDocument),
      ...archiveMarker(data.archived), ...publicRoundState(data), ...(workingPage && { workingPage }),
    }
  } catch {
    throw new DraftError('The prototype draft file is invalid or unsupported.')
  }
}

async function readDraft(fs, directory, id, signal) {
  const { target, info } = await locateDraft(fs, directory, id, signal)
  if (!info) return undefined
  if (info.size > MAX_STORED_DRAFT_BYTES) throw new DraftError('The prototype draft file exceeds the size limit.')
  let bytes
  try {
    bytes = await fs.readBytes(target, signal, MAX_STORED_DRAFT_BYTES)
  } catch (error) {
    if (error?.code === 'FS_NOT_FOUND') return { stale: true }
    throw error
  }
  const current = await locateDraft(fs, directory, id, signal)
  if (current.info?.version !== info.version) return { stale: true }
  return { version: info.version, target, record: decodeDraft(bytes, id), bytes }
}

async function readConsistentDraft(fs, [primary, legacy], id, signal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const preferred = await readDraft(fs, primary, id, signal)
    if (preferred?.stale) continue
    if (preferred) return preferred
    const fallback = await readDraft(fs, legacy, id, signal)
    if (fallback?.stale) continue
    // A guarded move can land between the two reads. Recheck the primary location.
    const moved = await readDraft(fs, primary, id, signal)
    if (moved?.stale) continue
    return moved ?? (fallback && { ...fallback, legacy: true })
  }
  return { stale: true }
}

async function migrateForWrite(fs, policy, directories, id, selected, signal) {
  const [primary, legacy] = directories
  const source = await readDraft(fs, legacy, id, signal)
  if (source?.stale || (selected.legacy && source?.version !== selected.version)) return undefined
  if (!source) return selected
  if (!selected.legacy) {
    if (!Buffer.from(source.bytes).equals(Buffer.from(selected.bytes))) {
      throw new DraftError('Different files with this prototype ID exist in the old and new directories. Resolve the duplicate before editing or deleting.')
    }
    // A prior move may have published the destination but retained the identical source.
    await fs.deleteFile(source.target, { version: source.version }, signal, policy)
    return selected
  }
  const { target } = await locateDraft(fs, primary, id, signal)
  const moved = await fs.moveFile(source.target, target, {
    expectedSource: { version: source.version }, expectedDestination: { kind: 'createIfAbsent' },
  }, signal, policy)
  if (!moved.sourceDeleted) throw new DraftError('The prototype was copied to the new directory, but the original could not be removed. Retry the edit after checking workspace permissions.')
  const current = await readDraft(fs, primary, id, signal)
  return current?.version === moved.destination.version ? current : undefined
}

async function readHeader(fs, directory, id, signal) {
  const { target, info } = await locateDraft(fs, directory, id, signal)
  if (!info || info.size > MAX_STORED_DRAFT_BYTES) return undefined
  const bytes = await fs.readByteRange(target, { offset: 0, length: MAX_HEADER_BYTES }, signal)
  const end = bytes.indexOf(10)
  if (end < 0 || bytes[end - 1] !== 44) return undefined
  const metadata = decoder.decode(bytes.subarray(0, end - 1))
  const metadataRecord = validateHeader(JSON.parse(`${metadata}}`), id)
  const { revision, title, archived } = metadataRecord
  return { id, revision, title, ...archiveMarker(archived), ...publicRoundState(metadataRecord) }
}

async function draftIds(fs, directory, signal) {
  if (!directory.exists) return []
  const entries = await fs.listDir(directory.target, signal)
  return entries.flatMap(entry => {
    if (entry.type !== 'file' || !entry.name.endsWith('.json')) return []
    const id = entry.name.slice(0, -5)
    return isDraftId(id) ? [id] : []
  })
}

async function listDrafts(fs, [primary, legacy], query, signal) {
  const offset = query.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DraftError('Invalid prototype list offset.')
  if (query.includeArchived !== undefined && typeof query.includeArchived !== 'boolean') throw new DraftError('Invalid prototype archive filter.')
  const includeArchived = query.includeArchived === true
  // Read the legacy directory first so a concurrent move cannot disappear between listings.
  const legacyIds = await draftIds(fs, legacy, signal)
  const primaryIds = new Set(await draftIds(fs, primary, signal))
  const ids = [...new Set([...primaryIds, ...legacyIds])].sort()
  const drafts = []
  for (const id of ids.slice(offset, offset + PAGE_SIZE)) {
    try {
      const entry = await readHeader(fs, primary, id, signal)
        ?? (!primaryIds.has(id) ? await readHeader(fs, legacy, id, signal) : undefined)
      if (entry && (includeArchived || !entry.archived)) drafts.push(entry)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof DraftError) && !(error instanceof SyntaxError) && !(error instanceof TypeError)
        && error?.code !== 'FS_NOT_FOUND' && error?.code !== 'FS_NOT_REGULAR_FILE') throw error
    }
  }
  return { drafts, ...(offset + PAGE_SIZE < ids.length ? { nextOffset: offset + PAGE_SIZE } : {}) }
}

async function writeDraft(fs, target, record, intent, signal, policy) {
  const encoded = encodeDraft(record)
  signal.throwIfAborted()
  await fs.writeText(target, encoded.text, intent, signal, policy)
  return toPublic(encoded.record)
}

function conflict(id, revision) {
  return { code: 'conflict', id, revision }
}

async function latestConflict(fs, directory, id, signal) {
  const latest = await readConsistentDraft(fs, directory, id, signal)
  return conflict(id, latest?.record?.revision ?? null)
}

function assertWritable(policy) {
  if (policy.mode === 'read-only') throw new DraftError('The current session has read-only file permissions.')
}

function selectedPage(record, pageId) {
  if (!isPrototypeId(pageId)) throw new DraftError('Pass a valid pageId from the reference or draft read.')
  const page = record.document.pages.find(item => item.id === pageId)
  if (!page) throw new DraftError('Page ID not found in this draft. Read the whole draft without pageId to check its pages.')
  return page
}

const numeric = Number.isFinite
const PATCH_FIELDS = {
  note: value => typeof value === 'string',
  sizing: value => ['fixed', 'content', 'fill'].includes(value),
  weight: numeric,
  scroll: value => typeof value === 'boolean',
  x: numeric, y: numeric, w: numeric, h: numeric,
  dockX: value => value === null || NODE_DOCK_MODES.includes(value),
  dockY: value => value === null || NODE_DOCK_MODES.includes(value),
}
const LAYOUT_FIELDS = { mode: value => PAGE_LAYOUT_MODES.includes(value), gap: numeric, padding: numeric }

function validatePatch(patch, fields, label, allowLayout = false) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    throw new DraftError(`${label} must be a non-empty JSON object.`)
  }
  for (const [key, value] of Object.entries(patch)) {
    if (allowLayout && key === 'layout') validatePatch(value, LAYOUT_FIELDS, 'layout')
    else if (!Object.hasOwn(fields, key) || !fields[key](value)) {
      throw new DraftError(`Invalid ${label} field or value. Choose from: ${Object.keys(fields).join(', ')}${allowLayout ? ', layout' : ''}.`)
    }
  }
}

function readPage(record, pageId) {
  const page = selectedPage(record, pageId)
  return {
    id: record.id, revision: record.revision, title: record.document.title,
    page: record.workingPage?.id === pageId ? record.workingPage : page,
    canUndo: record.history.length > 0, ...archiveMarker(record.archived), ...publicRoundState(record),
  }
}

function patchPage(document, page, request) {
  const { changes, nodeId, patch } = request
  if (changes !== undefined && (nodeId !== undefined || patch !== undefined)) {
    throw new DraftError('Use either a single nodeId and patch_json or a batch in changes_json.')
  }
  const edits = changes === undefined ? [{ nodeId, patch }] : changes
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_NODES) throw new DraftError('Pass a non-empty array of container changes.')
  const nodes = new Map(page.nodes.map(node => [node.id, node]))
  const changed = new Map()
  for (const edit of edits) {
    if (!edit || Object.keys(edit).some(key => key !== 'nodeId' && key !== 'patch') || !isPrototypeId(edit.nodeId)) {
      throw new DraftError('Each change needs a valid nodeId and a patch object.')
    }
    if (changed.has(edit.nodeId)) throw new DraftError('Each nodeId may appear once per submission.')
    const node = nodes.get(edit.nodeId)
    if (!node) throw new DraftError('Container ID not found on this page. Read this page again to check its container IDs.')
    validatePatch(edit.patch, PATCH_FIELDS, 'patch', true)
    const { patch } = edit
    const updated = { ...node, ...patch }
    if (patch.layout) updated.layout = { ...node.layout, ...patch.layout }
    if (patch.dockX === null) delete updated.dockX
    if (patch.dockY === null) delete updated.dockY
    changed.set(edit.nodeId, updated)
  }
  for (const { nodeId, patch } of edits) {
    if (!patch.dockX && !patch.dockY) continue
    const { parentId } = nodes.get(nodeId)
    const parentLayout = parentId ? (changed.get(parentId) ?? nodes.get(parentId)).layout : page.layout
    if (parentLayout.mode !== 'free') throw new DraftError('Docking requires a free-layout parent. Check the parent layout and use sizing for auto layout.')
  }
  return normalizeDocument(withPage(document, { ...page, nodes: page.nodes.map(node => changed.get(node.id) ?? node) }))
    .pages.find(item => item.id === page.id)
}

function importId(workspace, key) {
  if (typeof key !== 'string' || !key || key.length > 128 || /[\s\x00-\x1f\x7f]/u.test(key)) {
    throw new DraftError('A valid local prototype import key is required.')
  }
  const hash = createHash('sha256').update(JSON.stringify(['alps-ui-prototype-local-import', normalizedPath(workspace), key])).digest()
  hash[6] = (hash[6] & 0x0f) | 0x80
  hash[8] = (hash[8] & 0x3f) | 0x80
  const value = hash.subarray(0, 16).toString('hex')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

function activeRound(record, request, status) {
  if (!record.round || request.roundId !== record.round.id) {
    throw new DraftError(`That AI edit round is no longer active. Read the prototype at revision ${record.revision} to check its current state.`)
  }
  if (request.pageId !== undefined && request.pageId !== record.round.pageId) {
    throw new DraftError('The requested page does not match the active round. Read the current round and use its pageId.')
  }
  if (status && status !== record.round.status) {
    throw new DraftError(status === 'pending'
      ? 'Finish the AI edit round before applying it.'
      : 'This AI edit round is pending user review. The user can apply or withdraw it.')
  }
  return record.round
}

function assertNoRound(record) {
  if (record.round) {
    const next = record.round.status === 'editing' ? 'Read its page to resume, or ask the user to withdraw it.' : 'The user can apply or withdraw it.'
    throw new DraftError(`An AI edit round is already active at revision ${record.revision}. ${next}`)
  }
}

function advanceRecord(record, request) {
  const next = { ...record, revision: record.revision + 1 }
  switch (request.action) {
    case 'begin': {
      assertNoRound(record)
      const page = selectedPage(record, request.pageId)
      next.appliedRevision = record.appliedRevision ?? record.revision
      next.round = { id: randomUUID(), pageId: page.id, status: 'editing' }
      return next
    }
    case 'patch':
    case 'replace_page': {
      selectedPage(record, request.pageId)
      const { pageId } = activeRound(record, request, 'editing')
      const document = visibleDocument(record)
      const page = document.pages.find(item => item.id === pageId)
      if (request.action === 'patch') {
        next.workingPage = patchPage(document, page, request)
      } else {
        if (request.page?.id !== pageId) throw new DraftError('The replacement page must retain the requested pageId as its id.')
        next.workingPage = normalizeDocument(withPage(document, request.page)).pages.find(item => item.id === pageId)
      }
      return JSON.stringify(next.workingPage) === JSON.stringify(page) ? record : next
    }
    case 'finish':
      next.round = { ...activeRound(record, request, 'editing'), status: 'pending' }
      return next
    case 'apply':
    case 'withdraw': {
      activeRound(record, request, request.action === 'apply' ? 'pending' : undefined)
      if (request.action === 'apply' && record.workingPage) {
        const document = visibleDocument(record)
        if (JSON.stringify(document) !== JSON.stringify(record.document)) {
          next.document = document
          next.history = [...record.history, record.document]
          next.appliedRevision = next.revision
        }
      }
      delete next.round
      delete next.workingPage
      return next
    }
    case 'undo':
      assertNoRound(record)
      if (!record.history.length) throw new DraftError('The prototype draft has no retained revision to undo.')
      next.document = record.history.at(-1)
      next.history = record.history.slice(0, -1)
      break
    case 'save':
      assertNoRound(record)
      next.document = normalizeDocument(request.document)
      if (JSON.stringify(next.document) === JSON.stringify(record.document)) return record
      next.history = [...record.history, record.document]
      break
  }
  if (record.appliedRevision !== undefined) next.appliedRevision = next.revision
  return next
}

const PAGE_ACTIONS = ['read', 'begin', 'patch', 'replace_page', 'finish']
const ROUND_ACTIONS = ['patch', 'replace_page', 'finish', 'apply', 'withdraw']
const STORE_ACTIONS = ['list', 'read', 'create', 'import', 'begin', 'patch', 'replace_page', 'finish', 'apply', 'withdraw', 'save', 'undo', 'delete']

async function createDraft(fs, policy, directories, request, signal) {
  const [directory] = directories
  const importing = request.action === 'import'
  const id = importing ? importId(fs.processPath(directory.root), request.importKey) : randomUUID()
  const document = normalizeDocument(importing ? request.document : (request.document ?? blankPrototype(request.title ?? 'UI prototype', 'Page 1')))
  if (importing) {
    const existing = await readConsistentDraft(fs, directories, id, signal)
    if (existing?.record) return toPublic(existing.record)
    if (existing?.stale) throw new DraftError('The imported prototype changed. Read the list and try again.')
  }
  const { target } = await locateDraft(fs, directory, id, signal)
  try {
    return await writeDraft(fs, target, { id, revision: 1, document, history: [] }, { kind: 'createIfAbsent' }, signal, policy)
  } catch (error) {
    if (!importing || !['FS_NOT_OBSERVED', 'FS_STALE_VERSION'].includes(error?.code)) throw error
  }
  const existing = await readConsistentDraft(fs, directories, id, signal)
  if (!existing?.record) throw new DraftError('The imported prototype changed. Read the list and try again.')
  return toPublic(existing.record)
}

export async function operateOnDraft(fs, policy, request, signal) {
  signal.throwIfAborted()
  if (!policy?.workspaceRoot) throw new DraftError('The current session has no workspace.')
  const action = request?.action
  if (!STORE_ACTIONS.includes(action)) throw new DraftError(`Choose one of: ${STORE_ACTIONS.join(', ')}.`)
  const { pageId, nodeId, patch, changes, page, roundId } = request
  if (pageId !== undefined && !PAGE_ACTIONS.includes(action)) throw new DraftError('pageId is only supported for a page operation.')
  if (roundId !== undefined && !ROUND_ACTIONS.includes(action)) throw new DraftError('roundId is only supported for an existing round operation.')
  if (ROUND_ACTIONS.includes(action) && !isDraftId(roundId)) throw new DraftError('Pass the roundId returned by begin or the current page read.')
  if (action !== 'patch' && (nodeId !== undefined || patch !== undefined || changes !== undefined)) throw new DraftError('Container changes are only supported with action=patch.')
  if (action !== 'replace_page' && page !== undefined) throw new DraftError('A replacement page is only supported with action=replace_page.')
  if (['begin', ...ROUND_ACTIONS].includes(action) && request.document !== undefined) throw new DraftError('A complete document is only for create or save.')
  if (action !== 'list' && action !== 'read') assertWritable(policy)
  const cwd = policy.workspaceRoot
  const root = await fs.resolve(cwd, { signal })
  const directories = await Promise.all([DRAFT_ROOT, LEGACY_DRAFT_ROOT].map(path => resolveDirectory(fs, root, cwd, path, signal)))
  if (action === 'list') return listDrafts(fs, directories, request, signal)
  if (action === 'create' || action === 'import') return createDraft(fs, policy, directories, request, signal)
  const id = validDraftId(request.id)
  const revision = action === 'read' && request.revision === undefined ? undefined : validRevision(request.revision)
  const selected = await readConsistentDraft(fs, directories, id, signal)
  if (!selected) {
    if (action === 'read' && revision !== undefined) return { id, deleted: true }
    if (action === 'delete') return conflict(id, null)
    throw new DraftError('The prototype draft was not found in this workspace.')
  }
  if (selected.stale) return conflict(id, null)
  const { record } = selected
  if (action === 'read') {
    const scoped = pageId === undefined ? undefined : readPage(record, pageId)
    if (revision === record.revision) return { id, revision, unchanged: true, ...archiveMarker(record.archived) }
    return scoped ?? toPublic(record)
  }
  if (revision !== record.revision) return conflict(id, record.revision)
  if (action === 'delete') {
    assertNoRound(record)
    try {
      const current = await migrateForWrite(fs, policy, directories, id, selected, signal)
      if (!current) return latestConflict(fs, directories, id, signal)
      signal.throwIfAborted()
      await fs.deleteFile(current.target, { version: current.version }, signal, policy)
      return { id, deleted: true }
    } catch (error) {
      if (!['FS_STALE_VERSION', 'FS_NOT_OBSERVED'].includes(error?.code)) throw error
      return latestConflict(fs, directories, id, signal)
    }
  }
  if (record.archived) throw new DraftError('This archived prototype draft is read-only.')
  if (revision === Number.MAX_SAFE_INTEGER || (revision === Number.MAX_SAFE_INTEGER - 1
    && ['begin', 'patch', 'replace_page', 'finish'].includes(action))) {
    throw new DraftError('The prototype draft has reached its revision limit.')
  }
  const next = advanceRecord(record, request)
  try {
    const current = await migrateForWrite(fs, policy, directories, id, selected, signal)
    if (!current) return latestConflict(fs, directories, id, signal)
    const saved = next === record ? toPublic(record) : await writeDraft(fs, current.target, next,
      { kind: 'replaceIfVersion', version: current.version }, signal, policy)
    if (saved.round && PAGE_ACTIONS.includes(action)) {
      const { document, ...summary } = saved
      return { ...summary, title: document.title, page: document.pages.find(page => page.id === saved.round.pageId),
        ...(action === 'patch' || action === 'replace_page' ? { changed: next !== record } : {}) }
    }
    return saved
  } catch (error) {
    if (!['FS_STALE_VERSION', 'FS_NOT_OBSERVED'].includes(error?.code)) throw error
    return latestConflict(fs, directories, id, signal)
  }
}

export function publicDraftError(error) {
  if (error instanceof DraftError) return error.message
  if (error?.name === 'AbortError' || error?.code === 'FS_ABORTED') return 'The prototype draft operation was cancelled.'
  if (error?.code === 'FS_TOO_LARGE') return 'The prototype draft file exceeds the size limit.'
  if (error?.code === 'FS_PERMISSION_DENIED') return 'The workspace denied access to the prototype draft.'
  return 'Could not access the prototype draft in this workspace.'
}
