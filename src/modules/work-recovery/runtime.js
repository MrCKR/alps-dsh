import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { capture, eligible, resumeOne } from './sessions.js'
import { validId } from './storage.js'

const instance = `${process.pid}-${Math.floor(performance.timeOrigin)}`
const ttl = 180000
const publicRow = ({ id, title, parentId, kind, state, reason }) => ({ id, title, parentId, kind, state, reason })

export function createRecoveryBridge() {
  let links, owner
  return {
    attach(value) { links = value; return () => { if (links === value) links = undefined } },
    connect(value) { owner = value; return () => { if (owner === value) owner = undefined } },
    get links() { return links },
    isPreparing: () => false,
    changed() { owner?.changed() },
  }
}

export function createRuntime({ ctx, files, bridge, config, boot = instance, now = Date.now, collect = capture, dispatch = resumeOne }) {
  const life = new AbortController()
  const signal = life.signal
  let phase = 'live'
  let record, timer, inFlight
  let queue = Promise.resolve()
  let dirty = false
  let hadCheckpoint = false
  const warn = error => ctx.logger?.warn?.(`Work recovery: ${error.message}`)
  function serialize(fn) {
    const next = queue.then(() => { signal.throwIfAborted(); return fn() })
    queue = next.catch(() => {})
    return next
  }
  const summary = () => ({ phase, ticket: record.ticket, automatic: Boolean(record.automatic), items: record.items.map(publicRow) })
  async function checkpoint() {
    if (broken || !['live', 'done'].includes(phase)) return
    const snapshot = await collect(ctx, bridge.links, config(), signal)
    signal.throwIfAborted()
    if (snapshot.items.length) {
      await files.write('checkpoint', { ...snapshot, time: now(), ticket: randomUUID(), boot, automatic: false })
      hadCheckpoint = true
    } else if (hadCheckpoint) {
      await files.remove('checkpoint')
      hadCheckpoint = false
    }
  }
  function changed() {
    if (signal.aborted || dirty) return
    dirty = true
    timer = setTimeout(() => {
      dirty = false
      void serialize(checkpoint).catch(warn)
    }, 750)
    timer.unref?.()
  }
  async function dismiss() {
    const wasReview = phase === 'review'
    phase = 'live'
    record = undefined
    if (wasReview) {
      await files.remove('restart')
      await files.remove('checkpoint')
      hadCheckpoint = false
      changed()
    }
  }
  function selection(ids, items) {
    const allowed = new Set(items.filter(eligible).map(item => item.id))
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !validId(id) || !allowed.has(id))) throw new Error('Invalid recovery selection')
    return new Set(ids)
  }
  async function run(selected) {
    const links = bridge.links
    const groups = [[], [], []]
    for (const item of record.items) {
      if (!eligible(item)) continue
      if (!selected.has(item.id)) { Object.assign(item, { state: 'skipped', reason: '未选择恢复' }); continue }
      groups[item.kind === 'subagent' ? 0 : item.state === 'waiting' ? 2 : 1].push(item)
    }
    // A process interrupted during dispatch must never auto-submit the same work again.
    // Persist the claim BEFORE either the ordinary prompt or native subagent send.
    const saveProgress = () => files.write('checkpoint', { ...record, boot, automatic: false, claimed: true })
    await saveProgress()
    await files.remove('restart')
    if (record.collaboration && links && config().links) links.restore(record.collaboration)
    async function worker(items) {
      while (items.length) {
        signal.throwIfAborted()
        const item = items.shift()
        if (!item) return
        const original = { ...item }
        Object.assign(item, { state: 'uncertain', reason: '恢复请求正在处理，请先核实结果' })
        await saveProgress()
        signal.throwIfAborted()
        try {
          const result = await dispatch(ctx, original, config().links ? links : undefined, record.ticket, config(), signal)
          Object.assign(item, result)
        } catch (error) {
          if (signal.aborted) return
          Object.assign(item, { state: 'failed', reason: '恢复未确认，请打开原会话检查' })
          warn(error)
        }
        await saveProgress()
      }
    }
    for (const items of groups) await Promise.all(Array.from({ length: Math.min(3, items.length) }, () => worker(items)))
    signal.throwIfAborted()
    await files.remove('checkpoint')
    hadCheckpoint = false
    phase = 'done'
    changed()
  }
  function launch(ids) {
    const selected = selection(ids, record.items)
    phase = 'restoring'
    inFlight = run(selected).catch(error => {
      if (signal.aborted) return
      warn(error)
      phase = 'review'
      record.automatic = false
    })
    return summary()
  }
  async function bootRun() {
    const plan = await files.read('restart')
    const saved = plan ?? await files.read('checkpoint')
    signal.throwIfAborted()
    hadCheckpoint = Boolean(saved)
    if (!saved || saved.boot === boot) return
    record = saved
    const elapsed = now() - record.time
    const eligibleIds = record.items.filter(eligible).map(item => item.id)
    if (!record.claimed && config().auto !== false && elapsed >= 0 && elapsed < ttl && eligibleIds.length) {
      record.automatic = true
      launch(eligibleIds)
      return
    }
    record.automatic = false
    phase = 'review'
  }
  const ready = serialize(bootRun)
  let broken = false
  ready.catch(error => { broken = true; warn(error) })
  const disconnect = bridge.connect({ changed })
  const interval = setInterval(() => { if (!broken) changed() }, 15000)
  interval.unref?.()
  return {
    ready, changed,
    handle(input) {
      return serialize(async () => {
        await ready
        if (input.action === 'status') return phase === 'live' ? { phase: 'live', items: [] } : summary()
        if (!record || input.ticket !== record.ticket) throw new Error('Invalid recovery ticket')
        if (phase === 'review' && input.action === 'resume') {
          const ids = input.ids ?? record.items.filter(eligible).map(item => item.id)
          if (!ids.length) throw new Error('No eligible tasks to resume')
          return launch(ids)
        }
        if (['done', 'review'].includes(phase) && input.action === 'discard') {
          await dismiss()
          return { phase: 'live', items: [] }
        }
        throw new Error('Recovery state changed')
      })
    },
    save: () => serialize(checkpoint),
    settled: async () => { await queue; await inFlight },
    async dispose() {
      life.abort()
      clearInterval(interval)
      clearTimeout(timer)
      disconnect()
      await queue
      await inFlight
      await files.flush()
    },
  }
}
