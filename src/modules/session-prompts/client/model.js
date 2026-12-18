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

// A controller owns exactly one mounted session. Never take a session id from an editable draft.
export function createPanelModel(sessionId, request = post) {
  let state = { data: null, draft: null, busy: null, error: null }
  let active = null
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

  async function run(action, fields = {}) {
    if (!mounted || active || (action !== 'get' && !state.data)) return
    const { data, draft } = state
    const controller = new AbortController()
    active = controller
    const write = action !== 'get' && action !== 'suggest'
    const body = { ...fields, sessionId, action }
    if (write) body.revision = data.revision
    publish({ busy: action, error: null })
    try {
      const result = await request(body, controller.signal)
      if (controller.signal.aborted) return
      if (action === 'suggest') publish({ draft: { ...draft, suggestion: result.text } })
      else if (action === 'saveRule') publish({ data: result, draft: null })
      else {
        // Global favorites are copied into the draft. Removing a favorite never removes the copy.
        const invalid = draft?.favoriteId && !result.favorites.some(f => f.id === draft.favoriteId)
        const previous = data?.rules.find(r => r.id === draft?.id)
        const current = result.rules.find(r => r.id === draft?.id)
        const changed = previous && (previous.text !== current?.text || previous.position !== current?.position)
        publish({ data: result, draft: draft && { ...draft, favoriteId: invalid ? '' : draft.favoriteId,
          id: changed ? undefined : draft.id }, error: changed ? { key: 'copyConflict' } : null })
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (write && error.status === 409) {
        // A stale mutation must not be replayed against the new revision. Preserve the user's text.
        try {
          const fresh = await request({ sessionId, action: 'get' }, controller.signal)
          if (controller.signal.aborted) return
          const current = fresh.rules.find(r => r.id === draft?.id)
          const previous = data.rules.find(r => r.id === draft?.id)
          const changed = previous && (previous.text !== current?.text || previous.position !== current?.position)
          publish({
            data: fresh,
            draft: draft && { ...draft, favoriteId: '', id: changed ? undefined : draft.id },
            error: { key: changed ? 'copyConflict' : 'conflict' },
          })
        } catch {
          if (!controller.signal.aborted) publish({ error: { key: 'failed' } })
        }
      } else publish({ error: { key: 'failed', detail: error.message } })
    } finally {
      if (active === controller) {
        active = null
        publish({ busy: null })
      }
    }
  }

  return {
    snapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    mount() {
      mounted = true
      void run('get')
      return () => { mounted = false; abort() }
    },
    reload: () => run('get'),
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
    deleteRule: id => run('deleteRule', { id }),
    deleteFavorite: id => run('deleteFavorite', { id }),
  }
}
