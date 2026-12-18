export const route = '/api/alps-dsh/session-prompts'
export const MAX_TEXT = 8192

const start = '<alps-message-prefix>\n'
const end = '\n</alps-message-prefix>'

export function prefixText(text) {
  return start + text.replaceAll('</alps-message-prefix>', '&lt;/alps-message-prefix>') + end + '\n\n'
}

export function matchPrefix(text, from) {
  if (from !== 0 || !text.startsWith(start)) return
  const cut = text.indexOf(end, start.length)
  if (cut < 0) return
  let offset = cut + end.length
  // Chat may join the two text blocks with one extra newline.
  while (offset < cut + end.length + 3 && text[offset] === '\n') offset++
  return { id: 'alps-message-prefix', start: 0, end: offset, data: { text: text.slice(start.length, cut) } }
}

// The first text block is ours only on marked, committed messages.
export function originalContent(message) {
  const content = message?.content ?? []
  return message?.source?.alpsPrefix === 1 && content[0]?.type === 'text'
    ? content.slice(1) : content
}
