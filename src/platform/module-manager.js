import { isModuleEnabled } from '../shared/modules.js'

/**
 * Reconcile accepted settings with independent Cordis plugin fibers.
 * Disposal is serialized before reactivation, so a rapid off/on never creates
 * two copies of a slot, dictionary or session subscription.
 */
export function createModuleManager(ctx, preferences, definitions) {
  const active = new Map()
  let stopped = false
  let queued = Promise.resolve()
  let disposal
  const report = error => ctx.logger.error(error)

  async function reconcile() {
    if (stopped) return
    const snapshot = preferences.getSnapshot()
    if (snapshot?.status !== 'ready') return
    for (const definition of definitions) {
      if (stopped) return
      const enabled = isModuleEnabled(snapshot, definition)
      const fiber = active.get(definition.id)
      if (!enabled && fiber) {
        await fiber.dispose()
        active.delete(definition.id)
      } else if (enabled && !fiber) {
        const mounted = ctx.plugin(definition.plugin)
        active.set(definition.id, mounted)
        // Observe rejected startup without making shutdown wait on unavailable
        // optional services. The Cordis parent still owns the fiber lifetime.
        if (typeof mounted.then === 'function') {
          mounted.then(undefined, error => { report(error) })
        }
      }
    }
  }

  function changed() {
    if (stopped) return
    queued = queued.then(reconcile).catch(report)
  }
  const unsubscribe = preferences.subscribe(changed)
  changed()

  return {
    whenSettled: () => disposal ?? queued,
    dispose() {
      if (disposal) return disposal
      stopped = true
      unsubscribe()
      disposal = (async () => {
        await queued
        const results = await Promise.allSettled([...active.values()].map(fiber => fiber.dispose()))
        for (const result of results) if (result.status === 'rejected') report(result.reason)
        active.clear()
      })()
      return disposal
    },
  }
}
