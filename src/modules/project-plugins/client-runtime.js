const ROUTE = 'api/alps-dsh/project-plugins'
const PACKAGE_ID = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const MAX_SOURCE_LENGTH = 8 * 1024 * 1024
const MAX_CACHED_SOURCES = 32

export function clientModuleId(id) {
  return `alps-dsh/project-client/${id}`
}

function descriptorList(payload) {
  if (!['ready', 'unavailable'].includes(payload?.status) || !Array.isArray(payload.bundles)) {
    throw new Error('Invalid project plug-in list.')
  }
  if (payload.status !== 'unavailable' && (typeof payload.workspaceId !== 'string' || !payload.workspaceId)) {
    throw new Error('The Host did not identify the project plug-in workspace.')
  }
  const seen = new Set()
  const clients = []
  const bundles = payload.bundles.map(bundle => ({ ...bundle, enabled: bundle?.enabled !== false }))
  if (payload.status === 'ready') for (const { id: bundleId, revision: bundleRevision, enabled, client } of bundles) {
    if (client === undefined) continue
    if (typeof bundleId !== 'string' || !bundleId || typeof bundleRevision !== 'string' || !bundleRevision
      || typeof client?.id !== 'string' || !PACKAGE_ID.test(client.id)
      || typeof client.revision !== 'string' || !client.revision || client.platform !== 'web'
      || seen.has(client.id)) throw new Error('Invalid or duplicate project client declaration.')
    for (const field of ['inject', 'external']) {
      if (client[field] !== undefined && (!Array.isArray(client[field])
        || client[field].some(item => typeof item !== 'string' || !item))) {
        throw new Error(`Invalid project client ${field} declaration.`)
      }
    }
    seen.add(client.id)
    if (enabled) clients.push({ ...client, bundleId, bundleRevision })
  }
  return { ...payload, bundles, clients }
}

export function requestProjectClient(fetch, base, payload, signal) {
  return fetch(new URL(ROUTE, base), {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }).then(async response => {
    const data = await response.json().catch(() => undefined)
    if (!response.ok || data === undefined) {
      throw new Error(data?.message || data?.error || `Project plug-in request failed (${response.status}).`)
    }
    return data
  })
}

/** Capture the native CJS handoff before publishing it under an owned module id. */
export function captureClientFactory(source, expectedId, browserWindow) {
  if (typeof source !== 'string' || !source || source.length > MAX_SOURCE_LENGTH) {
    throw new Error(`Missing or oversized client bundle for ${expectedId}.`)
  }
  let factory
  let capturing = true
  const loader = {
    load(registration) {
      if (!capturing || factory || (registration?.id !== expectedId && registration?.id !== `${expectedId}/client`)
        || registration.chunk !== undefined || typeof registration.factory !== 'function') {
        throw new Error(`Unexpected native client registration for ${expectedId}.`)
      }
      factory = registration.factory
    },
  }
  let target
  target = new Proxy(browserWindow, {
    get(win, key) {
      if (key === '__ModuleLoader__' && capturing) return loader
      if (key === 'window' || key === 'self' || key === 'globalThis') return target
      return Reflect.get(win, key, win)
    },
    set(win, key, value) { return Reflect.set(win, key, value, win) },
  })
  try {
    // The Host resolves the captured session and confirms the requested revision.
    new Function('window', 'self', 'globalThis', source).call(target, target, target, target)
  } finally {
    capturing = false
  }
  if (!factory) throw new Error(`Client bundle ${expectedId} did not register a native factory.`)
  return factory
}

function nativePlugin(exports, name) {
  if (typeof exports?.apply === 'function') return exports
  if (typeof exports?.default === 'function' || typeof exports?.default?.apply === 'function') return exports.default
  if (typeof exports === 'function') return exports
  throw new Error(`Client bundle ${name} did not export a Cordis plug-in.`)
}

function orderedClients(clients, errors) {
  const byId = new Map(clients.map(client => [client.id, client]))
  const visiting = new Set()
  const available = new Map()
  const ordered = []
  function visit(client) {
    if (available.has(client.id)) return available.get(client.id)
    if (visiting.has(client.id)) {
      const cycle = [...visiting].slice([...visiting].indexOf(client.id))
      const message = `Project client dependency cycle: ${[...cycle, client.id].join(' -> ')}.`
      for (const id of cycle) {
        available.set(id, false)
        errors.push({ id, message })
      }
      return false
    }
    visiting.add(client.id)
    const unavailable = [...(client.inject ?? []), ...(client.external ?? [])].find(request => {
      const dependency = byId.get(request.replace(/\/client$/, ''))
      return dependency && !visit(dependency)
    })
    visiting.delete(client.id)
    if (available.has(client.id)) return false
    if (unavailable) {
      available.set(client.id, false)
      errors.push({ id: client.id, message: `Project client dependency ${unavailable} is unavailable.` })
      return false
    }
    available.set(client.id, true)
    ordered.push(client)
    return true
  }
  for (const client of clients) visit(client)
  return ordered
}

