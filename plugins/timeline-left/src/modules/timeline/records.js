import { MAX_DETAIL } from './constants.js'

const EMPTY_MODEL = Object.freeze({
  sessionId: undefined,
  running: false,
  turns: [],
  records: [],
  hasMore: false,
})

/** Concatenate the text blocks of one content array. */
function textOf(blocks) {
  let out = ''
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        out += block.text
      }
    }
  }
  return out
}

/** Concatenate the reasoning blocks of one content array. */
function reasoningOf(blocks) {
  let out = ''
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
        out += block.text
      }
    }
  }
  return out
}

/** First non-empty line, clipped to one row. */
function summarize(text, max) {
  const limit = max === undefined ? 120 : max
  const flat = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

function clip(text, max) {
  const limit = max === undefined ? MAX_DETAIL : max
  const value = String(text === undefined || text === null ? '' : text)
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…`
}

/** Pretty-print one raw JSON argument string, falling back to the raw text. */
function prettyJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

/** Read the operation target from recorded arguments without duplicating them. */
function toolSubject(raw) {
  try {
    const args = JSON.parse(raw)
    if (args === null || typeof args !== 'object') return ''
    for (const key of ['file_path', 'path', 'description', 'query', 'pattern', 'url', 'command', 'prompt']) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') {
        return summarize(args[key], 180)
      }
    }
  } catch {
    // Partially streamed or non-JSON arguments remain available in details.
  }
  return ''
}

function fileNavigation(name, raw) {
  const tool = String(name || '').split(/[./]/).at(-1)
  if (tool !== 'read' && tool !== 'edit' && tool !== 'write') return undefined
  try {
    const args = JSON.parse(raw)
    const path = args.file_path ?? args.path
    if (typeof path !== 'string' || path.trim() === '') return undefined
    return { kind: tool, path, line: Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : undefined }
  } catch { return undefined }
}

/** JSON detail for an event payload this plugin does not model field by field. */
function describe(data) {
  try {
    return clip(JSON.stringify(data, null, 2))
  } catch {
    return ''
  }
}

/** Local clock label; empty when the timestamp is unusable. */
function clockLabel(time) {
  if (typeof time !== 'number' || time <= 0) return ''
  try {
    return new Date(time).toLocaleTimeString(undefined, { hour12: false })
  } catch {
    return ''
  }
}

/** Human duration between two epoch-ms values. */
function elapsedLabel(from, to) {
  const value = Math.max(0, (to || 0) - (from || 0))
  const seconds = Math.round(value / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * Fold the loaded Session event window into turn-grouped display records.
 * Records keep event order, so a tool started before a later message stays
 * where it began; its result updates the same record in place.
 * @param sessionId - Session whose window was folded.
 * @param window - contiguous event window from the Session binding.
 * @param session - current Session snapshot (running state).
 * @returns the display model.
 */
function fold(sessionId, window, session) {
  const entries = Array.isArray(window && window.entries) ? window.entries : []
  const records = []
  const turns = []
  const turnByNumber = new Map()
  const toolByCall = new Map()
  const liveByAttempt = new Map()
  // The Session snapshot is the authority on whether work is happening: the
  // loaded window can begin or end inside an open turn, so a missing
  // `turn/end` proves nothing about the live run.
  const running = Boolean(session && session.running)
  /** Turn currently open in the log; message events without a turn inherit it. */
  let openTurn = 0

  const turnAt = (number) => {
    let turn = turnByNumber.get(number)
    if (turn === undefined) {
      turn = { turn: number, status: 'running', startedAt: 0, endedAt: 0 }
      turnByNumber.set(number, turn)
      turns.push(turn)
    }
    return turn
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const event = entry === null || typeof entry !== 'object' ? undefined : entry.event
    if (event === undefined || event === null || typeof event.type !== 'string') continue
    const time = typeof event.time === 'number' ? event.time : 0

    if (entry.type === 'transient') {
      const data = event.data || {}
      const chunk = data.chunk || {}
      const attemptId = String(data.attemptId === undefined ? 'live' : data.attemptId)
      let live = liveByAttempt.get(attemptId)
      if (live === undefined) {
        live = {
          id: `live:${attemptId}`,
          kind: 'live',
          seq: typeof event.seq === 'number' ? event.seq : index,
          time,
          turn: typeof data.turn === 'number' ? data.turn : 0,
          title: '',
          detail: '',
          reasoning: '',
          status: 'running',
        }
        liveByAttempt.set(attemptId, live)
        records.push(live)
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') live.detail += chunk.text
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') live.reasoning += chunk.text
      continue
    }

    const seq = typeof event.seq === 'number' ? event.seq : index
    const data = event.data || {}
    // Several message events carry no turn of their own; the loop opens a
    // turn before claiming its input, so the open turn is their owner.
    const turnOf = (value) => (typeof value === 'number' ? value : openTurn)
    switch (event.type) {
      case 'turn/start': {
        const turn = turnAt(data.turn)
        turn.startedAt = time
        turn.status = 'running'
        openTurn = data.turn
        break
      }
      case 'turn/end': {
        const turn = turnAt(data.turn)
        const reason = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : 'completed'
        turn.endedAt = time
        turn.status = reason === 'completed' ? 'done' : reason === 'aborted' ? 'stopped' : 'error'
        turn.reason = reason
        for (const record of records) {
          if (record.turn !== data.turn || record.status !== 'running') continue
          record.status = reason === 'error' ? 'error' : 'stopped'
        }
        if (reason === 'error' || reason === 'blocked' || reason === 'max-tokens') {
          const failure = data.reason && data.reason.error
          records.push({
            id: `turn-error:${seq}`,
            kind: 'error',
            seq,
            time,
            turn: data.turn,
            title: reason === 'blocked' ? 'turn blocked' : summarize(failure && failure.message ? failure.message : reason, 120),
            detail: clip(describe(data.reason)),
            status: 'error',
          })
        }
        break
      }
      case 'user/message': {
        const source = data.source || {}
        const text = textOf(data.content)
        if (source.kind === 'user') {
          records.push({
            id: `user:${seq}`,
            kind: 'user',
            seq,
            time,
            turn: turnOf(data.turn),
            title: summarize(text === '' ? '(empty message)' : text, 140),
            detail: clip(text),
            status: 'done',
          })
        } else {
          records.push({
            id: `context:${seq}`,
            kind: 'context',
            seq,
            time,
            turn: turnOf(data.turn),
            title: summarize(`${String(source.kind === undefined ? 'context' : source.kind)}${source.form === 'notice' && typeof source.summary === 'string' ? ` · ${source.summary}` : ''}`, 120),
            detail: clip(text),
            status: 'done',
          })
        }
        break
      }
      case 'assistant/message': {
        const message = data.message || {}
        const text = textOf(message.content)
        const reasoning = reasoningOf(message.content)
        for (const live of liveByAttempt.values()) live.status = 'done'
        records.push({
          id: `assistant:${seq}`,
          kind: 'assistant',
          seq,
          time,
          turn: turnOf(data.turn),
          title: summarize(text === '' ? '(no output)' : text, 140),
          detail: clip(text),
          reasoning: clip(reasoning),
          interrupted: data.interrupted === true,
          status: data.interrupted === true ? 'stopped' : 'done',
        })
        break
      }
      case 'tool/call': {
        const callId = String(data.callId === undefined ? `seq:${seq}` : data.callId)
        const record = {
          id: `tool:${callId}`,
          kind: 'tool',
          seq,
          time,
          turn: turnOf(data.turn),
          title: typeof data.name === 'string' && data.name !== '' ? data.name : 'tool',
          subject: toolSubject(data.arguments),
          navigation: fileNavigation(data.name, data.arguments),
          detail: clip(prettyJson(data.arguments)),
          callId,
          status: 'running',
        }
        toolByCall.set(callId, record)
        records.push(record)
        break
      }
      case 'tool/result': {
        const message = data.message || {}
        const source = message.source || {}
        const callId = String(source.callId === undefined ? `seq:${seq}` : source.callId)
        const failed = message.isError === true || data.error !== undefined
        const output = textOf(message.content)
        let record = toolByCall.get(callId)
        if (record === undefined) {
          record = {
            id: `tool:${callId}`,
            kind: 'tool',
            seq,
            time,
            turn: turnOf(data.turn),
            title: 'tool',
            detail: '',
            callId,
            status: failed ? 'error' : 'done',
          }
          records.push(record)
        }
        if (!failed && record.navigation) {
          const meta = data.meta
          if (meta && typeof meta.path === 'string') record.navigation.path = meta.path
          if (record.navigation.kind === 'edit' && Array.isArray(meta?.diffs)) {
            record.navigation.diffs = meta.diffs.filter(diff => diff && typeof diff.path === 'string'
              && (diff.oldText === null || typeof diff.oldText === 'string') && typeof diff.newText === 'string')
            record.navigation.resultSeq = seq
          }
        }
        record.status = failed ? 'error' : 'done'
        record.duration = Math.max(0, time - record.time)
        const reason = data.error && typeof data.error.reason === 'string' ? data.error.reason : ''
        record.result = clip(output === '' ? reason : output)
        break
      }
      case 'llm/retry':
      case 'llm/retry-started':
      case 'assistant/attempt': {
        records.push({
          id: `retry:${seq}`,
          kind: 'retry',
          seq,
          time,
          turn: turnOf(data.turn),
          title: event.type === 'assistant/attempt' ? 'model attempt settled without output' : 'model retry',
          detail: clip(describe(data)),
          status: 'done',
        })
        break
      }
      case 'compaction/start':
      case 'compaction/summary':
      case 'compaction/end': {
        records.push({
          id: `compaction:${seq}`,
          kind: 'compaction',
          seq,
          time,
          turn: turnOf(data.turn),
          title: event.type === 'compaction/summary' ? 'context compacted' : 'compaction',
          detail: clip(describe(data)),
          status: 'done',
        })
        break
      }
      case 'approval/asked': {
        const toolName = typeof data.toolName === 'string' ? data.toolName : typeof data.name === 'string' ? data.name : ''
        records.push({
          id: `approval:${seq}`,
          kind: 'approval',
          seq,
          time,
          turn: turnOf(data.turn),
          title: summarize(toolName === '' ? 'approval requested' : `${toolName} needs approval`, 120),
          detail: clip(describe(data)),
          status: 'done',
        })
        break
      }
      default:
        break
    }
  }

  // A settled attempt's transient text is already carried by its durable
  // message; drop the leftover streaming rows so the panel never shows both.
  const hasSettledAssistant = records.some(record => record.kind === 'assistant')
  const visible = hasSettledAssistant
    ? records.filter(record => record.kind !== 'live' || record.status === 'running')
    : records

  // The view renders a bounded tail and reveals older records on scroll.

  // Turn status is derived from the run state, not only from a `turn/end`
  // that the loaded window may not contain yet.
  const latest = turns.at(-1)
  const normalized = turns.map(turn => {
    if (turn !== latest || !running || turn.status !== 'running') return { ...turn }
    return { ...turn, status: 'running' }
  })

  return {
    sessionId,
    running,
    turns: normalized,
    records: visible,
    hasMore: Boolean(window && window.hasMore),
  }
}

export { EMPTY_MODEL, fold, summarize, clip, clockLabel, elapsedLabel }
