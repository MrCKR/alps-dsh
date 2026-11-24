import { randomUUID } from 'node:crypto'
import { blankPrototype, MAX_COMMAND_BYTES, normalizePrototype } from './model.js'

export const DRAFT_ROOT = '.alps-ui-prototypes'
const FORMAT = 1
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const MAX_HEADER_BYTES = 1024
const MAX_DRAFT_BYTES = 2 * MAX_COMMAND_BYTES + MAX_HEADER_BYTES
// Older archive writes could add metadata or a revision digit to an existing record.
const MAX_STORED_DRAFT_BYTES = MAX_DRAFT_BYTES + MAX_HEADER_BYTES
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

function isDraftId(value) {
  return typeof value === 'string' && value.length === 36 && ID.test(value)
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

async function resolveDirectory(fs, policy, signal) {
  const cwd = policy.workspaceRoot
  const root = await fs.resolve(cwd, { signal })
  const info = await fs.lstat(DRAFT_ROOT, { cwd }, signal)
  if (info && info.type !== 'directory') throw new DraftError('The prototype draft folder must be a real directory.')
  const target = await resolveOwned(fs, root, cwd, DRAFT_ROOT, signal)
  return { root, cwd, target, exists: Boolean(info) }
}

async function locateDraft(fs, directory, id, signal) {
  const relative = `${DRAFT_ROOT}/${id}.json`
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
    || (header.archived !== undefined && typeof header.archived !== 'boolean')) {
    throw new DraftError('Invalid prototype draft header.')
  }
  return header
}

function archiveMarker(archived) {
  return archived ? { archived: true } : {}
}

function toPublic(record) {
  return {
    id: record.id, revision: record.revision, document: record.document, canUndo: record.history.length > 0,
    ...archiveMarker(record.archived),
  }
}

function encodeDraft(record) {
  const { id, revision, document } = record
  const history = record.history.slice(-MAX_HISTORY)
  // Keep a short first line for bounded metadata reads while the whole file stays valid JSON.
  const header = JSON.stringify({ format: FORMAT, id, revision, title: document.title }).slice(0, -1)
  const serialize = () => `${header},\n${JSON.stringify({ document, history }).slice(1)}`
  let text = serialize()
  while (Buffer.byteLength(text) > MAX_DRAFT_BYTES && history.length) {
    history.shift()
    text = serialize()
  }
  return { text, record: { id, revision, document, history } }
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
    return { id, revision: data.revision, document, history: data.history.map(normalizeDocument), ...archiveMarker(data.archived) }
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
  return { version: info.version, target, record: decodeDraft(bytes, id) }
}

async function readConsistentDraft(fs, directory, id, signal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await readDraft(fs, directory, id, signal)
    if (!result?.stale) return result
  }
  return { stale: true }
}

async function readHeader(fs, directory, id, signal) {
  const { target, info } = await locateDraft(fs, directory, id, signal)
  if (!info || info.size > MAX_STORED_DRAFT_BYTES) return undefined
  const bytes = await fs.readByteRange(target, { offset: 0, length: MAX_HEADER_BYTES }, signal)
  const end = bytes.indexOf(10)
  if (end < 0 || bytes[end - 1] !== 44) return undefined
  const metadata = decoder.decode(bytes.subarray(0, end - 1))
  const { revision, title, archived } = validateHeader(JSON.parse(`${metadata}}`), id)
  return { id, revision, title, ...archiveMarker(archived) }
}

