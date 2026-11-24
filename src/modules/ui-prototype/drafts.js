import { normalizePrototype } from './model.js'

const PREFIX = 'alps-dsh.ui-prototype.v1.'

export function createDraftStore(storage, sessionId, initial) {
  const key = PREFIX + sessionId
  const listeners = new Set()
  let snapshot = { document: initial, warning: undefined }
  try {
    const raw = storage()?.getItem(key)
    if (raw !== undefined && raw !== null) snapshot = { document: normalizePrototype(JSON.parse(raw)), warning: undefined }
  } catch {
    snapshot = { document: initial, warning: 'draftLoadFailed' }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    commit(next) {
      const document = normalizePrototype(next)
      let warning
      try {
        const backend = storage()
        if (!backend) throw new Error('Browser storage unavailable')
        backend.setItem(key, JSON.stringify(document))
      } catch {
        warning = 'draftSaveFailed'
      }
      snapshot = { document, warning }
      for (const notify of listeners) notify()
    },
  }
}
