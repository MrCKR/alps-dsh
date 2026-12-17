import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Editor, { EmptyWorkspace } from './Editor.jsx'
import { blankPrototype, formatDraftReference, prepareChatInsertion } from './model.js'
import { formatHtmlHandoff } from './html.js'
import { markLegacyCanvasImported, readLegacyCanvas } from './drafts.js'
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
const emptySnapshot = () => undefined
const emptySubscription = () => () => {}
const browserStorage = () => globalThis.localStorage

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles']

function PrototypeBody(props) {
  const cwd = props.useSessions(sessions => sessions.byId[props.sessionId]?.cwd)
  return h(WorkspacePrototype, { ...props, key: JSON.stringify([props.sessionId, cwd]), cwd })
}

function WorkspacePrototype({ useTabInfo, t, sessionId, cwd, useInput, inputActions, draft, watch, isActive }) {
  const { tab } = useTabInfo()
  const phase = (useInput ?? plainPhase)(state => state.phase)
  const [legacy, setLegacy] = useState(() => readLegacyCanvas(browserStorage, sessionId,
    [en.title, zh.title], [en.firstPage, zh.firstPage]))
  const [shared, setShared] = useState()
  const [catalog, setCatalog] = useState([])
  const [listed, setListed] = useState(false)
  const [pendingDelete, setPendingDelete] = useState()
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState()
  const [status, setStatus] = useState()
  const catalogGeneration = useRef(0)
  const lock = useRef(false)
  const autoSelected = useRef(false)
  const current = useSyncExternalStore(shared?.subscribe ?? emptySubscription, shared?.getSnapshot ?? emptySnapshot)
  const request = useCallback((input, signal = tab.signal) => draft(sessionId, input, signal), [draft, sessionId, tab.signal])

  useEffect(() => () => shared?.dispose(), [shared])

  const run = useCallback(async (action, done) => {
    if (lock.current || tab.signal.aborted) return
    lock.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await action()
      if (!tab.signal.aborted) done(result)
    } catch (error) {
      if (!tab.signal.aborted) setNotice({ error: true, text: `${t('sharedUnavailable')} ${error.message}` })
    } finally {
      lock.current = false
      if (!tab.signal.aborted) setBusy(false)
    }
  }, [t, tab.signal])

  const rememberDraft = useCallback(next => {
    setCatalog(previous => {
      const present = previous.find(item => item.id === next.id)
      if (present?.revision >= next.revision) return previous
      const entry = { id: next.id, title: next.document.title, revision: next.revision, archived: next.archived === true, round: next.round }
      return present ? previous.map(item => item.id === entry.id ? entry : item) : [entry, ...previous]
    })
  }, [])

  const adopt = useCallback(result => {
    const next = checkedDraft(result)
    catalogGeneration.current++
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
      if (!signal.aborted && generation === catalogGeneration.current) {
        setCatalog(previous => {
          const byId = new Map(previous.map(item => [item.id, item]))
          return drafts.map(item => byId.get(item.id)?.revision > item.revision ? byId.get(item.id) : item)
        })
        setListed(true)
      }
    } catch (error) {
      if (report && !signal.aborted && generation === catalogGeneration.current) {
        setListed(true)
        setNotice({ error: true, text: `${t('sharedUnavailable')} ${error.message}` })
      }
    }
  }, [request, t, tab.signal])

  useEffect(() => {
    if (!cwd || !tab.visible) return
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, tab.signal])
    let timer
    let retry
    let catalogWatch
    const discover = frame => {
      clearTimeout(timer)
      timer = setTimeout(() => { void refreshList(signal, frame.kind === 'ready') }, 250)
    }
    function watchCatalog() {
      clearTimeout(retry)
      catalogWatch?.abort()
      catalogWatch = new AbortController()
      const watchSignal = AbortSignal.any([signal, catalogWatch.signal])
      void watch(sessionId, DRAFT_DIRECTORY, watchSignal, discover).finally(() => {
        if (!watchSignal.aborted) {
          retry = setTimeout(() => {
            void refreshList(signal)
            watchCatalog()
          }, 3000)
        }
      })
    }
    void refreshList(signal, true)
    watchCatalog()
    const parent = DRAFT_DIRECTORY.slice(0, DRAFT_DIRECTORY.lastIndexOf('/'))
    void watch(sessionId, parent, signal, frame => {
      if (frame.kind !== 'change') return
      // Creation of the nested directory can change a missing-target watch into a directory watch.
      discover(frame)
      watchCatalog()
    })
    return () => { abort.abort(); clearTimeout(timer); clearTimeout(retry) }
  }, [cwd, tab.visible, tab.signal, refreshList, sessionId, watch])

  useEffect(() => {
    const first = catalog.find(item => item.round) ?? catalog.find(item => !item.archived) ?? catalog[0]
    if (shared || !cwd || !tab.visible || autoSelected.current || lock.current || !first) return
    autoSelected.current = true
    void run(() => request({ action: 'read', id: first.id }), result => adopt(checkedDraft(result, first.id)))
  }, [catalog, cwd, tab.visible, busy, shared, adopt, request, run])

  useEffect(() => {
    if (!shared || !tab.visible) return
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, tab.signal])
    const id = shared.getSnapshot().id
    const refresh = () => { if (!signal.aborted) void shared.refresh() }
    refresh()
    void watch(sessionId, `${DRAFT_DIRECTORY}/${id}.json`, signal, refresh)
    // File notifications can be unavailable or miss an atomic replacement.
    const timer = setInterval(refresh, 1500)
    return () => { clearInterval(timer); abort.abort() }
  }, [shared, sessionId, watch, tab.signal, tab.visible])

  useEffect(() => {
    if (!current) return
    if (current.deleted) {
      catalogGeneration.current++
      setCatalog(items => items.filter(item => item.id !== current.id))
    } else if (!current.dirty) {
      rememberDraft(current)
    }
  }, [current, rememberDraft])

  const controlsLocked = busy || saving || current?.dirty === true
  const referenceBlocked = busy || saving || Boolean(current?.dirty && !current.round)
  const readOnly = Boolean(current?.deleted || current?.archived || current?.round || current?.failure)
  const publishDisabled = controlsLocked || readOnly || !cwd
  const button = (key, onClick, disabled = false) => h('button', { key, type: 'button', disabled, onClick }, t(key))

  async function publish(pageId) {
    const snapshot = shared?.getSnapshot()
    if (!snapshot || lock.current || !tab.visible || tab.signal.aborted || !isActive(sessionId) || !cwd
      || snapshot.dirty || snapshot.archived || snapshot.deleted || snapshot.round) return
    lock.current = true
    setSaving(true)
    setStatus(undefined)
    try {
      const insert = prepareChatInsertion(inputActions, phase)
      const latest = checkedDraft(await request({ action: 'read', id: snapshot.id }), snapshot.id)
      if (latest.round || latest.archived || (latest.appliedRevision ?? latest.revision) !== (snapshot.appliedRevision ?? snapshot.revision)) {
        void shared.refresh()
        throw new Error(t('sharedPublishChanged'))
      }
      if (tab.signal.aborted) return
      const code = formatHtmlHandoff(latest, pageId)
      const inserted = tab.visible && isActive(sessionId) && insert?.(code)
      setStatus({ kind: 'ok', text: t(inserted ? 'htmlInserted' : 'htmlCopyOnly'), code })
    } catch (error) {
      if (!tab.signal.aborted) setStatus({ kind: 'error', text: `${t('exportFailed')} ${error.message}` })
    } finally {
      lock.current = false
      if (!tab.signal.aborted) setSaving(false)
    }
  }

  function choose(id) {
    const snapshot = shared?.getSnapshot()
    if (!cwd || lock.current || snapshot?.dirty || !isDraftId(id) || (snapshot?.id === id && !snapshot.deleted)) return
    autoSelected.current = true
    setPendingDelete(undefined)
    setStatus(undefined)
    void run(() => request({ action: 'read', id }), result => adopt(checkedDraft(result, id)))
  }

  function create(document, recovering = false) {
    if (!cwd || lock.current || (shared?.getSnapshot().dirty && !recovering)) return
    autoSelected.current = true
    setPendingDelete(undefined)
    setStatus(undefined)
    const title = nextDraftTitle(document.title, catalog)
    void run(() => request({ action: 'create', document: { ...document, title } }), result => {
      adopt(result)
      void refreshList()
    })
  }

  function importLegacy() {
    if (!cwd || lock.current || shared?.getSnapshot().dirty || !legacy.document) return
    autoSelected.current = true
    setPendingDelete(undefined)
    setStatus(undefined)
    void run(() => request({ action: 'import', importKey: sessionId, document: legacy.document }), result => {
      const next = checkedDraft(result)
      const marked = markLegacyCanvasImported(browserStorage, sessionId, legacy.raw)
      setLegacy(marked ? {} : { ...legacy, imported: true })
      adopt(next)
      void refreshList()
      setNotice({ text: t('sharedImported') })
    })
  }

  function mayDeleteDraft(item) {
    const snapshot = shared?.getSnapshot()
    return Boolean(cwd && !lock.current && !snapshot?.dirty && (snapshot?.id === item.id
      ? !snapshot.deleted && !snapshot.round : !item.round))
  }

  function askDelete(item) {
    if (!mayDeleteDraft(item)) return
    const snapshot = shared?.getSnapshot()
    setPendingDelete(snapshot?.id === item.id
      ? { id: item.id, revision: snapshot.revision, title: snapshot.document.title } : item)
  }

  function deleteDraft() {
    const requested = pendingDelete
    if (!requested || !mayDeleteDraft(requested)) return
    setPendingDelete(undefined)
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
      if (shared?.getSnapshot().id === id) {
        setShared(undefined)
        setStatus(undefined)
        autoSelected.current = false
      }
      setNotice({ text: t('sharedDeletedNotice') })
    })
  }

  function referenceDraft({ id, title, page }) {
    const snapshot = shared?.getSnapshot()
    if (lock.current || !tab.visible || tab.signal.aborted || !isActive(sessionId) || !cwd
      || (snapshot?.dirty && !snapshot.round)) return
    const mention = formatDraftReference({ id, title, page })
    if (!mention) return
    const inserted = prepareChatInsertion(inputActions, phase)?.(mention)
    const feedback = page
      ? (inserted ? 'sharedPageInserted' : 'sharedPageReferenceCopy')
      : (inserted ? 'sharedInserted' : 'sharedReferenceCopy')
    setStatus({ kind: 'ok', text: t(feedback), mention })
  }

  function reload() {
    void refreshList(tab.signal, true)
    if (shared) void shared.refresh()
  }

  function updateDraft(action, viewedPageId) {
    const snapshot = shared?.getSnapshot()
    if (!cwd || !snapshot || snapshot.archived || snapshot.deleted || (snapshot.dirty && !snapshot.failure)) return
    const { id, revision, round } = snapshot
    if (action === 'apply' && (round?.status !== 'pending' || round.pageId !== viewedPageId)) return
    if (action === 'withdraw' && !round) return
    if (action === 'undo' && (round || snapshot.dirty || !snapshot.canUndo)) return
    void run(async () => {
      const result = await request({ action, id, revision, ...(round ? { roundId: round.id } : {}) })
      if (result?.code === 'conflict') {
        await shared.refresh()
        throw new Error(t(action === 'undo' ? 'sharedUndoConflict' : 'sharedRoundConflict'))
      }
      const next = checkedDraft(result, id)
      if (snapshot.dirty) await shared.refresh()
      return next
    }, result => {
      if (!snapshot.dirty) adopt(result)
      if (action !== 'undo') setNotice({ text: t(action === 'apply' ? 'sharedRoundApplied' : 'sharedRoundWithdrawn') })
    })
  }

  const draftOptions = draftOptionLabels(catalog, t('title'))
  const dropdown = h('div', { className: 'ap-editor__collab' },
    catalog.length ? h('ul', { className: 'ap-editor__draft-list', 'aria-label': t('sharedLabel') },
      catalog.map((item, index) => {
        const markers = [item.archived && t('sharedArchived'), item.round && t(item.round.status === 'pending' ? 'sharedRoundPending' : 'sharedRoundEditing')]
        const title = [draftOptions[index], ...markers].filter(Boolean).join(' · ')
        const active = item.id === current?.id && !current.deleted
        return h('li', { key: item.id, className: 'ap-editor__draft-row' },
          h('button', { type: 'button', className: 'ap-editor__draft-open', title, 'aria-current': active || undefined,
            'data-ap-close-dropdown': 'focus', disabled: controlsLocked || !cwd, onClick: () => choose(item.id) }, title),
          h('button', { type: 'button', className: 'ap-editor__compact', title: t('sharedReference'),
            'aria-label': `${t('sharedReference')} ${title}`, 'data-ap-close-dropdown': 'focus', disabled: referenceBlocked || !cwd,
            onClick: () => referenceDraft(item) }, '@'),
          h('button', { type: 'button', className: 'ap-editor__compact ap-editor__danger', title: t('sharedDelete'),
            'aria-label': `${t('sharedDelete')} ${title}`, 'data-ap-close-dropdown': 'close',
            disabled: !mayDeleteDraft(item), onClick: () => askDelete(item) }, '×'))
      })) : undefined,
    h('div', { className: 'ap-editor__row' },
      button('sharedRefresh', reload, busy || saving || !cwd),
      current?.canUndo && !readOnly && button('sharedUndo', () => updateDraft('undo'), controlsLocked)))

  const roundBlocked = busy || saving || Boolean(current?.dirty && !current.failure)
  const roundPage = current?.document.pages.find(page => page.id === current.round?.pageId)
  function messages(viewedPageId, reviewPage) {
    return h(React.Fragment, null,
    !current && h('p', null, t(!cwd ? 'noWorkspace' : !listed && !catalog.length ? 'sharedLoading' : 'sharedEmpty')),
    legacy.document && !legacy.imported && button('sharedImport', importLegacy, controlsLocked || !cwd),
    legacy.warning && h('p', { role: 'status', className: 'ap-editor__warning' }, t(legacy.warning)),
    current?.round && h('div', { className: 'ap-editor__round' },
      h('p', { role: 'status' }, t(current.round.status === 'pending' ? 'sharedRoundPending' : 'sharedRoundEditing'),
        roundPage?.name && h('span', null, ` · ${roundPage.name}`)),
      h('div', { className: 'ap-editor__row' },
        reviewPage && viewedPageId !== current.round.pageId && button('sharedRoundReview', () => reviewPage(current.round.pageId)),
        current.round.status === 'pending' && button('sharedRoundApply', () => updateDraft('apply', viewedPageId),
          roundBlocked || viewedPageId !== current.round.pageId),
        button('sharedRoundWithdraw', () => updateDraft('withdraw'), roundBlocked))),
    current?.deleted && h('p', { role: 'status' }, t('sharedDeletedRemote')),
    current?.archived && h('p', { role: 'status' }, t('sharedArchivedRemote')),
    current?.dirty && !current.failure && h('small', { role: 'status' }, t('sharedSaving')),
    current?.failure && h('div', { role: 'alert', className: 'ap-editor__warning' },
      current.failure.kind === 'deleted' ? t('sharedDeletedPending') : current.failure.kind === 'conflict'
        ? t('sharedConflict') : `${t('sharedUnavailable')} ${current.failure.message}`,
      h('div', { className: 'ap-editor__row' },
        !current.archived && !current.deleted && !current.round && current.failure.kind === 'error'
          && button('sharedRetry', () => shared.retry(), busy || saving),
        button('sharedCopy', () => {
          const snapshot = shared.getSnapshot()
          create(snapshot.pendingDocument ?? snapshot.document, true)
        }, busy || saving || !cwd))),
    pendingDelete && h('div', { className: 'ap-editor__confirm', role: 'group', 'aria-label': t('sharedDeleteConfirm') },
      h('strong', null, pendingDelete.title || t('title')),
      h('span', null, t('sharedDeleteConfirm')),
      h('div', { className: 'ap-editor__row' },
        h('button', { type: 'button', autoFocus: true, onClick: () => setPendingDelete(undefined) }, t('uiPrototype.editor.cancel')),
        h('button', { type: 'button', className: 'ap-editor__danger', disabled: !mayDeleteDraft(pendingDelete), onClick: deleteDraft }, t('sharedDeleteSubmit')))),
    notice && h('small', { role: notice.error ? 'alert' : 'status' }, notice.text))
  }

  const toolbar = {
    dropdown, messages,
    onNew: () => create(blankPrototype(t('title'), t('firstPage'))),
    newDisabled: controlsLocked || !cwd,
    onReference: current && !current.deleted ? () => referenceDraft({ id: current.id, title: current.document.title }) : undefined,
    referenceDisabled: referenceBlocked || !cwd || !current || current.deleted,
    onDelete: current ? () => askDelete(current) : undefined,
    deleteDisabled: !current || !mayDeleteDraft(current),
    dropdownDisabled: !cwd,
    dropdownAttention: Boolean(current?.failure || notice?.error),
  }
  if (!current) return h(EmptyWorkspace, { t, toolbar, status })

  return h(Editor, {
    key: current.id,
    t, document: current.document,
    remoteEdit: current.remoteEdit, initialPageId: current.round?.pageId,
    commit: next => {
      const snapshot = shared.getSnapshot()
      return !lock.current && !snapshot.archived && !snapshot.deleted && !snapshot.round && !snapshot.failure && shared.commit(next)
    },
    publishing: saving, publishDisabled, status, publish, toolbar, readOnly: readOnly || busy || saving,
    onReferencePage: !current.deleted && cwd ? page => referenceDraft({ id: current.id, title: current.document.title, page }) : undefined,
    referenceDisabled: referenceBlocked,
    setInteracting: shared.setInteracting,
  })
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-prototype: dictionary')
  const t = ctx.locale.bind(NS)
  const face = {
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
