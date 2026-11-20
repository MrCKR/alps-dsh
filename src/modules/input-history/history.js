/** Read text from the host's already materialized, visible human chat messages. */
export function sentMessages(chat) {
  if (!Array.isArray(chat?.order) || typeof chat.nodes?.get !== 'function') return []
  const messages = []
  for (const key of chat.order) {
    const node = chat.nodes.get(key)
    if (node?.visibility !== 'visible' || (node.kind !== 'user' && node.kind !== 'steering')) continue
    const { source, seq, content } = node.data ?? {}
    if (source?.kind !== 'user' || !Number.isSafeInteger(seq) || !Array.isArray(content)) continue
    const text = content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
    if (text.trim()) messages.push({ key, seq, text })
  }
  return messages.sort((a, b) => b.seq - a.seq)
}

export function createHistoryCursor() {
  let current = null
  let saved = ''
  function reset() { current = null; saved = '' }
  return {
    reset,
    move(direction, readMessages, draft, atStart) {
      if (current && draft !== current.text) reset()
      if (!current && (direction !== 'older' || (draft !== '' && !atStart))) return undefined
      const messages = readMessages()
      if (!current) {
        if (!messages[0]) return undefined
        saved = draft
        current = messages[0]
        return current.text
      }
      const index = messages.findIndex(message => message.key === current.key && message.text === current.text)
      if (index < 0 || direction === 'newer' && index === 0) {
        const original = saved
        reset()
        return original
      }
      const next = direction === 'older' ? messages[index + 1] : messages[index - 1]
      if (next) current = next
      return current.text
    },
  }
}
