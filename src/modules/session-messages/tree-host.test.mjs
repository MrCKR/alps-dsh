import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { createTreeHost, TREE_ROUTE } from './tree-host.js'
import { createCollaboration } from './collaboration.js'

async function fixture(t) {
  const base = await realpath(tmpdir())
  const dir = await mkdtemp(join(base, 'alps-session-tree-'))
  const projects = [{ sessionIds: ['root', 'a', 'b', 'c'] }, { sessionIds: ['other', 'elsewhere'] }]
  const registry = { list: () => projects, archivedSessionIds: [] }
  const warnings = []
  let active = true
  let removed = 0
  let current
  let route
  const ctx = { profileContext: { dir }, workspaceRegistry: registry, logger: { warn: value => warnings.push(value) },
    sessionController: { list: async () => ({ items: projects.flatMap(p => p.sessionIds.map(sessionId => ({ sessionId }))) }) },
    connection: { fetch: { register(entry) { route = entry; return () => { removed++ } } } } }
  t.after(async () => {
    await current?.dispose()
    assert.equal(dirname(dir), base)
    assert.equal(await realpath(dir), dir)
    await rm(dir, { recursive: true, force: true })
  })
  function start() {
    current = createTreeHost(ctx, () => active)
    return current
  }
  function post(body, headers = {}, options = {}) {
    return route.fetch(new Request('http://dsh.internal' + TREE_ROUTE, {
      method: 'POST', headers: { host: '127.0.0.1:57127', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify(body), ...options,
    }))
  }
  async function read(sessionIds, view, headers) {
    const response = await post({ sessionIds, view }, headers)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  projects[0].sessionIds.push('operator')
  const move = (id, parent) => current.move({ session_id: id, ...(parent === null ? { to_root: true } : { parent_id: parent }) },
    'operator', new AbortController().signal, () => {})
  return { ctx, start, registry, projects, warnings, dir, post, read, move, route: () => route, removed: () => removed, disable() { active = false } }
}

test('promote a live grandchild, create below it and preserve original creator across restarts', async t => {
  const f = await fixture(t)
  const tree = f.start()
  const { ctx } = f
  ctx.agents = { turnBoundaryOf: () => ({ lastTurn: 1 }) }
  ctx.permissionPresets = { defaultPreset: 'read-only', current: () => 'read-only', resolve: () => ({ sandbox: 'read-only' }) }
  const ids = ['a', 'b', 'c']
  ctx.sessionController.create = async () => ({ sessionId: ids.shift() })
  ctx.sessionController.resolveAgent = async id => ({ agent: { id, session: { header: {} } } })
  f.projects[0].path = '/project'
  const service = createCollaboration(ctx, () => true, { tree: () => tree, canCreate: () => true, inherit: () => true })
  t.after(() => service.dispose())
  let seq = 0
  const run = (id, name = 'create', args = {}) => service.execute(`session_${name}`, args, {
    agent: { id, session: { header: {} }, model: { current: () => undefined } }, callId: `call-${++seq}`, signal: new AbortController().signal })
  await run('root')
  await run('a')
  await assert.rejects(run('b'), /depth/)
  await f.read(['b'], { id: 'b', detached: true, collapsed: true })
  assert.deepEqual(await run('root', 'move', { session_id: 'b', parent_id: 'root' }),
    { session_id: 'b', parent_id: 'root', previous_parent_id: 'a', depth: 1 })
  assert.deepEqual((await f.read(['b'])).views, [{ id: 'b', detached: false, collapsed: true }])
  const result = await run('root', 'list', { created_by: 'a' })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].parent_id, 'root')
  assert.equal(result.items[0].depth, 1)
  assert.equal((await run('b')).session_id, 'c')
  await assert.rejects(run('c'), /depth/)
  await assert.rejects(run('b', 'move', { session_id: 'b', to_root: true }), /own session/)
  await assert.rejects(run('root', 'move', { session_id: 'b', parent_id: 'a', to_root: true }), /either/)
  assert.equal((await run('root', 'move', { session_id: 'b', to_root: true })).depth, 0)
  assert.equal(tree.get('c').depth, 1)
  await tree.dispose()
  const next = f.start()
  assert.deepEqual(next.get('b'), { source: null, creator: 'a', depth: 0, order: 2 })
  assert.equal(next.get('c').depth, 1)
  assert.equal((await f.move('b', 'root')).depth, 1)
  assert.equal(next.get('c').depth, 2)
  assert.equal(next.get('b').creator, 'a')
})

