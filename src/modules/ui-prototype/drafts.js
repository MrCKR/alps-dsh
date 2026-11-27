import { DEFAULT_PAGE_ASPECT_RATIO, DEFAULT_PAGE_LAYOUT, normalizePrototype } from './model.js'

const PREFIX = 'alps-dsh.ui-prototype.v1.'
const IMPORT_PREFIX = 'alps-dsh.ui-prototype.imported.v1.'

export function readLegacyCanvas(storage, sessionId, defaultTitles, defaultPageNames) {
  try {
    const backend = storage()
    if (backend?.getItem(IMPORT_PREFIX + sessionId)) return {}
    const raw = backend?.getItem(PREFIX + sessionId)
    if (raw == null) return {}
    const document = normalizePrototype(JSON.parse(raw))
    const [page] = document.pages
    const { layout } = page
    const meaningful = document.pages.length > 1 || page.nodes.length > 0 || Boolean(
      (document.title.trim() && !defaultTitles.includes(document.title))
      || (page.name.trim() && !defaultPageNames.includes(page.name))
      || (page.aspectRatio && page.aspectRatio !== DEFAULT_PAGE_ASPECT_RATIO)
      || Object.keys(DEFAULT_PAGE_LAYOUT).some(key => DEFAULT_PAGE_LAYOUT[key] !== layout[key]),
    )
    return meaningful ? { document, raw } : {}
  } catch {
    return { warning: 'draftLoadFailed' }
  }
}

export function markLegacyCanvasImported(storage, sessionId, raw) {
  try {
    const backend = storage()
    if (!backend || backend.getItem(PREFIX + sessionId) !== raw) return false
    backend.setItem(IMPORT_PREFIX + sessionId, '1')
    return true
  } catch {
    return false
  }
}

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
