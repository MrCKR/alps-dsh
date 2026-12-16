/// <reference path="./dsh-llm.d.ts" />
import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk, TextBlock, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { Backend, Route } from '../contracts.ts'
import { encode, Fault, outputMode, parseCalls, webControl } from './protocol.ts'
import type { Cursor } from './protocol.ts'

const provider = 'gemini-web'
const efforts = ['off', 'low', 'medium', 'high']
const retryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, provider)

export function providerHeaders(): Record<string, string> {
  return attributionHeaders()
}

function modelInfo(route: Route) {
  return { provider, id: route.id, name: route.name, inputModalities: ['text'] as const }
}
function describe(route: Route): LlmResolvedModelInfo {
  if (route.mode !== 'stream') return modelInfo(route)
  if (!efforts.includes(route.effort)) throw new LlmError('Invalid Gemini Web effort.', 'INVALID_MODEL_REASONING')
  return { ...modelInfo(route), reasoning: { defaultEffort: route.effort, efforts: efforts.map(id => ({ id, name: id })) } }
}

const failures = {
  AUTH: ['AUTH', 'Verify the Gemini account before sending this conversation.'],
  STALE: ['UNKNOWN_MODEL', 'Gemini binding changed. Refresh the model list.'],
  OFFLINE: ['TRANSPORT', 'Gemini browser bridge is offline.'],
  DRAFT: ['INVALID_RESPONSE', 'Gemini restored a draft. Save or clear it in the browser before retrying.'],
  UNAVAILABLE: ['TRANSPORT', 'Keep the Gemini tab visible and check the web controls. Verify the last submission before retrying.'],
  TIMEOUT: ['TIMEOUT', 'Gemini Web timed out. Check the previous submission before retrying.'],
  RATE_LIMIT: ['RATE_LIMIT', 'Gemini Web rate limit reached.'],
  ABORTED: ['ABORTED', 'Stopped waiting for Gemini Web. A submitted task may still be running.'],
  PROTOCOL: ['INVALID_RESPONSE', 'Invalid Gemini Web response.'],
  EMPTY_RESPONSE: ['EMPTY_RESPONSE', 'Gemini Web returned no text.'],
  MALFORMED_RESPONSE: ['MALFORMED_RESPONSE', 'Invalid Gemini Web tool request.'],
  UNSUPPORTED_CONTENT: ['UNSUPPORTED_CONTENT', 'Gemini Web accepts text and tool messages only.'],
  UNSUPPORTED_REASONING_EFFORT: ['UNSUPPORTED_REASONING_EFFORT', 'Unsupported Gemini Web effort.'],
  INVALID_PREPARED_CALL: ['INVALID_PREPARED_CALL', 'Prepared Gemini Web route mismatch.'],
  UNKNOWN_MODEL: ['UNKNOWN_MODEL', 'Gemini Web model is unavailable.'],
} as const

function failure(error: unknown, signal: AbortSignal): StreamChunk {
  const value = error as { code?: unknown, name?: unknown } | null
  const key = signal.aborted || value?.name === 'AbortError' ? 'ABORTED' : value?.code
  const [code, message] = typeof key === 'string' && Object.hasOwn(failures, key)
    ? failures[key as keyof typeof failures] : failures.PROTOCOL
  return { type: 'finish', reason: { kind: code === 'ABORTED' ? 'aborted' : 'error', failure: { code, message } } }
}

// Abort must also wake a queued request or a pending next() on a stalled bridge.
function wait<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Fault('ABORTED'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}