async function listDrafts(fs, directory, query, signal) {
  const offset = query.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DraftError('Invalid prototype list offset.')
  if (query.includeArchived !== undefined && typeof query.includeArchived !== 'boolean') throw new DraftError('Invalid prototype archive filter.')
  const includeArchived = query.includeArchived === true
  if (!directory.exists) return { drafts: [] }
  const entries = await fs.listDir(directory.target, signal)
  const ids = entries.flatMap(entry => {
    if (entry.type !== 'file' || !entry.name.endsWith('.json')) return []
    const id = entry.name.slice(0, -5)
    return isDraftId(id) ? [id] : []
  }).sort()
  const drafts = []
  for (const id of ids.slice(offset, offset + PAGE_SIZE)) {
    try {
      const entry = await readHeader(fs, directory, id, signal)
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

export async function operateOnDraft(fs, policy, request, signal) {
  signal.throwIfAborted()
  if (!policy?.workspaceRoot) throw new DraftError('The current session has no workspace.')
  const action = request?.action
  if (!['list', 'read', 'create', 'save', 'undo', 'delete'].includes(action)) {
    throw new DraftError('Choose list, read, create, save, undo or delete.')
  }
  if (action !== 'list' && action !== 'read') assertWritable(policy)
  const directory = await resolveDirectory(fs, policy, signal)
  if (action === 'list') return listDrafts(fs, directory, request, signal)
  if (action === 'create') {
    const document = normalizeDocument(request.document ?? blankPrototype(request.title ?? 'UI prototype', 'Page 1'))
    const id = randomUUID()
    const { target } = await locateDraft(fs, directory, id, signal)
    return writeDraft(fs, target, { id, revision: 1, document, history: [] }, { kind: 'createIfAbsent' }, signal, policy)
  }
  const id = validDraftId(request.id)
  const revision = action === 'read' && request.revision === undefined ? undefined : validRevision(request.revision)
  const current = await readConsistentDraft(fs, directory, id, signal)
  if (!current) {
    if (action === 'read' && revision !== undefined) return { id, deleted: true }
    if (action === 'delete') return conflict(id, null)
    throw new DraftError('The prototype draft was not found in this workspace.')
  }
  if (current.stale) return conflict(id, null)
  const { record } = current
  if (action === 'read') {
    return revision === record.revision ? { id, revision, unchanged: true, ...archiveMarker(record.archived) } : toPublic(record)
  }
  if (revision !== record.revision) return conflict(id, record.revision)
  if (action === 'delete') {
    try {
      signal.throwIfAborted()
      await fs.deleteFile(current.target, { version: current.version }, signal, policy)
      return { id, deleted: true }
    } catch (error) {
      if (error?.code !== 'FS_STALE_VERSION') throw error
      return latestConflict(fs, directory, id, signal)
    }
  }
  if (record.archived) throw new DraftError('This archived prototype draft is read-only.')
  if (revision === Number.MAX_SAFE_INTEGER) throw new DraftError('The prototype draft has reached its revision limit.')
  const nextRecord = { ...record, revision: revision + 1 }
  if (action === 'undo') {
    if (!record.history.length) throw new DraftError('The prototype draft has no retained revision to undo.')
    nextRecord.document = record.history.at(-1)
    nextRecord.history = record.history.slice(0, -1)
  } else {
    nextRecord.document = normalizeDocument(request.document)
    if (JSON.stringify(nextRecord.document) === JSON.stringify(record.document)) return toPublic(record)
    nextRecord.history = [...record.history, record.document]
  }
  try {
    return await writeDraft(fs, current.target, nextRecord,
      { kind: 'replaceIfVersion', version: current.version }, signal, policy)
  } catch (error) {
    if (error?.code !== 'FS_STALE_VERSION') throw error
    return latestConflict(fs, directory, id, signal)
  }
}

export function publicDraftError(error) {
  if (error instanceof DraftError) return error.message
  if (error?.name === 'AbortError' || error?.code === 'FS_ABORTED') return 'The prototype draft operation was cancelled.'
  if (error?.code === 'FS_TOO_LARGE') return 'The prototype draft file exceeds the size limit.'
  if (error?.code === 'FS_PERMISSION_DENIED') return 'The workspace denied access to the prototype draft.'
  return 'Could not access the prototype draft in this workspace.'
}
