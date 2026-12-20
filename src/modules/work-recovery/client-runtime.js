const phases = ['live', 'review', 'restoring', 'done']
const states = ['running', 'waiting', 'pending', 'uncertain', 'resumed', 'skipped', 'failed']
const validId = id => typeof id === 'string' && id.trim().length > 0
export const selectable = item => item.state === 'running' || item.state === 'waiting'

export async function requestRecovery(body, signal, send = globalThis.fetch) {
  const response = await send('/api/alps-dsh/work-recovery', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
  return response.json()
}

function validate(result) {
  const ids = new Set()
  if (!phases.includes(result?.phase) || !Array.isArray(result.items) || result.error) throw new Error('Invalid recovery state')
  for (const item of result.items) {
    if (!validId(item?.id) || ids.has(item.id) || !states.includes(item.state) || !['session', 'child', 'subagent'].includes(item.kind)) {
      throw new Error('Invalid recovery item')
    }
    ids.add(item.id)
  }
  return result
}

export function orderedRows(items) {
  const ids = new Set(items.map(item => item.id))
  const children = new Map()
  for (const item of items) {
    const parent = ids.has(item.parentId) ? item.parentId : null
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(item)
  }
  const result = []
  const seen = new Set()
  function add(item, level) {
    if (seen.has(item.id)) return
    seen.add(item.id)
    result.push({ item, level })
    if (level < 8) for (const child of children.get(item.id) ?? []) add(child, level + 1)
  }
  for (const item of children.get(null) ?? []) add(item, 0)
  for (const item of items) add(item, 0)
  return result
}

export function sessionTarget(id, items, list) {
  const item = items.find(row => row.id === id)
  const summary = list?.byId?.[id]
  if (item?.kind !== 'subagent' && summary?.origin !== 'subagent') return id
  const parentSessionId = item?.parentId ?? summary?.parentSessionId
  if (!parentSessionId) return undefined
  const child = list?.projectionsBySession?.[parentSessionId]?.values?.subagentCatalog?.find(entry => entry.id === id)
  const mode = ['one-shot', 'continuable'].includes(child?.mode) ? child.mode : 'unknown'
  return { kind: 'subagent', parentSessionId, childSessionId: id, mode }
}

/** Host owns recovery decisions. Client surfaces a lightweight toast and optional read-only details. */
export function createRecoveryClient({ request = requestRecovery, navigate, later = setTimeout, clear = clearTimeout }) {
  const listeners = new Set()
  let model = { open: false, notice: false, data: null, busy: '', error: '' }
  let stopped = false
  let timer
  let failureCount = 0
  let controller
  let activeRequestId = 0
  let pendingRefresh = false
  const seen = new Set()
  function set(patch) {
    if (stopped) return
    model = { ...model, ...patch }
    for (const listener of listeners) listener()
  }
  function abortStatus() {
    if (model.busy !== 'status') return
    activeRequestId++
    controller?.abort()
    controller = undefined
    set({ busy: '' })
  }
  function schedule(delay) {
    clear(timer)
    timer = undefined
    if (stopped) return
    if (pendingRefresh) {
      pendingRefresh = false
      timer = later(() => void status(), 50)
      return
    }
    const next = delay ?? (model.data?.phase === 'restoring' ? 1500 : 0)
    if (next) timer = later(() => void status(), next)
  }
  function apply(data, action) {
    const key = `${data.phase}/${data.ticket ?? ''}`
    const fresh = data.phase !== 'live' && !seen.has(key)
    if (data.phase !== 'live') seen.add(key)
    const open = model.open && data.phase !== 'live' && action !== 'discard'
    const notice = !open && data.phase !== 'live' && (fresh || model.notice)
    set({ data, open, notice, error: '' })
  }
  async function perform(action) {
    if (stopped) return
    const data = model.data
    const body = { action }
    if (action !== 'status') {
      if (model.busy && model.busy !== 'status') return
      if (!validId(data?.ticket)) return
      const allowed = { review: ['resume', 'discard'], done: ['discard'] }
      if (!allowed[data.phase]?.includes(action)) return
      if (action === 'resume' && !data.items.some(selectable)) return
      body.ticket = data.ticket
      if (model.busy === 'status') abortStatus()
      failureCount = 0
    } else if (model.busy) {
      return
    }
    clear(timer)
    timer = undefined
    const requestId = ++activeRequestId
    const currentController = new AbortController()
    controller = currentController
    const signal = currentController.signal
    const deadline = later(() => currentController.abort(), 20000)
    set({ busy: action })
    let retry
    try {
      const value = validate(await request(body, signal))
      if (stopped || signal.aborted || requestId !== activeRequestId) throw new Error('Interrupted request')
      failureCount = 0
      apply(value, action)
    } catch (error) {
      if (stopped || requestId !== activeRequestId) return
      const conflict = error?.status === 409 || /\b409\b/.test(String(error?.message ?? ''))
      if (action === 'resume') {
        set({ error: 'failed', notice: !model.open && model.data?.phase !== 'live' })
      }
      if (conflict) {
        failureCount = 0
        retry = 50
      } else if (++failureCount <= 6) {
        retry = Math.min(10000, 1500 * 2 ** (failureCount - 1))
      }
    } finally {
      clear(deadline)
      if (requestId === activeRequestId) {
        controller = undefined
        set({ busy: '' })
        schedule(retry)
      }
    }
  }
  const status = () => perform('status')
  return {
    getSnapshot: () => model,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    start: status,
    status,
    reset() {
      if (stopped) return
      failureCount = 0
      if (model.busy === 'status') {
        abortStatus()
        return perform('status')
      }
      if (model.busy) {
        pendingRefresh = true
        return
      }
      return perform('status')
    },
    resume: () => perform('resume'),
    dismiss() {
      if (stopped || (model.busy && model.busy !== 'status')) return
      const phase = model.data?.phase
      const shouldDiscard = (phase === 'review' || phase === 'done') && validId(model.data?.ticket)
      set({ open: false, notice: false, error: '' })
      if (shouldDiscard) return perform('discard')
    },
    open() {
      if (stopped || !model.data || model.data.phase === 'live') return
      set({ open: true, notice: false })
    },
    close() {
      if (stopped) return
      set({ open: false, notice: Boolean(model.data && model.data.phase !== 'live'), error: '' })
    },
    jump(id) {
      if (stopped || !validId(id) || !model.data) return
      try {
        navigate(id, model.data.items)
        set({ open: false, notice: model.data.phase !== 'live', error: '' })
      } catch { set({ error: 'navigationError', notice: !model.open }) }
    },
    dispose() {
      stopped = true
      clear(timer)
      controller?.abort()
      listeners.clear()
    },
  }
}
