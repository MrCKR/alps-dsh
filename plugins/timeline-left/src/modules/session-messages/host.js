import { defineTool } from '@deepseek-ai/dsh-tools'
import { sendSessionMessage } from './send-message.js'

/** Exactly one model-facing capability; execution stays in the native inbox. */
export function registerSessionMessages(ctx, isEnabled) {
  return ctx.tools.register(defineTool({
    name: 'session_send_message',
    description: 'Send text with the sender session ID to an existing DSH session. An idle recipient starts processing; a busy recipient queues it for a later turn. Returns inbox acceptance.',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Exact destination session ID, such as the ID of an @session reference.' },
      message: { type: 'string', required: true, description: 'Text to send, including any instructions or document paths the recipient needs.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
          source_session_id: { type: 'string', required: true },
          session_id: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => sendSessionMessage(ctx.sessionController, args, exec, isEnabled()),
  }), { when: ({ signal }) => { signal.throwIfAborted(); return isEnabled() } })
}