const errorMessage = error => String(error?.message ?? error)

/** Start cleanup synchronously and contain both throws and rejected promises. */
export function containCleanup(run, log) {
  const report = error => {
    try { log(error) } catch { /* A broken logger cannot interrupt teardown. */ }
  }
  try {
    return Promise.resolve(run()).catch(report)
  } catch (error) {
    report(error)
    return Promise.resolve()
  }
}

function removeStyles(document, id, log) {
  return Promise.all(Array.from(document?.querySelectorAll('style[data-plugin]') ?? [], element =>
    containCleanup(() => {
      if (element.getAttribute('data-plugin') === id) element.remove()
    }, log)))
}

function retainStyles(document, id, packageId, before) {
  for (const element of document?.querySelectorAll('style[data-plugin]') ?? []) {
    if (!before.has(element) && element.getAttribute('data-plugin') === packageId) {
      element.setAttribute('data-plugin', id)
    }
  }
}

function sleepAbortable(ms, signal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Own the page-local selection, source requests and serialized native fiber teardown. */
export function createProjectClientRuntime({ request, modules, browserWindow, mount, selected, logger, autoWatch = false }) {
  let snapshot = { status: 'unavailable' }
  let operation
  let queue = Promise.resolve()
  let disposed = false
  const listeners = new Set()
  const sourceCache = new Map()
  function sourceCacheKey(workspaceId, client) {
    return `${workspaceId}\0${client.bundleId}\0${client.bundleRevision}\0${client.id}\0${client.revision}`
  }
  function readCachedSource(key) {
    if (!sourceCache.has(key)) return undefined
    const value = sourceCache.get(key)
    sourceCache.delete(key)
    sourceCache.set(key, value)
    return value
  }
  function writeCachedSource(key, source) {
    if (typeof source !== 'string' || !source) return
    if (sourceCache.has(key)) sourceCache.delete(key)
    else if (sourceCache.size >= MAX_CACHED_SOURCES) sourceCache.delete(sourceCache.keys().next().value)
    sourceCache.set(key, source)
  }
  function publish(next) {
    snapshot = next
    for (const listener of listeners) void containCleanup(listener, logger)
  }
  const current = owner => !disposed && operation === owner && !owner.signal.aborted
    && selected.getSnapshot() === owner.sessionId
  function withdraw(record) {
    return record.withdrawal ??= containCleanup(() => record.lease?.withdraw(), logger)
  }
  async function disposeRecord(record) {
    if (record.disposed) return
    record.disposed = true
    await withdraw(record)
    await containCleanup(() => record.lease?.dispose(), logger)
    await containCleanup(() => removeStyles(browserWindow.document, record.id, logger), logger)
    await containCleanup(() => modules.invalidate(record.id), logger)
  }
  function subscribeEvent(owner, bundleId, event, listener) {
    const key = `${bundleId}\0${event}`
    let set = owner.listeners.get(key)
    if (!set) {
      set = new Set()
      owner.listeners.set(key, set)
    }
    set.add(listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      set.delete(listener)
      if (!set.size && owner.listeners.get(key) === set) owner.listeners.delete(key)
    }
  }
  function dispatchEvents(owner, events) {
    for (const item of events) {
      if (!item || typeof item.bundleId !== 'string' || typeof item.event !== 'string') continue
      for (const key of [`${item.bundleId}\0${item.event}`, `${item.bundleId}\0*`]) {
        const set = owner.listeners.get(key)
        if (!set) continue
        for (const fn of [...set]) {
          void containCleanup(() => fn(item.data, item.event), logger)
        }
      }
    }
  }
  function retire(owner) {
    if (!owner) return
    owner.controller.abort()
    owner.listeners?.clear()
    for (const record of owner.records) void withdraw(record)
    const cleanup = async () => {
      for (const record of [...owner.records].reverse()) await disposeRecord(record)
      owner.records.length = 0
    }
    queue = queue.then(cleanup)
  }
  function start(sessionId, action = 'list') {
    if (disposed || selected.getSnapshot() !== sessionId) return Promise.resolve()
    retire(operation)
    operation = undefined
    if (!sessionId) {
      publish({ status: 'unavailable' })
      return queue
    }
    const controller = new AbortController()
    const owner = { sessionId, controller, signal: controller.signal, records: [], listeners: new Map() }
    operation = owner
    const active = () => current(owner)
    publish({ status: 'loading', sessionId })
    return (async () => {
      const { signal } = owner
      const list = descriptorList(await request({ action, sessionId }, signal))
      if (!active()) return
      const errors = []
      const clients = orderedClients(list.clients, errors)
      const sources = await Promise.allSettled(clients.map(client => {
        const cacheKey = sourceCacheKey(list.workspaceId, client)
        if (action !== 'reload') {
          const cached = readCachedSource(cacheKey)
          if (cached !== undefined) return Promise.resolve({ source: cached })
        }
        return Promise.resolve().then(() => request({
          action: 'source', sessionId, bundleId: client.bundleId, revision: client.bundleRevision,
          clientId: client.id, clientRevision: client.revision,
        }, signal)).then(response => {
          writeCachedSource(cacheKey, response?.source)
          return response
        })
      }))
      if (!active()) return
      const requestedIds = new Map(list.clients.map(client => [client.id, clientModuleId(client.id)]))
      const valid = new Set()
      const result = async () => {
        if (!active()) return
        const sink = browserWindow.__ModuleLoader__
        const installIds = new Set(modules.manifest.modules.map(row => row.id))
        // Register each factory first, as the stock module system does before evaluation.
        for (const [index, client] of clients.entries()) {
          if (!active()) return
          const id = requestedIds.get(client.id)
          try {
            if (installIds.has(client.id) || installIds.has(id)) throw new Error('Client package id is already installed in the Profile.')
            if (sources[index].status === 'rejected') throw sources[index].reason
            const factory = captureClientFactory(sources[index].value?.source, client.id, browserWindow)
            if (!active()) return
            sink.load({ id, factory: require => {
              const map = request => {
                const projectId = requestedIds.get(request.replace(/\/client$/, ''))
                return projectId ?? request
              }
              const guardedRequire = request => require(map(request))
              guardedRequire.async = request => require.async(map(request))
              guardedRequire.asset = require.asset
              const document = browserWindow.document
              const before = new Set(document?.querySelectorAll('style[data-plugin]') ?? [])
              try {
                return factory(guardedRequire)
              } finally {
                retainStyles(document, id, client.id, before)
              }
            } })
            owner.records.push({ client, id })
            valid.add(client.id)
          } catch (error) {
            errors.push({ id: client.id, message: errorMessage(error) })
          }
        }
        for (const record of owner.records) {
          if (!active()) return
          const { client, id } = record
          try {
            for (const request of [...(client.inject ?? []), ...(client.external ?? [])]) {
              const dependency = request.replace(/\/client$/, '')
              if (requestedIds.has(dependency)) {
                if (!valid.has(dependency)) throw new Error(`Project client dependency ${request} is unavailable.`)
              } else if (installIds.has(dependency) || client.external?.includes(request)) {
                await modules.import(request)
              }
              if (!active()) return
            }
            const exports = await modules.import(id)
            if (!active()) return
            record.lease = mount(nativePlugin(exports, client.id), {
              active, sessionId, client, signal,
              onEvent: (event, fn) => subscribeEvent(owner, client.bundleId, event, fn),
            })
            await record.lease.ready
            if (!active()) return
          } catch (error) {
            valid.delete(client.id)
            await disposeRecord(record)
            errors.push({ id: client.id, message: errorMessage(error) })
          }
        }
        if (active()) {
          publish({ ...list, sessionId, errors })
          if (autoWatch && typeof list.stateRev === 'string') {
            void watchLoop(owner, sessionId, list.stateRev, list.eventSeq ?? 0)
          }
        }
      }
      const run = queue.then(result)
      queue = run.catch(() => {})
      await run
    })().catch(error => {
      if (active()) publish({ status: 'error', sessionId, message: errorMessage(error) })
    })
  }
  async function watchLoop(owner, sessionId, watchedRev, initialEventSeq = 0) {
    const active = () => current(owner)
    let eventSeq = typeof initialEventSeq === 'number' ? initialEventSeq : 0
    while (active()) {
      try {
        const update = await request({ action: 'watch', sessionId, since: watchedRev, eventSeq }, owner.signal)
        if (!active()) return
        if (Array.isArray(update?.events) && update.events.length) {
          eventSeq = typeof update.eventSeq === 'number'
            ? update.eventSeq
            : Math.max(eventSeq, ...update.events.map(item => item?.seq ?? 0))
          if (!update.changed || update.stateRev === watchedRev) {
            dispatchEvents(owner, update.events)
          }
        } else if (typeof update?.eventSeq === 'number' && update.eventSeq > eventSeq) {
          eventSeq = update.eventSeq
        }
        if (update?.changed && update.stateRev !== watchedRev) {
          void start(sessionId, 'list')
          return
        }
      } catch {
        if (!active()) return
        await sleepAbortable(1500, owner.signal)
      }
    }
  }
  function syncSelection() {
    const sessionId = selected.getSnapshot()
    if (sessionId !== operation?.sessionId) void start(sessionId)
  }
  const unsubscribe = selected.subscribe(syncSelection)
  syncSelection()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    refresh(observed) {
      if (snapshot === observed) return start(observed.sessionId, 'reload')
    },
    async toggle(bundleId, enabled) {
      const sessionId = selected.getSnapshot()
      if (!sessionId || disposed) return
      await request({ action: 'toggle', sessionId, bundleId, enabled: Boolean(enabled) })
      if (!disposed && selected.getSnapshot() === sessionId) {
        return start(sessionId, 'list')
      }
    },
    dispose() {
      if (disposed) return queue
      disposed = true
      unsubscribe()
      retire(operation)
      operation = undefined
      listeners.clear()
      sourceCache.clear()
      return queue
    },
  }
}
