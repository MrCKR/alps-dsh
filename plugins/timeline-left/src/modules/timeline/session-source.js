import { EMPTY_MODEL, fold } from './records.js'

/**
 * Root-scoped observable of the current Session's folded timeline.
 * Subscribes to the authoritative current binding, then to that Session's
 * event window; a change publishes one new model reference.
 * @param ctx - client root context.
 * @returns the observable source and a history loader.
 */
function createTimelineSource(ctx) {
  let snapshot = EMPTY_MODEL
  const listeners = new Set()
  let binding
  let sessionId
  let stopEvents
  let stopSession
  let cacheKey = ''
  let cached = EMPTY_MODEL

  const publish = (next) => {
    if (next === snapshot) return
    snapshot = next
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A subscriber failure must not stop the remaining readers.
      }
    }
  }

  const detach = () => {
    if (typeof stopEvents === 'function') stopEvents()
    if (typeof stopSession === 'function') stopSession()
    stopEvents = undefined
    stopSession = undefined
    binding = undefined
  }

  const recompute = () => {
    if (binding === undefined) {
      publish(EMPTY_MODEL)
      return
    }
    const window = binding.eventSource.getSnapshot()
    const session = binding.session.getSnapshot()
    const key = [
      sessionId,
      window === undefined ? 'none' : window.revision,
      window === undefined ? 0 : window.entries.length,
      session === undefined ? 'none' : session.running,
    ].join('|')
    if (key === cacheKey) {
      publish(cached)
      return
    }
    cacheKey = key
    cached = window === undefined ? EMPTY_MODEL : fold(sessionId, window, session)
    publish(cached)
  }

  const attach = (nextId) => {
    detach()
    sessionId = nextId
    cacheKey = ''
    cached = EMPTY_MODEL
    if (nextId === undefined) {
      publish(EMPTY_MODEL)
      return
    }
    const next = ctx.sessions.binding(nextId)
    if (next === undefined) {
      // The main view retains the Session before its local generation
      // exists; the list source retries the binding when that lands.
      publish(EMPTY_MODEL)
      return
    }
    binding = next
    stopEvents = next.eventSource.subscribe(recompute)
    stopSession = next.session.subscribe(recompute)
    recompute()
  }

  const sync = () => {
    const current = ctx.uiSession.adapter.current.getSnapshot()
    const nextId = current !== undefined && current !== null && current.key !== undefined ? current.key : undefined
    const currentBinding = nextId === undefined ? undefined : ctx.sessions.binding(nextId)
    if (nextId === sessionId && binding === currentBinding) {
      recompute()
      return
    }
    attach(nextId)
  }

  const stopCurrent = ctx.uiSession.adapter.current.subscribe(sync)
  const stopList = ctx.sessions.list.subscribe(() => {
    if (sessionId !== undefined && binding === undefined) attach(sessionId)
  })
  sync()

  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    loadOlder: () => (binding === undefined ? Promise.resolve() : binding.session.loadOlder()),
    dispose: () => {
      stopCurrent()
      stopList()
      detach()
      listeners.clear()
    },
  }
}

export { createTimelineSource }
