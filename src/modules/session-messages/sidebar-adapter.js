import { arrange, treeIndent } from './tree-model.js'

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

export function bindSort(group, state, store) {
  let source, highlight
  function clearLine() {
    if (highlight) delete highlight.dataset.alpsDrop
    highlight = undefined
  }
  function finish() { source = undefined; clearLine() }
  function start(event) {
    const id = event.target.dataset?.alpsGrip
    if (!id || !state.siblings.has(id)) return
    source = id
    event.stopPropagation()
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-alps-session-sort', id)
  }
  function target(event) {
    if (!source) return
    event.stopPropagation()
    clearLine()
    const row = event.target.closest('[data-alps-companion],[data-row-key^="session:"]')
    const id = row?.dataset.alpsCompanion ?? row?.dataset.rowKey?.slice(8)
    const groupIds = state.siblings.get(source)
    if (!groupIds || source === id || !groupIds.includes(id)) return
    event.preventDefault()
    const rect = row.getBoundingClientRect()
    const after = event.clientY > rect.top + rect.height / 2
    if (event.type === 'dragover') {
      event.dataTransfer.dropEffect = 'move'
      highlight = row
      row.dataset.alpsDrop = after ? 'after' : 'before'
    } else {
      const ids = groupIds.filter(key => key !== source)
      ids.splice(ids.indexOf(id) + Number(after), 0, source)
      const peer = store.getSnapshot().peers?.get(source)
      finish()
      if (peer && ids.some((key, index) => key !== groupIds[index])) void store.sort(ids, peer.parent)
    }
  }
  const events = { dragstart: start, dragover: target, drop: target, dragend: finish, dragleave: clearLine }
  for (const [name, fn] of Object.entries(events)) group.addEventListener?.(name, fn, true)
  return () => {
    finish()
    for (const [name, fn] of Object.entries(events)) group.removeEventListener?.(name, fn, true)
  }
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
    const plan = arrange([...mounted.keys()], snapshot.nodes, snapshot.peers)
    const groupsByParent = new Map()
    state.siblings = new Map()
    for (const part of plan) {
      const peer = snapshot.peers?.get(part.id)
      if (!peer || part.hidden) continue
      const key = JSON.stringify([peer.workspace, peer.parent])
      if (!groupsByParent.has(key)) groupsByParent.set(key, [])
      groupsByParent.get(key).push(part.id)
    }
    for (const ids of groupsByParent.values()) if (ids.length > 1) {
      for (const id of ids) state.siblings.set(id, ids)
    }
    const active = plan.some(item => item.node || snapshot.peers?.has(item.id))
    if (active) group.dataset.alpsTree = ''
    else delete group.dataset.alpsTree
    const styled = new Set()
    const extras = []
    let first
    for (const [index, part] of plan.entries()) {
      const entry = mounted.get(part.id)
      if (!entry) {
        if (!part.hidden) extras.push({ node: part.node, index, sortable: state.siblings.has(part.id) })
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
        item.style.setProperty('--alps-tree-indent', treeIndent(part.node?.depth ?? 0))
      }
      entry.node = part.node
    }
    for (const item of state.styled) if (!styled.has(item)) clear(item)
    state.styled = styled
    for (const entry of mounted.values()) {
      entry.render?.(active ? { ...snapshot, node: entry.node, row: entry.row, group, sortable: state.siblings.has(entry.id),
        extras: entry === first ? extras : undefined } : null)
    }
  }
  function drop(group, state) {
    state.unbind()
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
        state.unbind = bindSort(group, state, store)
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
