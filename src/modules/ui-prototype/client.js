import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Editor from './Editor.jsx'
import { blankPrototype, formatSnapshotReference, prepareReference, serializeSaveCommand } from './model.js'
import { createDraftStore } from './drafts.js'
import {
  checkedDraft, createSharedDraft, DRAFT_DIRECTORY, draftOptionLabels, draftRequest,
  isDraftId, nextDraftTitle, watchWorkspacePath,
} from './shared-client.js'
import { en, zh } from './locales.js'

const SLOT = 'sidebar.right.pane.tab'
const TAB_ID = '@local/alps-dsh/ui-prototype'
const NS = 'alps-dsh.ui-prototype'
const h = React.createElement
const plainPhase = () => 'plain'

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands']

function PrototypeBody({ useTabInfo, t, sessionId, useInput, inputActions, useSessions, storeFor, save, draft, watch, isActive }) {
  const { tab } = useTabInfo()
  const cwd = useSessions(sessions => sessions.byId[sessionId]?.cwd)
  const phase = (useInput ?? plainPhase)(state => state.phase)
  const local = storeFor(sessionId)
  const [shared, setShared] = useState()
  const [catalog, setCatalog] = useState([])
  const [pendingDelete, setPendingDelete] = useState()
  const [renameTitle, setRenameTitle] = useState()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState()
  const catalogGeneration = useRef(0)
  const lock = useRef(false)
  const ownSelection = useRef(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState()
  const store = shared ?? local
  const current = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const request = useCallback((input, signal = tab.signal) => draft(sessionId, input, signal), [draft, sessionId, tab.signal])

  useEffect(() => () => shared?.dispose(), [shared])

  const run = useCallback(async (action, done, deletingId) => {
    if (lock.current || tab.signal.aborted) return false
    lock.current = deletingId ? { deletingId } : true
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await action()
      if (tab.signal.aborted) return false
      done(result)
      return true
    } catch (error) {
      if (!tab.signal.aborted) setNotice({ error: true, text: `${t('sharedUnavailable')} ${error.message}` })
      return false
    } finally {
      lock.current = false
      if (!tab.signal.aborted) setBusy(false)
    }
  }, [t, tab.signal])

  const rememberDraft = useCallback(next => {
    setCatalog(previous => {
      const present = previous.find(item => item.id === next.id)
      if (present?.revision > next.revision) return previous
      const entry = { id: next.id, title: next.document.title, revision: next.revision, archived: next.archived === true }
      if (present?.revision === entry.revision && present.title === entry.title && Boolean(present.archived) === entry.archived) return previous
      return present ? previous.map(item => item.id === entry.id ? entry : item) : [entry, ...previous]
    })
  }, [])

  const adopt = useCallback(result => {
    const next = checkedDraft(result)
    setShared(createSharedDraft(next, request, tab.signal))
    rememberDraft(next)
  }, [rememberDraft, request, tab.signal])

  const refreshList = useCallback(async (signal = tab.signal, report = false) => {
    if (signal.aborted) return
    const generation = ++catalogGeneration.current
    try {
      let offset
      const drafts = []
      do {
        const result = await request({ action: 'list', offset, includeArchived: true }, signal)
        if (!Array.isArray(result?.drafts)) throw new Error('The draft service returned an invalid list.')
        drafts.push(...result.drafts.filter(item => isDraftId(item?.id) && typeof item.title === 'string'
          && Number.isSafeInteger(item.revision) && item.revision > 0))
        offset = Number.isSafeInteger(result.nextOffset) && result.nextOffset > (offset ?? 0) ? result.nextOffset : undefined
      } while (offset !== undefined && offset <= 256 && !signal.aborted)
      if (!signal.aborted && generation === catalogGeneration.current) setCatalog(drafts)
    } catch (error) {
      if (report && !signal.aborted && generation === catalogGeneration.current) {
        setNotice({ error: true, text: `${t('sharedUnavailable')} ${error.message}` })
      }
    }
  }, [request, t, tab.signal])

  useEffect(() => {
    if (!cwd || !tab.visible) return
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, tab.signal])
    let timer
    const discover = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { void refreshList(signal) }, 250)
    }
    void refreshList(signal)
    void watch(sessionId, DRAFT_DIRECTORY, signal, frame => { if (frame.kind === 'change') discover() })
    return () => { abort.abort(); clearTimeout(timer) }
  }, [cwd, tab.visible, tab.signal, refreshList, sessionId, watch])

  useEffect(() => {
    const firstActive = catalog.find(item => !item.archived)
    if (shared || !cwd || !tab.visible || ownSelection.current || lock.current || !firstActive
      || local.getSnapshot().document.pages.some(page => page.nodes.length > 0)) return
    const { id } = firstActive
    ownSelection.current = true
    void run(() => request({ action: 'read', id }), result => adopt(checkedDraft(result, id)))
  }, [catalog, cwd, tab.visible, shared, local, adopt, request, run])

  useEffect(() => {
    if (!shared || !tab.visible) return
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, tab.signal])
    const id = shared.getSnapshot().id
    void watch(sessionId, `${DRAFT_DIRECTORY}/${id}.json`, signal, () => { void shared.refresh() })
    return () => abort.abort()
  }, [shared, sessionId, watch, tab.signal, tab.visible])

  const draftId = current.id
  const draftRevision = current.revision
  const draftTitle = current.document.title
  const isDeleted = current.deleted === true
  const isArchived = current.archived === true
  const readOnly = isDeleted || isArchived
  useEffect(() => {
    if (!draftId) return
    if (isDeleted) {
      catalogGeneration.current++
      setCatalog(items => items.filter(item => item.id !== draftId))
    } else if (!current.dirty) {
      rememberDraft({ id: draftId, revision: draftRevision, document: { title: draftTitle }, archived: isArchived })
    }
  }, [draftId, draftRevision, draftTitle, isDeleted, isArchived, current.dirty, rememberDraft])

  async function publish() {
    const snapshot = store.getSnapshot()
    if (lock.current || !tab.visible || tab.signal.aborted || !isActive(sessionId) || snapshot.dirty || snapshot.archived || snapshot.deleted) return
    if (!cwd) { setStatus({ kind: 'error', text: t('noWorkspace') }); return }
    lock.current = true
    setSaving(true)
    try {
      const insert = prepareReference(inputActions, phase)
      const path = await save(sessionId, serializeSaveCommand(store.getSnapshot().document), tab.signal)
      if (tab.signal.aborted) return
      const inserted = isActive(sessionId) && insert?.(path)
      setStatus({ kind: 'ok', text: t(inserted ? 'inserted' : 'savedOnly'), mention: formatSnapshotReference(path) })
    } catch (error) {
      if (!tab.signal.aborted) setStatus({ kind: 'error', text: `${t('exportFailed')} ${error.message}` })
    } finally {
      lock.current = false
      if (!tab.signal.aborted) setSaving(false)
    }
  }

  function choose(id) {
    ownSelection.current = true
    setPendingDelete(undefined)
    setRenameTitle(undefined)
    if (!id) { setShared(undefined); setNotice(undefined); return }
    if (!isDraftId(id)) return
    void run(() => request({ action: 'read', id }), result => adopt(checkedDraft(result, id)))
  }

  function create(document) {
    ownSelection.current = true
    setRenameTitle(undefined)
    const title = document.title === t('title') ? nextDraftTitle(document.title, catalog) : document.title
    void run(() => request({ action: 'create', document: { ...document, title } }), adopt)
  }

  function rename(event) {
    event.preventDefault()
    const snapshot = shared?.getSnapshot()
    const title = renameTitle?.trim()
    if (!title || lock.current || snapshot?.dirty || snapshot?.archived || !snapshot) return
    if (title !== snapshot.document.title) shared.commit({ ...snapshot.document, title })
    setRenameTitle(undefined)
  }

  function mayDeleteDraft(id) {
    const snapshot = shared?.getSnapshot()
    return Boolean(cwd && !lock.current && (!snapshot || snapshot.id !== id || (!snapshot.dirty && !snapshot.deleted)))
  }

  function deleteDraft() {
    const requested = pendingDelete
    if (!requested || !mayDeleteDraft(requested.id)) return
    setPendingDelete(undefined)
    setRenameTitle(undefined)
    void run(async () => {
      const result = await request({ action: 'delete', id: requested.id, revision: requested.revision })
      if (result?.code === 'conflict') {
        await Promise.all([refreshList(), shared?.refresh()])
        throw new Error(t('sharedDeleteConflict'))
      }
      if (result?.id !== requested.id || result.deleted !== true) throw new Error(t('sharedUnavailable'))
      return result.id
    }, id => {
      catalogGeneration.current++
      setCatalog(items => items.filter(item => item.id !== id))
      if (shared?.getSnapshot().id === id) choose('')
      setNotice({ text: t('sharedDeletedNotice') })
    }, requested.id)
  }

  function reference() {
    const span = phase === 'plain' && inputActions?.captureInsertion?.()
    const { title } = current.document
    const line = `${t('sharedReferencePrefix')} ${title} (${current.id})`
    const inserted = span && inputActions.insertText?.(`\n${line}\n`, { ...span, start: span.end })
    setNotice({ text: inserted ? t('sharedInserted') : line })
  }

  function reload() {
    void refreshList(tab.signal, true)
    if (shared) void shared.refresh()
  }

  function undoShared() {
    const { id, revision } = shared.getSnapshot()
    void run(async () => {
      const result = await request({ action: 'undo', id, revision })
      if (result?.code === 'conflict') {
        await shared.refresh()
        throw new Error(t('sharedUndoConflict'))
      }
      return result
    }, result => adopt(checkedDraft(result, id)))
  }

  function keepLocal() {
    local.commit(current.document)
    choose('')
    setNotice({ text: t('sharedKeptLocal') })
  }

  const controlsLocked = busy || saving || current.dirty === true
  const draftOptions = draftOptionLabels(catalog, t('title'))
  const button = (key, onClick, disabled = false) => h('button', { key, type: 'button', disabled, onClick }, t(key))
  const header = h('div', { className: 'ap-editor__collab' },
    h('div', { className: 'ap-editor__row' },
      h('button', { type: 'button', 'aria-pressed': !shared, disabled: controlsLocked || !shared, onClick: () => choose('') }, t('sharedLocal')),
      button('sharedRefresh', reload, busy || !cwd)),
    catalog.length > 0 && h('ul', { className: 'ap-editor__draft-list', 'aria-label': t('sharedLabel') },
      catalog.map((item, index) => {
        const title = draftOptions[index]
        const active = item.id === current.id && !isDeleted
        return h('li', { key: item.id, className: 'ap-editor__draft-row' },
          h('button', {
            type: 'button', className: 'ap-editor__draft-open', title, 'aria-current': active || undefined,
            disabled: controlsLocked || !cwd, onClick: () => choose(item.id),
          }, title),
          h('button', {
            type: 'button', className: 'ap-editor__danger', title: t('sharedDelete'),
            'aria-label': `${t('sharedDelete')} ${title}`,
            disabled: busy || saving || !mayDeleteDraft(item.id),
            onClick: () => {
              setRenameTitle(undefined)
              setPendingDelete({ id: item.id, revision: active ? shared.getSnapshot().revision : item.revision, title })
            },
          }, t('uiPrototype.editor.confirm')))
      })),
    h('div', { className: 'ap-editor__row' },
      shared && !readOnly && [
        button('sharedRename', () => { setPendingDelete(undefined); setRenameTitle(current.document.title) }, controlsLocked),
        button('sharedReference', reference, controlsLocked),
        current.canUndo && button('sharedUndo', undoShared, controlsLocked),
      ],
      button('sharedNew', () => create(blankPrototype(t('title'), t('firstPage'))), controlsLocked || !cwd),
      !shared && button('sharedMake', () => create(local.getSnapshot().document), controlsLocked || !cwd),
      shared && h('small', { 'aria-live': 'polite' }, current.dirty && !current.failure ? t('sharedSaving') : `v${current.revision}`)),
    renameTitle !== undefined && !isArchived && h('form', { className: 'ap-editor__row', onSubmit: rename },
      h('input', { 'aria-label': t('sharedRenameLabel'), maxLength: 80, value: renameTitle, autoFocus: true,
        onChange: event => setRenameTitle(event.target.value.replace(/\0/g, '')) }),
      h('button', { type: 'submit', disabled: controlsLocked || !renameTitle.trim() }, t('sharedRenameSubmit')),
      button('uiPrototype.editor.cancel', () => setRenameTitle(undefined))),
    pendingDelete && h('div', { className: 'ap-editor__confirm', role: 'group', 'aria-label': t('sharedDeleteConfirm') },
      h('strong', null, pendingDelete.title || t('title')),
      h('span', null, t('sharedDeleteConfirm')),
      h('div', { className: 'ap-editor__row' },
        h('button', { type: 'button', autoFocus: true, onClick: () => setPendingDelete(undefined) }, t('uiPrototype.editor.cancel')),
        h('button', { type: 'button', className: 'ap-editor__danger', disabled: busy || saving || !mayDeleteDraft(pendingDelete.id), onClick: deleteDraft }, t('sharedDeleteSubmit')))),
    readOnly && h('div', { role: 'status' }, t(isDeleted ? 'sharedDeletedRemote' : 'sharedArchivedRemote'),
      !current.dirty && button('sharedReturnLocal', () => choose(''), busy)),
    current.failure && h('div', { role: 'alert', className: 'ap-editor__warning' },
      current.failure.kind === 'deleted' ? t('sharedDeletedPending') : current.failure.kind === 'conflict'
        ? t('sharedConflict') : `${t('sharedUnavailable')} ${current.failure.message}`,
      h('div', { className: 'ap-editor__row' },
        !readOnly && current.failure.kind === 'error' && button('sharedRetry', () => shared.retry(), busy),
        button('sharedCopy', () => create(current.document), busy),
        button('sharedKeepLocal', keepLocal, busy || local.getSnapshot().document.pages.some(page => page.nodes.length > 0)))),
    notice && h('small', { role: notice.error ? 'alert' : 'status' }, notice.text))

  return h(Editor, {
    key: current.id ? `${current.id}:${current.remoteEdit}` : 'local',
    t, document: current.document, commit: next => {
      const snapshot = store.getSnapshot()
      const blocked = lock.current && (!lock.current.deletingId || lock.current.deletingId === snapshot.id)
      return !blocked && !snapshot.archived && !snapshot.deleted && store.commit(next)
    },
    saving: saving || busy || current.dirty === true || readOnly,
    status, publish, header, readOnly: readOnly || Boolean(current.id && lock.current?.deletingId === current.id),
    draftAlert: Boolean(readOnly || current.failure || notice?.error), onCloseDrafts: () => setPendingDelete(undefined),
    setInteracting: shared?.setInteracting,
    draftWarning: current.warning && t(current.warning),
  })
}

