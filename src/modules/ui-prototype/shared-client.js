import { isDraftId, isPrototypeId, normalizePrototype } from './model.js'

export { isDraftId }
export const DRAFT_DIRECTORY = '.alps-dsh/ui-prototypes'
export const DRAFT_ROUTE = '/api/alps-dsh/ui-prototype/drafts'

export async function draftRequest(fetcher, sessionId, request, signal) {
  const reply = await fetcher(DRAFT_ROUTE.slice(1), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, request }), cache: 'no-store', signal,
  })
  signal?.throwIfAborted()
  if (!reply.headers.get('content-type')?.startsWith('application/json')) throw new Error('The draft service is unavailable.')
  const result = await reply.json()
  if (!reply.ok) throw new Error(result?.error ?? 'The draft service is unavailable.')
  return result
}

export function checkedDraft(value, expectedId) {
  if (!isDraftId(value?.id) || (expectedId !== undefined && value.id !== expectedId)
    || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new Error('The draft service returned an invalid draft.')
  const { round, appliedRevision } = value
  if ((round !== undefined && (!isDraftId(round?.id) || !isPrototypeId(round.pageId) || !['editing', 'pending'].includes(round.status)))
    || (appliedRevision !== undefined && (!Number.isSafeInteger(appliedRevision) || appliedRevision < 1 || appliedRevision > value.revision))) {
    throw new Error('The draft service returned an invalid round state.')
  }
  const document = normalizePrototype(value.document)
  if (round && (!(appliedRevision < value.revision) || !document.pages.some(page => page.id === round.pageId))) {
    throw new Error('The draft service returned an invalid round page.')
  }
  return {
    id: value.id,
    revision: value.revision,
    document,
    canUndo: value.canUndo === true,
    ...(value.archived === true ? { archived: true } : {}),
    ...(round && { round: { id: round.id, pageId: round.pageId, status: round.status } }),
    ...(appliedRevision !== undefined && { appliedRevision }),
  }
}

export function draftOptionLabels(drafts, fallback) {
  const countByTitle = new Map()
  for (const draft of drafts) {
    const title = draft.title || fallback
    countByTitle.set(title, (countByTitle.get(title) ?? 0) + 1)
  }
  return drafts.map(draft => {
    const title = draft.title || fallback
    if (countByTitle.get(title) < 2) return title
    const prefix = draft.id.slice(0, 8)
    const collides = drafts.some(other => other.id !== draft.id && (other.title || fallback) === title && other.id.startsWith(prefix))
    return `${title} · ${collides ? draft.id : prefix}`
  })
}

export function nextDraftTitle(title, drafts) {
  const titles = new Set(drafts.map(draft => draft.title))
  let name = title
  let number = 2
  while (titles.has(name)) {
    const suffix = ` ${number++}`
    name = title.slice(0, 80 - suffix.length) + suffix
  }
  return name
}

/** Coalesce local gestures behind the latest acknowledged revision. A conflict retains the local copy. */
export function createSharedDraft(initial, request, signal) {
  let base = checkedDraft(initial)
  let pending
  let writing
  let refreshQueued = false
  let reading
  let disposed = false
  let interacting = false
  let failure
  let remoteEdit = 0
  let snapshot = { ...base, dirty: false, failure: undefined, remoteEdit }
  const listeners = new Set()

  function emit() {
    snapshot = {
      ...base, document: base.round ? base.document : (pending ?? base.document),
      ...(pending && base.round && { pendingDocument: pending }), dirty: pending !== undefined, failure, remoteEdit,
    }
    for (const listener of listeners) listener()
  }

  function canRefresh() {
    return !disposed && !signal?.aborted && !base.deleted && !writing && !interacting && (!pending || Boolean(failure))
  }

  function canWrite() {
    return !base.archived && !base.deleted && !base.round && !disposed && !signal?.aborted
  }

  async function flush() {
    while (pending && !failure && canWrite()) {
      const next = pending
      try {
        const reply = await request({ action: 'save', id: base.id, revision: base.revision, document: next })
        if (disposed || signal?.aborted) return
        if (reply?.code === 'conflict') {
          failure = { kind: 'conflict' }
        } else {
          const saved = checkedDraft(reply, base.id)
          if (saved.revision < base.revision) throw new Error('The draft service returned an old revision.')
          base = saved
          if (saved.archived || saved.round) {
            failure = { kind: 'conflict' }
          } else if (pending === next) {
            pending = undefined
          }
        }
      } catch (error) {
        if (!disposed && !signal?.aborted) failure = { kind: 'error', message: error.message }
      }
      if (failure) refreshQueued = true
      emit()
    }
  }

  function write() {
    if (!writing && !failure && canWrite()) {
      writing = flush().finally(() => {
        writing = undefined
        if (refreshQueued && canRefresh()) void refresh()
      })
    }
    return writing
  }

  function refresh() {
    if (disposed || signal?.aborted) return Promise.resolve()
    if (!canRefresh()) {
      refreshQueued = true
      return writing ?? Promise.resolve()
    }
    if (reading) {
      refreshQueued = true
      return reading
    }
    refreshQueued = false
    const priorRevision = base.revision
    reading = (async () => {
      try {
        const reply = await request({ action: 'read', id: base.id, revision: priorRevision })
        if (disposed || signal?.aborted || reply?.unchanged) return
        if (!canRefresh()) {
          refreshQueued = true
          return
        }
        if (reply?.id === base.id && reply.deleted === true) {
          base = { ...base, deleted: true, canUndo: false, round: undefined }
          if (pending) failure = { kind: 'deleted' }
          remoteEdit++
          emit()
          return
        }
        const newest = checkedDraft(reply, base.id)
        if (newest.revision <= base.revision) return
        if (pending && !newest.archived && !base.archived && !newest.round && !base.round) return
        base = newest
        if (pending) failure = { kind: 'conflict' }
        remoteEdit++
        emit()
      } catch { /* The last good revision stays visible. Manual reopen can show a service error. */ }
    })().finally(() => {
      reading = undefined
      if (refreshQueued && canRefresh()) void refresh()
    })
    return reading
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    commit(document) {
      if (!canWrite()) return false
      pending = normalizePrototype(document)
      emit()
      void write()
      return true
    },
    refresh,
    setInteracting(active) {
      interacting = active
      if (refreshQueued && canRefresh()) void refresh()
    },
    retry() {
      if (failure?.kind !== 'error' || !canWrite()) return
      failure = undefined
      emit()
      return write()
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}

export async function watchWorkspacePath(remote, sessionId, path, signal, onFrame) {
  if (typeof remote?.workspaceFiles?.changes !== 'function') return
  try {
    for await (const reply of remote.workspaceFiles.changes(sessionId, path, signal)) {
      if (signal.aborted || !reply?.ok) return
      const frame = reply.value
      if (frame?.kind === 'ready' || frame?.kind === 'change') onFrame(frame)
    }
  } catch { /* The manual refresh path also supports providers which cannot watch files. */ }
}
