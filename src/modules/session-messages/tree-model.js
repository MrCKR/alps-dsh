// Pure presentation. Only session_create links belong here, never Fork or subagent ancestry.
export function forest({ sessions, workspaces, edges, views, expand, statuses, selected, projections }) {
  const owners = new Map()
  for (const workspace of workspaces.items) for (const id of workspace.sessionIds) owners.set(id, workspace.workspaceId)
  const archived = new Set(workspaces.archivedSessionIds)
  const valid = id => owners.has(id) && !archived.has(id) && Object.hasOwn(sessions, id) && sessions[id].origin !== 'subagent'
  const nodes = new Map()
  function get(id) {
    if (!nodes.has(id)) {
      const status = statuses.get(id)
      const running = (status?.running ?? sessions[id].running) || projections?.[id]?.values?.subagentCatalog?.some(
        child => statuses.get(child.id)?.running ?? sessions[child.id]?.running)
      const activity = status?.pendingInteraction ? 3 : running ? 2 : status?.completionUnread ? 1 : 0
      nodes.set(id, { id, session: sessions[id], children: [], activity, parent: null, size: 0, summary: 0,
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
    node.children.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    for (const child of node.children) {
      if (!visit(child, depth + 1, root)) return false
      node.size += 1 + child.size
      node.summary = Math.max(node.summary, child.activity, child.summary)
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
export function arrange(ids, nodes) {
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
  return rows
}
