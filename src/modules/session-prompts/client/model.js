import { route, MAX_TEXT } from '../contract.js'

async function post(body, signal) {
  const response = await fetch(route.slice(1), {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(result?.error), { status: response.status })
  if (body.action === 'suggest') {
    if (typeof result?.text !== 'string' || !result.text.trim() || result.text.length > MAX_TEXT) throw Error()
  } else if (typeof result?.revision !== 'string' || !Array.isArray(result.rules) || !Array.isArray(result.favorites)) {
    throw Error()
  }
  return result
}

// One active controller per session, shared by its panel and any mounted tool receipts.
// References are acquired in effects, never while React is rendering an abandoned view.
export function createModelPool(request = post) {
  const sessions = new Map()
  return {
    acquire(sessionId) {
      let item = sessions.get(sessionId)
      if (!item) {
        const model = createPanelModel(sessionId, request)
        item = { model, refs: 0, dispose: model.mount() }
        sessions.set(sessionId, item)
      }
      item.refs++
      return { model: item.model, release() {
        if (--item.refs === 0 && sessions.get(sessionId) === item) {
          sessions.delete(sessionId)
          item.dispose()
        }
      } }
    },
    dispose() {
      for (const item of sessions.values()) item.dispose()
      sessions.clear()
    },
  }
}

// Never take a session id from an editable draft.
export function createPanelModel(sessionId, request = post) {
  let state = { data: null, draft: null, busy: null, error: null }
  let active = null
  let reading = null
  let needsRefresh = false
  let lastSeq = -1
  let mounted = false
  const listeners = new Set()
  function publish(patch) {
    state = { ...state, ...patch }
    for (const notify of listeners) notify()
  }

  function edit(patch) {
    if (!state.draft || state.busy) return
    if (state.draft.suggestion && patch.suggestion !== '') return
    publish({ draft: { ...state.draft, suggestion: '', ...patch }, error: null })
  }

  function abort() {
    active?.abort()
    active = null
  }

  function reconcile(data, conflict = false) {
    const { draft } = state
    const previous = state.data?.rules.find(rule => rule.id === draft?.id)
    const current = data.rules.find(rule => rule.id === draft?.id)
    const changed = previous && (previous.text !== current?.text || previous.position !== current?.position
      || previous.author !== current?.author)
    // A favorite is copied into a draft. Dropping the favorite doesn't drop the user's text.
    const keep = data.favorites.some(f => f.id === draft?.favoriteId)
    publish({ data, draft: draft && { ...draft, id: changed ? undefined : draft.id,
      favoriteId: keep ? draft.favoriteId : '' },
      error: changed ? { key: 'copyConflict' } : conflict ? { key: 'conflict' } : state.error })
  }

  // Tool completions can race with typing or an AI suggestion. Read without disabling
  // the editor, coalesce bursts and reconcile against the latest draft at completion.
  async function refresh() {
    if (!mounted || !needsRefresh || reading || (active && state.busy !== 'suggest')) return
    const controller = new AbortController()
    reading = controller
    needsRefresh = false
    try {
      const result = await request({ sessionId, action: 'get' }, controller.signal)
      if (!controller.signal.aborted && result.revision !== state.data?.revision) reconcile(result)
    } catch {
      if (!controller.signal.aborted) publish({ error: { key: 'failed' } })
    } finally {
      if (controller === reading) {
        reading = null
        void refresh()
      }
    }
  }

  async function run(action, fields = {}) {
    if (!mounted || active || (action !== 'get' && !state.data)) return
    const { data } = state
    if (action !== 'suggest' && reading) {
      reading.abort()
      reading = null
      needsRefresh = true
    }
    const controller = new AbortController()
    active = controller
    const write = action !== 'get' && action !== 'suggest'
    const body = { ...fields, sessionId, action }
    if (write) body.revision = data.revision
    publish({ busy: action, error: null })
    try {
      const result = await request(body, controller.signal)
      if (controller.signal.aborted) return
      if (action === 'suggest') publish({ draft: { ...state.draft, suggestion: result.text } })
      else if (action === 'saveRule') publish({ data: result, draft: null })
      else reconcile(result)
    } catch (error) {
      if (controller.signal.aborted) return
      if (write && error.status === 409) {
        // A stale mutation must not be replayed against the new revision. Preserve the user's text.
        try {
          const fresh = await request({ sessionId, action: 'get' }, controller.signal)
          if (controller.signal.aborted) return
          reconcile(fresh, true)
        } catch {
          if (!controller.signal.aborted) publish({ error: { key: 'failed' } })
        }
      } else publish({ error: { key: 'failed', detail: error.message } })
    } finally {
      if (active === controller) {
        active = null
        publish({ busy: null })
        void refresh()
      }
    }
  }

  return {
    snapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    mount() {
      mounted = true
      void run('get')
      return () => { mounted = false; abort(); reading?.abort(); reading = null }
    },
    reload: () => run('get'),
    toolChanged(seq) {
      if (!Number.isSafeInteger(seq) || seq <= lastSeq) return
      lastSeq = seq
      needsRefresh = true
      return refresh()
    },
    open(rule) {
      if (state.busy || !state.data) return
      publish({ draft: {
        id: rule?.id, position: rule?.position ?? 'system', source: 'manual',
        manual: rule?.text ?? '', favorites: '', favoriteId: '', suggestion: '',
      }, error: null })
    },
    close() {
      if (!state.busy) publish({ draft: null, error: null })
    },
    edit,
    chooseSource(source) {
      if (state.busy || !state.draft || state.draft.suggestion || state.draft.source === source) return
      edit({ source })
      if (source === 'favorites') return run('get')
    },
    selectFavorite(id) {
      const favorite = state.data.favorites.find(f => f.id === id)
      edit({ favoriteId: favorite?.id ?? '', favorites: favorite?.text ?? '' })
    },
    cancelSuggestion() {
      if (state.busy === 'suggest') {
        abort()
        publish({ busy: null })
      } else edit({ suggestion: '' })
    },
    acceptSuggestion() {
      const { draft } = state
      if (draft?.suggestion) edit({ [draft.source]: draft.suggestion, suggestion: '' })
    },
    submit(action) {
      const { draft } = state
      if (!draft || draft.suggestion) return
      const text = draft[draft.source].trim()
      if (text.length > MAX_TEXT || (!text && action !== 'suggest')) return
      if (action === 'addFavorite') return run(action, { text })
      if (action === 'suggest') return run(action, { text, position: draft.position })
      if (action === 'saveRule') return run(action, { text, position: draft.position, ...(draft.id ? { id: draft.id } : {}) })
    },
    setMode: mode => run('setMode', { mode }),
    undo: id => id && state.data?.undo?.id === id ? run('undo', { id }) : undefined,
    deleteRule: (id, revision = state.data?.revision) =>
      revision === state.data?.revision ? run('deleteRule', { id }) : publish({ error: { key: 'conflict' } }),
    deleteFavorite: (id, revision = state.data?.revision) =>
      revision === state.data?.revision ? run('deleteFavorite', { id }) : publish({ error: { key: 'conflict' } }),
  }
}
