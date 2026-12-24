import { arrange, familyFrames, treeIndent } from './tree-model.js'

// DSH 0.3.0-rc.3 renders both the workspace header and each Session row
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

function clear(item, itemStyles) {
  itemStyles?.delete(item)
  delete item.dataset.alpsBranch
  delete item.dataset.alpsFolded
  delete item.dataset.alpsFamily
  delete item.dataset.alpsFamilyStart
  delete item.dataset.alpsFamilyEnd
  delete item.dataset.alpsLive
  item.style.removeProperty('--alps-tree-index')
  item.style.removeProperty('--alps-tree-indent')
}

function nodeRenderSignature(node, snapshot) {
  if (!node) return ''
  return [
    node.id, node.size, Number(Boolean(node.collapsed)), Number(Boolean(node.containsSelection)),
    node.runningBelow, Number(Boolean(node.failedBelow)), Number(Boolean(node.pendingBelow)), Number(Boolean(node.unreadBelow)),
    Number(Boolean(snapshot.count)), Number(Boolean(snapshot.status)), Number(snapshot.saveFailed === node.id),
  ].join(':')
}

function extrasRenderSignature(extras, snapshot) {
  if (extras === undefined) return 'none'
  if (!extras.length) return 'empty'
  return extras.map(({ node, index, sortable, frame }) => [
    index, Number(Boolean(sortable)), frame?.tone ?? '', Number(Boolean(frame?.start)), Number(Boolean(frame?.end)),
    node.id, node.depth, Number(Boolean(node.selected)), node.session?.title ?? '', Number(Boolean(node.session?.blank)),
    Number(Boolean(node.ownRunning)), Number(Boolean(node.running)), Number(Boolean(node.pending)),
    Number(Boolean(node.unread)), Number(Boolean(node.failed)), Number(Boolean(snapshot.failures?.has(node.id))),
    nodeRenderSignature(node, snapshot),
  ].join(':')).join('|')
}

function rowRenderSignature(active, entry, group, snapshot, extras) {
  if (!active) return 'inactive'
  const running = Number(Boolean(snapshot.sessionActivity?.get(entry.id)?.running))
  const unhandled = Number(Boolean(snapshot.failures?.has(entry.id)))
  return [
    running, unhandled,
    nodeRenderSignature(entry.node, snapshot),
    extrasRenderSignature(extras, snapshot),
  ].join('#')
}

export function familyAttributes(frame, activity) {
  return {
    'data-alps-family': frame?.tone,
    'data-alps-family-start': frame?.start ? '' : undefined,
    'data-alps-family-end': frame?.end ? '' : undefined,
    'data-alps-live': activity?.ownRunning ? '' : undefined,
  }
}

function styleFamily(item, frame, activity) {
  for (const [attr, value] of Object.entries(familyAttributes(frame, activity))) {
    if (value === undefined) item.removeAttribute?.(attr)
    else item.setAttribute?.(attr, String(value))
  }
}

