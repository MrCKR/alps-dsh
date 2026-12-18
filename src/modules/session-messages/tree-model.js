export const treeIndent = depth => `${depth * 8}px`

export function activityOf(id, sessions, statuses, projections, failures) {
  const status = statuses.get(id)
  const ownRunning = Boolean(status?.running ?? sessions[id]?.running)
  // Match the native row: subagents keep their owning session busy, but don't
  // add extra sessions to the denominator. Waiting for input takes priority.
  const running = !status?.pendingInteraction && Boolean(ownRunning
    || projections?.[id]?.values?.subagentCatalog?.some(child => statuses.get(child.id)?.running ?? sessions[child.id]?.running))
  // Reminders aggregate independently of running state, even under a folded branch.
  const failed = !ownRunning && (failures.has(id) || Boolean(status?.completionFailed))
  const pending = Boolean(status?.pendingInteraction)
  const unread = Boolean(status?.completionUnread && !status?.completionFailed)
  return { failed, pending, unread, running, ownRunning, runningBelow: 0, failedBelow: false, pendingBelow: false, unreadBelow: false }
}

export function branchStatus(node, { count, status }) {
  const running = status ? node.runningBelow : 0
  const total = count ? node.size : 0
  const reminders = []
  if (node.collapsed && status) {
    if (node.failedBelow) reminders.push('executionError')
    if (node.pendingBelow) reminders.push('pending')
    if (node.unreadBelow) reminders.push('unread')
    if (running) reminders.push('descendantsRunning')
  }
  return { running, total, reminders }
}

export function familyFrames(plan) {
  const visible = plan.filter(part => !part.hidden)
  const frames = new Map()
  for (const [index, part] of visible.entries()) {
    const root = part.node?.root
    if (!root?.size) continue
    const start = visible[index - 1]?.node?.root !== root
    const end = visible[index + 1]?.node?.root !== root
    let hash = 0
    for (const char of root.id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
    frames.set(part.id, { start, end, tone: hash % 3 })
  }
  return frames
}

// Only explicit links belong here, never native Fork or subagent ancestry.
export function forest({ sessions, workspaces, edges, views, expand, statuses, selected, projections, failures = new Map() }) {
  const owners = new Map()
  for (const workspace of workspaces.items) for (const id of workspace.sessionIds) owners.set(id, workspace.workspaceId)
  const archived = new Set(workspaces.archivedSessionIds)
  const valid = id => owners.has(id) && !archived.has(id) && Object.hasOwn(sessions, id) && sessions[id].origin !== 'subagent'
  const nodes = new Map()
  function get(id) {
    if (!nodes.has(id)) {
      nodes.set(id, { id, session: sessions[id], children: [], ...activityOf(id, sessions, statuses, projections, failures), parent: null, size: 0,
        collapsed: views.get(id)?.collapsed ?? !expand, selected: id === selected, containsSelection: false })
    }
    return nodes.get(id)
  }
  for (const { id, source, order } of edges) {
    if (!valid(id) || !valid(source) || owners.get(id) !== owners.get(source) || id === source) continue
    const node = get(id)
    node.creator = source
    if (views.get(id)?.detached || node.parent) continue
    const parent = get(source)
    node.order = order
    node.parent = parent
    parent.children.push(node)
  }
  // Bound traversal even if a damaged file contains a cycle or an impossible depth.
  function visit(node, depth, root) {
    if (depth > 2) return false
    node.root = root
    node.depth = depth
    node.children.sort((a, b) => (views.get(a.id)?.rank ?? Infinity) - (views.get(b.id)?.rank ?? Infinity)
      || a.order - b.order || a.id.localeCompare(b.id))
    for (const child of node.children) {
      if (!visit(child, depth + 1, root)) return false
      node.size += 1 + child.size
      node.failedBelow ||= child.failed || child.failedBelow
      node.pendingBelow ||= child.pending || child.pendingBelow
      node.unreadBelow ||= child.unread || child.unreadBelow
      node.runningBelow += Number(child.running) + child.runningBelow
      node.containsSelection ||= child.selected || child.containsSelection
    }
    return true
  }
  for (const node of nodes.values()) {
    if (!node.parent && !visit(node, 0, node)) return new Map()
  }
  for (const [id, node] of nodes) if (!node.root) nodes.delete(id)
  return nodes
}

// Keep native group order (including pins). The first visible family member anchors
// its tree. Only backfill a paginated family when at least one member is mounted.
export function arrange(ids, nodes, peers) {
  const rows = []
  const drawn = new Set()
  function add(node, hidden) {
    if (drawn.has(node.id)) return
    drawn.add(node.id)
    rows.push({ id: node.id, node, hidden })
    for (const child of node.children) add(child, hidden || node.collapsed)
  }
  for (const id of ids) {
    const node = nodes.get(id)
    if (node?.root.size) add(node.root, false)
    else rows.push({ id, hidden: false })
  }
  if (!peers) return rows
  // Only permute ranked root slots within one project. Keep each subtree together.
  const blocks = []
  const groups = new Map()
  for (const row of rows) {
    if (row.node?.parent) { blocks.at(-1).push(row); continue }
    const peer = peers.get(row.id)
    if (peer && peer.parent === null && peer.rank !== undefined) {
      const key = JSON.stringify([peer.workspace, Boolean(peer.pinned)])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(blocks.length)
    }
    blocks.push([row])
  }
  for (const slots of groups.values()) {
    const sorted = slots.map(i => blocks[i]).sort((a, b) => peers.get(a[0].id).rank - peers.get(b[0].id).rank)
    slots.forEach((i, j) => { blocks[i] = sorted[j] })
  }
  return blocks.flat()
}
