export const toolName = 'session_rules'

export function outputText(block) {
  return (block?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
}

export function receipt(block) {
  if (block?.kind !== 'tool-result' || block.name !== toolName || block.isError) return null
  let data
  try { data = JSON.parse(outputText(block)) } catch { return null }
  if (data?.status === 'declined') return { status: 'declined' }
  if (data?.action === 'list') return { action: 'list' }
  if (!['add', 'update', 'delete'].includes(data?.action) || !['system', 'prefix'].includes(data.position)
    || typeof data.undoId !== 'string' || !data.undoId || typeof data.text !== 'string') return null
  return data
}

// DSH 0.3: subscribe only to the latest turn's immutable tool data (including hidden
// rows), not the entire timeline. Program calls can also complete in collapsed groups.
export function currentToolSource(chat) {
  const turn = chat.timeline.turnOrder.at(-1)
  return turn == null ? null : chat.nodes.turnDataSource(turn, 'tool-call')
}

export function latestChange(rows) {
  let latest = -1
  function visit(block) {
    if (block.seq > latest && receipt(block)?.undoId) latest = block.seq
    for (const child of block.subCalls ?? []) visit(child)
  }
  for (const { root } of rows) if (root) visit(root)
  return latest
}
