import { createHash } from 'node:crypto'

/** A text send through the normal Session inbox; no transcript is copied. */
export async function sendSessionMessage(controller, args, exec, enabled = true) {
  if (!enabled) throw new Error('Cross-session messages are disabled in Settings → My DSH')
  const source = exec.agent?.id
  if (typeof source !== 'string' || !source) throw new Error('An originating agent session is required')
  if (typeof args.session_id !== 'string' || !args.session_id.trim()) throw new Error('session_id must not be empty')
  if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('message must not be empty')
  if (typeof exec.callId !== 'string' || !exec.callId) throw new Error('A tool call identity is required')
  exec.signal.throwIfAborted()
  const target = args.session_id.trim()
  // Reuse the native receipt deduplication if this exact tool call is retried.
  const requestId = 'my-dsh-message-' + createHash('sha256')
    .update(JSON.stringify([source, target, exec.callId])).digest('hex')
  const receipt = await controller.prompt({
    requestId, sessionId: target, mode: 'queue',
    content: [{ type: 'text', text: `[Message from DSH session ${source}]\n\n${args.message}` }],
  }, exec.signal)
  if (receipt?.accepted !== true) throw new Error('The target session did not accept the message')
  return { accepted: true, source_session_id: source, session_id: target }
}