test('move independent roots, block cycles, stale moves, unavailable targets and excessive subtree depth', async t => {
  const f = await fixture(t)
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  assert.equal((await f.move('root', 'b')).depth, 1)
  assert.equal(tree.get('root').creator, null)
  assert.equal(tree.get('a').depth, 2)
  for (const args of [['root', 'a'], ['root', 'root'], ['root', 'b'], ['b', 'c'], ['a', 'other'], ['a', 'missing']]) {
    await assert.rejects(f.move(...args))
  }
  f.registry.archivedSessionIds.push('c')
  await assert.rejects(f.move('a', 'c'))
  f.registry.archivedSessionIds = []
  const release = tree.reserve('a')
  await assert.rejects(f.move('root', null), /progress/)
  release()
  assert.equal((await f.move('root', null)).depth, 0)
  assert.equal(tree.get('a').depth, 1)
  f.ctx.sessionController.list = async () => ({ items: [{ sessionId: 'a' }, { sessionId: 'c', origin: 'subagent' }] })
  await assert.rejects(f.move('a', 'c'))
  assert.equal(tree.get('a').source, 'root')
  assert.equal((await f.post({ sessionIds: ['a'], move: { id: 'a', parent: null } })).status, 400)
})

test('sort persists sibling and root ranks, rejects reparenting via HTTP and clears stale rank on move', async t => {
  const f = await fixture(t)
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  await tree.record('b', { source: 'root', depth: 1 })
  const sort = (sessionIds, sortParent) => f.post({ sessionIds, sortParent })
  assert.equal((await sort(['b', 'a'], 'root')).ok, true)
  assert.equal((await sort(['c', 'root'], null)).ok, true)
  assert.equal((await sort(['b', 'c'], 'root')).ok, false)
  assert.equal((await sort(['b', 'a'], null)).ok, false)
  assert.equal((await sort(['root', 'other'], null)).ok, false)
  assert.equal((await sort(['a', 'a'], 'root')).status, 400)
  assert.equal((await f.post({ sessionIds: ['a'], view: { id: 'a', rank: 3 } })).status, 400)
  await tree.dispose()
  const next = f.start()
  assert.deepEqual((await f.read(['a', 'b', 'root', 'c'])).views.map(v => v.rank), [1, 0, 1, 0])
  assert.equal(next.get('a').source, 'root')
  await f.move('a', 'b')
  assert.equal((await f.read(['a'])).views[0].rank, undefined)
})

test('tree records are synchronously visible, stable under duplicate calls and durable after disposal', async t => {
  const f = await fixture(t)
  const tree = f.start()
  assert.equal(f.route().path, '/api/alps-dsh/session-tree')
  assert.deepEqual(f.route().methods, ['POST'])
  assert.equal(f.route().requestBody, 'streaming')
  const first = tree.record('a', { source: 'root', depth: 1 })
  assert.deepEqual(tree.get('a'), { source: 'root', depth: 1, order: 1 })
  await Promise.all([first, tree.record('b', { source: 'root', depth: 1 }), tree.record('a', { source: 'other', depth: 1 })])
  tree.record('c', { source: 'b', depth: 2 })
  await tree.dispose()
  const next = f.start()
  assert.deepEqual(next.get('a'), { source: 'root', depth: 1, order: 1 })
  assert.deepEqual(next.get('b'), { source: 'root', depth: 1, order: 2 })
  assert.deepEqual(next.get('c'), { source: 'b', depth: 2, order: 3 })
  assert.deepEqual(await readdir(join(f.dir, 'alps-dsh')), ['session-tree.json'])
  assert.deepEqual(f.warnings, [])
})

test('child-only batches filter unrelated records, archived nodes, ambiguous and cross-project memberships', async t => {
  const f = await fixture(t)
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  await tree.record('elsewhere', { source: 'other', depth: 1 })
  await tree.record('b', { source: 'other', depth: 1 })
  await tree.record('c', { source: 'missing', depth: 1 })
  const batch = ['missing', 'a', 'a', 'b', 'c']
  const results = await f.read(batch)
  assert.deepEqual(results, { relations: [{ id: 'a', source: 'root', depth: 1, order: 1 }], views: [] })
  f.registry.archivedSessionIds = ['root', 'elsewhere']
  assert.deepEqual((await f.read([...batch, 'elsewhere'])).relations, [])
  f.registry.archivedSessionIds = []
  f.projects[1].sessionIds.push('a')
  assert.deepEqual((await f.read(batch)).relations, [])
})

