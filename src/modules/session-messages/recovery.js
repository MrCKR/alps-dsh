import { createHash } from 'node:crypto'
import { messageId } from './send-message.js'

const validSession = id => typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,128}$/.test(id)
const validTask = id => typeof id === 'string' && /^my-dsh-message-[0-9a-f]{64}$/.test(id)
const validTurn = value => Number.isSafeInteger(value) && value >= 0
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const terminal = new Set(['completed', 'failed', 'blocked', 'turn_ended', 'error', 'aborted', 'interrupted', 'max-tokens', 'forked'])
const limit = 512
const bounded = values => Array.isArray(values) ? values.slice(-limit) : []

// Never persist the task prompt. A digest lets a resumed sender recognize a
// repeated dispatch even if the model assigned the retried tool a new call ID.
export function intentOf(args) {
  return createHash('sha256').update(JSON.stringify(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')
}

function taskRecord(task) {
  const { id, source, target, status, done, notify, result, turn, intent } = task
  return { id, source, target, status, done, notify,
    ...(validTurn(turn) && { turn }), ...(validDigest(intent) && { intent }),
    ...(done && typeof result === 'string' && { result: result.slice(0, 4000) }) }
}

function restoredTask(row) {
  if (!validTask(row?.id) || !validSession(row.source) || !validSession(row.target) || row.source === row.target
    || typeof row.done !== 'boolean' || typeof row.notify !== 'boolean'
    || (row.done ? !terminal.has(row.status) : !['queued', 'running'].includes(row.status))) return
  const task = taskRecord(row)
  task.suspended = task.status === 'running'
  task.restored = !task.done
  task.holdReport = true
  task.delivery = Promise.resolve({ accepted: true, source_session_id: task.source, session_id: task.target, message_id: task.id, tracked: true })
  return task
}

function waitRecord(row, tasks) {
  if (!validSession(row?.source) || !Array.isArray(row.message_ids) || !row.message_ids.length || row.message_ids.length > 20
    || !row.message_ids.every(id => tasks.get(id)?.source === row.source)
    || !['all', 'any'].includes(row.condition) || !Number.isInteger(row.timeout_ms) || row.timeout_ms < 0 || row.timeout_ms > 60000) return
  return { source: row.source, message_ids: [...new Set(row.message_ids)], condition: row.condition, timeout_ms: row.timeout_ms }
}

export function createRecovery({ bridge, enabled, tasks, creations, parents }) {
  const waits = new Set()
  const suspendedWaits = new Map()
  const pending = new Map()
  const resumed = new Map()
  const preparing = id => Boolean(bridge?.isPreparing?.(id))
  const changed = () => bridge?.changed?.()
  const waitKey = wait => JSON.stringify([wait.source, wait.message_ids, wait.condition])
  let stopped = false

  function snapshot() {
    const savedWaits = new Map(suspendedWaits)
    for (const wait of waits) savedWaits.set(waitKey(wait), wait)
    const created = []
    for (const entry of creations.values()) {
      if (!entry.id) continue
      const { source, turn, id, callId, intent } = entry
      created.push({ source, turn, id, callId, intent, ready: Boolean(entry.ready) })
    }
    return { tasks: Array.from(tasks.values(), taskRecord), creations: created.slice(-limit),
      waits: [...savedWaits.values()].slice(-limit).map(wait => waitRecord(wait, tasks)).filter(Boolean) }
  }

  // A late or duplicate restore must not rewind any live dispatch or replace
  // promises already held by a caller. No prompts or model work start here.
  function restore(data) {
    if (stopped || !enabled()) return
    for (const row of bounded(data?.tasks)) {
      if (tasks.size >= limit) break
      const task = restoredTask(row)
      if (task && !tasks.has(task.id)) tasks.set(task.id, task)
    }
    for (const row of bounded(data?.creations)) {
      if (!validSession(row?.source) || !validSession(row.id) || row.source === row.id || !validTurn(row.turn)
        || typeof row.callId !== 'string' || !row.callId.length || row.callId.length > 512 || !validDigest(row.intent)) continue
      const { id, source, turn, callId, intent } = row
      const key = JSON.stringify([source, callId])
      if (creations.has(key)) continue
      const taskId = messageId(source, id, callId)
      const task = tasks.get(taskId)
      const ready = row.ready === true || Boolean(task)
      const receipt = task?.delivery ?? Promise.resolve({ accepted: false, source_session_id: source, session_id: id })
      creations.set(key, { id, source, turn, callId, intent, ready, restored: !ready || task?.restored === true, promise: receipt })
    }
    for (const row of bounded(data?.waits)) {
      const wait = waitRecord(row, tasks)
      if (wait) suspendedWaits.set(waitKey(wait), wait)
    }
  }

  function prepareResume(sessionId, requestId) {
    if (stopped || !enabled() || !validSession(sessionId) || typeof requestId !== 'string' || !requestId.trim()) return ''
    pending.set(sessionId, requestId)
    const lines = []
    const listed = new Set()
    for (const wait of suspendedWaits.values()) {
      if (wait.source !== sessionId || !waitRecord(wait, tasks)) continue
      const { message_ids, condition, timeout_ms } = wait
      lines.push(`Resume session_wait(${JSON.stringify({ message_ids, condition, timeout_ms })}).`)
      for (const id of message_ids) listed.add(id)
    }
    for (const task of tasks.values()) {
      if (task.target === sessionId && task.suspended && !task.done) {
        lines.push(`Continue the original task. Report once in this turn via session_send_message with session_id=${task.source}, reply_to=${task.id}, outcome=completed|failed|blocked and a short message.`)
      }
      if (task.source === sessionId && (task.restored || !task.done) && !listed.has(task.id)) {
        lines.push(`Already dispatched to ${task.target} (${task.status}). Check session_wait({"message_ids":["${task.id}"]}).`)
      }
    }
    for (const entry of creations.values()) {
      if (entry.restored && !entry.ready && entry.source === sessionId) lines.push(`Session ${entry.id} already exists. Verify delivery before proceeding.`)
    }
    return lines.length ? ['[Session collaboration recovery. Reuse existing sessions and task IDs. Do not repeat prior dispatches.]', ...lines].join('\n') : ''
  }

  function claim(sessionId, rpcId, turn) {
    if (!rpcId || pending.get(sessionId) !== rpcId) return
    pending.delete(sessionId)
    resumed.set(sessionId, turn)
    for (const task of tasks.values()) {
      if (task.source === sessionId) task.holdReport = false
      if (task.target !== sessionId || !task.suspended || task.done) continue
      task.turn = turn
      task.suspended = false
    }
    changed()
  }

  const detach = bridge?.attach?.({ snapshot, restore, prepareResume, parentOf: id => parents.get(id)?.source })
  function reset() {
    waits.clear()
    suspendedWaits.clear()
    pending.clear()
    resumed.clear()
  }
  return {
    claim, changed, preparing, reset,
    replay(entries, source, turn, intent) {
      if (resumed.get(source) !== turn) return
      for (const item of entries) {
        if (item.restored && item.source === source && item.intent === intent) return item
      }
    },
    beginWait(wait) {
      if (!bridge) return () => {}
      suspendedWaits.delete(waitKey(wait))
      waits.add(wait)
      changed()
      return () => {
        waits.delete(wait)
        if (preparing(wait.source)) suspendedWaits.set(waitKey(wait), wait)
        changed()
      }
    },
    endTurn(sessionId, turn) {
      if (resumed.get(sessionId) !== turn || preparing(sessionId)) return
      resumed.delete(sessionId)
      for (const [key, wait] of suspendedWaits) if (wait.source === sessionId) suspendedWaits.delete(key)
      changed()
    },
    dispose() { stopped = true; detach?.(); reset() },
  }
}
