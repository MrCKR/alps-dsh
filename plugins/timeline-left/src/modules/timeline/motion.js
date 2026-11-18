// Only animate a continuation of the known tail, never a first load or prepend.
export function appendedRecordIds(previous, current) {
  const tail = previous.at(-1)
  if (!tail || current.at(-1)?.id === tail.id) return []
  const boundary = current.findLastIndex(record => record.id === tail.id)
  if (boundary === -1) return []
  const known = new Set(previous.map(record => record.id))
  return current.slice(boundary + 1)
    .filter(record => record.seq >= tail.seq && !known.has(record.id))
    .map(record => record.id)
}

export function animateRecordArrival(list, ids) {
  if (!list || ids.length === 0 || list.getClientRects().length === 0
    || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const incoming = new Set(ids)
  for (const row of list.children) {
    if (incoming.has(row.dataset.recordId)) {
      row.animate?.([{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 150, easing: 'ease-out' })
    }
  }
}