test('concurrent view patches merge, survive a port change, and never erase the creation relation', async t => {
  const f = await fixture(t)
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  await Promise.all([f.read(['a'], { id: 'a', collapsed: true }), f.read(['a'], { id: 'a', detached: true })])
  await tree.dispose()
  const next = f.start()
  const state = await f.read(['a'], undefined, { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234' })
  assert.deepEqual(state.views, [{ id: 'a', collapsed: true, detached: true }])
  assert.equal(next.get('a').source, 'root')
  assert.equal(state.relations[0].source, 'root')
  assert.deepEqual((await f.read(['a'], { id: 'a', detached: false })).views, [{ id: 'a', collapsed: true, detached: false }])
  assert.deepEqual((await f.read(['root'])).views, [])
  f.registry.archivedSessionIds.push('a')
  assert.deepEqual(await f.read(['a']), { relations: [], views: [] })
  assert.equal((await f.post({ sessionIds: ['a'], view: { id: 'a', detached: true } })).ok, false)
  assert.deepEqual(f.warnings, [])
})

test('reject nonlocal, oversized, malformed and unauthorized writes before file creation', async t => {
  const f = await fixture(t)
  f.start()
  const payload = { sessionIds: ['a'], view: { id: 'a', collapsed: true } }
  for (const headers of [{ host: 'example.org' }, { origin: 'http://localhost:57127' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await f.post(payload, headers)).status, 403)
  }
  assert.equal((await f.post(payload, { 'content-type': 'text/plain' })).status, 415)
  for (const body of [{}, null, { sessionIds: Array(2049).fill('a') }, { sessionIds: ['../x'] }, { sessionIds: [3] }, { ...payload, extra: 1 }, 'x'.repeat(300000)]) {
    assert.equal((await f.post(body)).status, 400)
  }
  for (const view of [{ id: 'a' }, { id: 'a', other: true }, { id: 'a', collapsed: 'false' }, { id: 'b', detached: true }, null]) {
    assert.equal((await f.post({ ...payload, view })).status, 400)
  }
  assert.equal((await f.post({ sessionIds: ['missing'], view: { id: 'missing', collapsed: true } })).ok, false)
  assert.deepEqual(await readdir(f.dir), [])
})

test('disabled route denies requests, disposal cancels pending stream and unregisters exactly once', async t => {
  const f = await fixture(t)
  const tree = f.start()
  let cancelled = false
  const stalled = f.post(null, {}, { body: new ReadableStream({ cancel() { cancelled = true } }), duplex: 'half' })
  f.disable()
  assert.equal((await f.post({ sessionIds: [] })).ok, false)
  await tree.dispose()
  await tree.dispose()
  assert.equal(f.removed(), 1)
  assert.equal((await stalled).ok, false)
  assert.equal(cancelled, true)
  await tree.record('b', { source: 'root', depth: 1 })
  assert.equal(tree.get('b'), undefined)
  assert.deepEqual(await readdir(f.dir), [])
})

test('preserve unknown profile data and keep depth checks usable on storage failure', async t => {
  const f = await fixture(t)
  await mkdir(join(f.dir, 'alps-dsh'))
  const path = join(f.dir, 'alps-dsh', 'session-tree.json')
  const original = '{"version":2,"rows":[]}'
  await writeFile(path, original)
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  assert.equal(tree.get('a').depth, 1)
  await assert.rejects(f.move('a', null), /Storage unavailable/)
  assert.equal(tree.get('a').source, 'root')
  assert.equal((await f.post({ sessionIds: ['a'], view: { id: 'a', detached: true } })).ok, false)
  assert.deepEqual((await f.read(['a'])).views, [])
  assert.equal(await readFile(path, 'utf8'), original)
  assert.equal(f.warnings.length, 1)
})

test('profile directory links never redirect writes', async t => {
  const f = await fixture(t)
  const target = join(f.dir, 'other-data')
  await mkdir(target)
  await symlink(target, join(f.dir, 'alps-dsh'), process.platform === 'win32' ? 'junction' : 'dir')
  const tree = f.start()
  await tree.record('a', { source: 'root', depth: 1 })
  assert.equal(tree.get('a').source, 'root')
  assert.deepEqual(await readdir(target), [])
  assert.equal(f.warnings.length, 1)
})
