import { arrange } from './tree-model.js'

// DSH 0.2.2-rc.5 renders both the workspace header and each Session row
// inside a HoverCard <span>. Its first element is the actual treeitem.
// Only the outer sibling participates in sorting and folding. Keep the
// interactive controls on the inner row, including in unwrapped layouts.
function anchor(item) {
  return item?.tagName === 'SPAN' && !item.dataset.rowKey ? item.firstElementChild : item
}

function container(row) {
  const parent = row.parentElement
  return parent?.tagName === 'SPAN' && anchor(parent) === row ? parent : row
}

function sessionItem(item) {
  const row = anchor(item)
  return row?.dataset?.rowKey?.startsWith('session:') && row.getAttribute('role') === 'treeitem' ? row : undefined
}

export function nativeRow(marker, id) {
  const row = marker?.closest('[role="treeitem"][data-row-key]')
  if (!row || row.dataset.rowKey !== `session:${id}` || !row.closest('[role="tree"]')) return
  const group = container(row).parentElement
  if (group?.getAttribute('role') !== 'tree' && !anchor(group?.firstElementChild)?.dataset?.rowKey?.startsWith('workspace:')) return
  return row
}

function clear(item) {
  delete item.dataset.alpsBranch
  delete item.dataset.alpsFolded
  item.style.removeProperty('--alps-tree-index')
  item.style.removeProperty('--alps-tree-indent')
}

export function createSidebarAdapter(store) {
  const groups = new Map()
  function refresh(group, state) {
    const snapshot = store.getSnapshot()
    const mounted = new Map()
    for (const item of group.children) {
      const row = sessionItem(item)
      if (!row) continue
      // Current blank sessions have a native row but no trailing slot.
      const id = row.dataset.rowKey.slice(8)
      mounted.set(id, { id, row, item, render: state.rows.get(row) })
    }
    const plan = arrange([...mounted.keys()], snapshot.nodes)
    const active = plan.some(item => item.node)
    if (active) group.dataset.alpsTree = ''
    else delete group.dataset.alpsTree
    const styled = new Set()
    const extras = []
    let first
    for (const [index, part] of plan.entries()) {
      const entry = mounted.get(part.id)
      if (!entry) {
        if (!part.hidden) extras.push({ node: part.node, index })
        continue
      }
      if (entry.render) first ??= entry
      const { item } = entry
      if (active) {
        styled.add(item)
        item.dataset.alpsBranch = part.node ? 'member' : 'plain'
        if (part.hidden) item.dataset.alpsFolded = ''
        else delete item.dataset.alpsFolded
        item.style.setProperty('--alps-tree-index', String(index + 1))
        item.style.setProperty('--alps-tree-indent', `${(part.node?.depth ?? 0) * 16}px`)
      }
      entry.node = part.node
    }
    for (const item of state.styled) if (!styled.has(item)) clear(item)
    state.styled = styled
    for (const entry of mounted.values()) {
      entry.render?.(active ? { ...snapshot, node: entry.node, row: entry.row, group,
        extras: entry === first ? extras : undefined } : null)
    }
  }
  function drop(group, state) {
    state.observer.disconnect()
    delete group.dataset.alpsTree
    for (const item of state.styled) clear(item)
    groups.delete(group)
  }
  const off = store.subscribe(() => { for (const [group, state] of groups) refresh(group, state) })
  return {
    mount(marker, id, render) {
      const row = nativeRow(marker, id)
      if (!row) return
      const group = container(row).parentElement
      let state = groups.get(group)
      if (!state) {
        const observer = new MutationObserver(records => {
          // Native sorting can retain every mounted row ref and move just its wrapper.
          if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(item => state.styled.has(item) || sessionItem(item)))) refresh(group, state)
        })
        observer.observe(group, { childList: true })
        state = { rows: new Map(), styled: new Set(), observer }
        groups.set(group, state)
      }
      state.rows.set(row, render)
      refresh(group, state)
      return () => {
        if (groups.get(group) !== state) return
        state.rows.delete(row)
        if (!state.rows.size) drop(group, state)
        else refresh(group, state)
      }
    },
    dispose() {
      off()
      for (const [group, state] of groups) drop(group, state)
    },
  }
}