async function saveSnapshot(remote, sessionId, line, signal) {
  const reply = await remote.commands.execute(sessionId, line, [], signal)
  if (!reply?.ok) throw new Error(reply?.error?.message ?? 'The session command is unavailable.')
  const result = reply.value?.result
  if (result?.kind === 'error') throw new Error(result.text)
  if (result?.kind !== 'success' || !formatSnapshotReference(result.text)) {
    throw new Error('The host did not return a prototype snapshot path.')
  }
  return result.text
}

export function apply(ctx) {
  const drafts = new Map()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-prototype: dictionary')
  const t = ctx.locale.bind(NS)
  const face = {
    storeFor(sessionId) {
      if (!drafts.has(sessionId)) {
        drafts.set(sessionId, createDraftStore(() => globalThis.localStorage, sessionId,
          blankPrototype(t('title'), t('firstPage'))))
      }
      return drafts.get(sessionId)
    },
    save: (sessionId, line, signal) => saveSnapshot(ctx.remote, sessionId, line, signal),
    draft: (sessionId, request, signal) => draftRequest(globalThis.fetch, sessionId, request, signal),
    watch: (sessionId, path, signal, onFrame) => watchWorkspacePath(ctx.remote, sessionId, path, signal, onFrame),
    isActive: sessionId => ctx.sidebarRight.mounted.getSnapshot() === sessionId,
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: 'alps-ui-prototype',
    title: () => t('title'),
    keepMounted: true,
    guide: [{ id: 'wireframe', order: 35, title: () => t('title'), description: () => t('guideDescription') }],
  }), 'ui-prototype: sidebar tool')
  ctx.effect(() => ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT, key: TAB_ID, locale: NS, inject: () => face,
  }, PrototypeBody)), 'ui-prototype: sidebar tab body')
}
