import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { createTreeHost, TREE_ROUTE } from './tree-host.js'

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
  return { ctx, start, registry, projects, warnings, dir, post, read, route: () => route, removed: () => removed, disable() { active = false } }
}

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
