import { createHash } from 'node:crypto'

export const DELIVERY_MODES = Object.freeze(['steer', 'queue'])

export function messageId(source, target, callId) {
  return 'my-dsh-message-' + createHash('sha256').update(JSON.stringify([source, target, callId])).digest('hex')
}

export function formatSessionMessage(source, message) {
  return `[Message from DSH session ${source}]\n\n${message}`
}

/** Use the native session controller for both delivery modes. */
export async function sendSessionMessage(controller, args, exec, enabled = true) {
  if (!enabled) throw new Error('Cross-session messages are disabled in Settings → alps-dsh')
  const source = exec.agent?.id ?? exec.sourceId
  if (typeof source !== 'string' || !source) throw new Error('An originating agent session is required')
  if (typeof args.session_id !== 'string' || !args.session_id.trim()) throw new Error('session_id must not be empty')
  if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('message must not be empty')
  if (typeof exec.callId !== 'string' || !exec.callId) throw new Error('A tool call identity is required')
  exec.signal.throwIfAborted()
  const mode = args.mode === undefined ? 'queue' : args.mode
  if (!DELIVERY_MODES.includes(mode)) throw new Error('mode must be steer or queue')
  const target = args.session_id.trim()
  // Delivery mode is not part of the existing tool-call identity.
  const receipt = await controller.prompt({
    requestId: messageId(source, target, exec.callId), sessionId: target, mode,
    content: [{ type: 'text', text: formatSessionMessage(source, args.message) }],
  }, exec.signal)
  if (receipt?.accepted !== true) throw new Error('The target session did not accept the message')
  return { accepted: true, source_session_id: source, session_id: target }
}