export function bindSort(group, state, store) {
  const sessionDrag = 'application/x-dsh-session'
  const companionDrag = 'application/x-alps-session-sort'
  const rowFor = target => target.closest?.('[data-alps-companion],[data-row-key^="session:"]')
  const idFor = row => row?.dataset.alpsCompanion ?? row?.dataset.rowKey?.slice(8)
  let source, companion, highlight
  function clearLine() {
    if (highlight) delete highlight.dataset.alpsDrop
    highlight = undefined
  }
  function finish() { source = undefined; clearLine() }
  function start(event) {
    finish()
    const row = rowFor(event.target)
    const id = idFor(row)
    if (!row?.draggable || !id || !state.siblings.has(id)) return
    source = id
    companion = Boolean(row.dataset.alpsCompanion)
    if (companion) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(companionDrag, id)
      // A portal's React events would bubble through the native row hosting it.
      event.stopPropagation()
    }
    // Native dragstart supplies its own preview and payload for drops outside the sidebar.
  }
  function target(event) {
    const row = rowFor(event.target)
    if (!source || !row) return
    const types = event.dataTransfer.types
    const canReorder = companion ? types.includes(companionDrag) : types.includes(sessionDrag) && types.includes('text/plain')
    if (!canReorder) return
    event.stopPropagation()
    clearLine()
    const id = idFor(row)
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
    const frames = familyFrames(plan)
    const groupsByParent = new Map()
    state.siblings = new Map()
    for (const part of plan) {
      const peer = snapshot.peers?.get(part.id)
      if (!peer || part.hidden) continue
      const key = JSON.stringify([peer.workspace, peer.parent, Boolean(peer.pinned)])
      if (!groupsByParent.has(key)) groupsByParent.set(key, [])
      groupsByParent.get(key).push(part.id)
    }
    for (const ids of groupsByParent.values()) {
      for (const id of ids) state.siblings.set(id, ids)
    }
    const active = plan.some(item => item.node || snapshot.peers?.has(item.id))
    if (active) {
      if (group.dataset.alpsTree !== '') group.dataset.alpsTree = ''
    } else if ('alpsTree' in group.dataset) {
      delete group.dataset.alpsTree
    }
    const styled = new Set()
    const extras = []
    let first
    for (const [index, part] of plan.entries()) {
      const entry = mounted.get(part.id)
      if (!entry) {
        if (!part.hidden) extras.push({ node: part.node, index, frame: frames.get(part.id),
          sortable: (state.siblings.get(part.id)?.length ?? 0) > 1 })
        continue
      }
      if (entry.render) first ??= entry
      const { item } = entry
      if (active) {
        styled.add(item)
        const branch = part.node ? 'member' : 'plain'
        const folded = part.hidden ? '1' : '0'
        const orderIndex = String(index + 1)
        const indent = treeIndent(part.node?.depth ?? 0)
        const frame = frames.get(part.id)
        const live = Boolean((snapshot.sessionActivity?.get(part.id) ?? part.node)?.ownRunning)
        const itemSig = `${branch}:${folded}:${orderIndex}:${indent}:${frame?.tone ?? ''}:${frame?.start ? 1 : 0}:${frame?.end ? 1 : 0}:${live ? 1 : 0}`
        if (state.itemStyles.get(item) !== itemSig) {
          state.itemStyles.set(item, itemSig)
          item.dataset.alpsBranch = branch
          if (part.hidden) item.dataset.alpsFolded = ''
          else delete item.dataset.alpsFolded
          item.style.setProperty('--alps-tree-index', orderIndex)
          item.style.setProperty('--alps-tree-indent', indent)
          styleFamily(item, frame, snapshot.sessionActivity?.get(part.id) ?? part.node)
        }
      }
      entry.node = part.node
    }
    for (const item of state.styled) if (!styled.has(item)) clear(item, state.itemStyles)
    state.styled = styled
    for (const entry of mounted.values()) {
      if (!entry.render) continue
      const rowExtras = entry === first ? extras : undefined
      const sig = rowRenderSignature(active, entry, group, snapshot, rowExtras)
      const prev = state.rowSignatures.get(entry.row)
      if (prev && prev.group === group && prev.sig === sig) continue
      state.rowSignatures.set(entry.row, { group, sig })
      entry.render(active ? { ...snapshot, node: entry.node, row: entry.row, group, extras: rowExtras } : null)
    }
  }
  function drop(group, state) {
    state.unbind()
    state.observer.disconnect()
    delete group.dataset.alpsTree
    for (const item of state.styled) clear(item, state.itemStyles)
    state.rowSignatures.clear()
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
        state = { rows: new Map(), styled: new Set(), itemStyles: new WeakMap(), rowSignatures: new Map(), observer }
        state.unbind = bindSort(group, state, store)
        groups.set(group, state)
      }
      state.rows.set(row, render)
      refresh(group, state)
      return () => {
        if (groups.get(group) !== state) return
        state.rows.delete(row)
        state.rowSignatures.delete(row)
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