export function createAdapter(backend: Backend): LlmAdapter {
  const cursors = new Map<string, Cursor>()
  const busy = new Map<string, Promise<void>>()
  const accounts = new Map<string, string>()

  function snapshot(owner: string, id: string, signal?: AbortSignal): Route {
    if (signal?.aborted) throw new LlmError('Gemini Web request cancelled.', 'ABORTED')
    const matches = backend.routes().filter(r => r.id === id)
    if (owner !== provider || matches.length !== 1) throw new LlmError('Unknown Gemini Web model.', 'UNKNOWN_MODEL')
    return Object.freeze({ ...matches[0] })
  }
  function verify(route: Route, signal: AbortSignal) {
    const now = snapshot(provider, route.id, signal)
    if (now.identity !== route.identity || now.profile !== route.profile || now.version !== route.version ||
        now.mode !== route.mode || now.tools !== route.tools || now.effort !== route.effort) throw new Fault('STALE')
  }

  async function* dispatch(options: GenerateOptions, prepared?: Route, initial?: AbortSignal): AsyncGenerator<StreamChunk> {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : []), ...(initial ? [initial] : [])])
    const session = options.purpose === undefined ? options.sessionId : undefined
    let unlock: (() => void) | undefined
    let iterator: AsyncIterator<{ delta?: string, meta?: string[] }> | undefined
    let open = false, answer = ''
    let finish: StreamChunk
    try {
      const route = prepared ?? snapshot(options.provider, options.model, signal)
      if (options.model !== route.id || options.provider !== provider) throw new Fault('INVALID_PREPARED_CALL')
      const streaming = route.mode === 'stream'
      const effort = streaming ? options.reasoningEffort ?? route.effort : undefined
      if (streaming && !efforts.includes(effort)) throw new Fault('UNSUPPORTED_REASONING_EFFORT')
      if (session) {
        while (busy.has(session)) await wait(busy.get(session)!, signal)
        const lock = Promise.withResolvers<void>()
        busy.set(session, lock.promise)
        unlock = () => { busy.delete(session); lock.resolve() }
      }
      verify(route, signal)
      const binding = JSON.stringify([route.profile, route.identity])
      const prior = options.sessionId && accounts.get(options.sessionId)
      if (prior && prior !== binding) throw new Fault('AUTH')
      // Also check history after a cold start or fork, without trusting remote metadata.
      for (const message of options.messages) {
        if (message.role !== 'assistant' || message.source?.provider !== provider || message.source.model === route.id) continue
        const origin = backend.routes().find(r => r.id === message.source.model)
        if (!origin || origin.profile !== route.profile || origin.identity !== route.identity) throw new Fault('AUTH')
      }
      const request = encode(options, route, effort, session ? cursors.get(session) : undefined)
      if (session) {
        accounts.set(session, binding)
        // A submission of unknown outcome must never advance or reuse a possibly stale conversation.
        cursors.delete(session)
      }
      iterator = backend.generate(route, {
        text: request.text, signal, headers: providerHeaders(), ...(streaming ? { meta: request.meta, effort } : {}),
      })[Symbol.asyncIterator]()
      let meta: string[] | undefined
      let mode: 'text' | 'pending' | 'tools' = request.tools.length ? 'pending' : 'text'
      while (true) {
        signal.throwIfAborted()
        const step = await wait(iterator.next(), signal)
        verify(route, signal)
        if (step.done) { iterator = undefined; break }
        if (streaming && step.value.meta) meta = [...step.value.meta]
        const delta = step.value.delta
        if (!delta) continue
        answer += delta
        if (!streaming && request.tools.length) continue
        if (mode === 'pending') mode = outputMode(answer)
        if (mode !== 'text') continue
        if (!open) {
          open = true
          yield { type: 'block-start', index: 0, blockType: 'text' }
          signal.throwIfAborted()
          yield { type: 'text-delta', index: 0, text: answer }
        } else yield { type: 'text-delta', index: 0, text: delta }
      }
      if (!answer.trim()) throw new Fault('EMPTY_RESPONSE')
      if (!streaming && request.tools.length) {
        const converted = webControl(answer)
        mode = converted === answer ? 'text' : 'tools'
        answer = converted
      } else if (mode === 'pending') mode = outputMode(answer, true)
      let content: (TextBlock | ToolCallBlock)[]
      if (mode === 'tools') {
        const calls = parseCalls(answer, request.tools, options.messages)
        content = calls
        for (const [index, block] of calls.entries()) {
          verify(route, signal)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          verify(route, signal)
          yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          verify(route, signal)
          yield { type: 'block-end', index, block }
        }
      } else {
        if (!open) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: answer }
        }
        const block: TextBlock = { type: 'text', text: answer }
        open = false
        yield { type: 'block-end', index: 0, block }
        content = [block]
      }
      verify(route, signal)
      if (session && meta?.length === 3 && meta.every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)) {
        if (cursors.size >= 128) cursors.delete(cursors.keys().next().value)
        cursors.set(session, request.commit(meta, content))
      }
      finish = { type: 'finish', reason: { kind: mode === 'tools' ? 'tool-calls' : 'stop' } }
    } catch (err) {
      if (open) yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      finish = failure(err, signal)
    } finally {
      controller.abort()
      unlock?.()
      if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
    }
    // Consumers may stop pulling immediately after the terminal chunk.
    yield finish
  }

  return new class extends LlmAdapter {
    providerInfo() { return { id: provider, name: 'Gemini Web' } }
    providerRetryPolicy() { return retryPolicy }
    async listModels(owner: string) { return owner === provider ? backend.routes().map(modelInfo) : [] }
    async resolveModel(owner: string, model: string, signal?: AbortSignal) { return describe(snapshot(owner, model, signal)) }
    async prepareCall(owner: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
      const route = snapshot(owner, model, signal)
      return { model: describe(route), stream: options => dispatch(options, route, signal) }
    }
    stream(options: GenerateOptions) { return dispatch(options) }
  }()
}
