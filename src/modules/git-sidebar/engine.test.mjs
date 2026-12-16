// node --test src/modules/git-sidebar/engine.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execute, repoRoot } from './engine.js'

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'alps-git-'))
  const root = path.join(temp, 'workspace')
  await mkdir(root)
  const original = process.env
  process.env = { ...original, HOME: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Tester', GIT_COMMITTER_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  for (const key of Object.keys(process.env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_(?!NOSYSTEM))/.test(key)) delete process.env[key]
  }
  t.after(async () => {
    process.env = original
    assert.equal(path.dirname(temp), os.tmpdir())
    assert.ok(path.basename(temp).startsWith('alps-git-'))
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const call = (op, options = {}) => execute(root, { op, repo: 'project', ...options })
  await call('init')
  const file = name => path.join(root, 'project', name)
  const write = (name, value) => writeFile(file(name), value)
  const initial = async () => {
    await write('one', 'initial')
    await call('stage', { paths: ['one'] })
    await call('commit', { message: 'initial' })
    return call('status')
  }
  return { temp, root, call, file, write, initial }
}

test('repository pre-commit policy can reject a sidebar commit and preserve the index', async t => {
  const { file, call, write } = await fixture(t)
  await mkdir(file('.git/hooks'), { recursive: true })
  await writeFile(file('.git/hooks/pre-commit'), '#!/bin/sh\necho hook-rejected >&2\nexit 1\n', { mode: 0o755 })
  await write('one', 'change')
  await call('stage', { paths: ['one'] })
  await assert.rejects(call('commit', { message: 'blocked' }), /hook-rejected/)
  const state = await call('status')
  assert.equal(state.head, '')
  assert.equal(state.files[0].x, 'A')
})

test('discover nested repositories and reject traversal, links, option injection and non-root repositories', async t => {
  const { root, temp, call, file } = await fixture(t)
  await call('init', { repo: 'project/nested' })
  await symlink(temp, file('outside'), 'junction')
  assert.deepEqual(await call('discover'), { repos: ['project', 'project/nested'], truncated: false })
  assert.equal(await repoRoot(root, 'project'), await realpath(file('.')))
  for (const repo of ['..', '../project', '/project', 'C:/project', 'project/.git', 'project/../project', 'project/outside', '.']) {
    await assert.rejects(call('status', { repo }))
  }
  await assert.rejects(call('init', { repo: 'project/outside/new' }))
  for (const paths of [['..'], ['.git/config'], ['*'], [], ['one\0two']]) await assert.rejects(call('discard', { paths }))
  for (const name of ['--help', '-c', 'name:bad', 'a..b', 'a b', null]) await assert.rejects(call('createBranch', { name }))
  for (const url of ['ext::cmd', '--upload-pack=bad', 'file:///outside', '../', 'ssh://-bad/dir']) await assert.rejects(call('clone', { repo: 'copy', url }))
  await assert.rejects(call('detail', { hash: '--all' }))
  await assert.rejects(call('graph', { limit: -1 }))
  await assert.rejects(call('exec', { command: 'git status' }))
})

test('unborn HEAD, exact pathspecs, staged rename, commit graph, amend, undo and discard', async t => {
  const { call, write, file } = await fixture(t)
  assert.deepEqual(await call('graph'), { commits: [], hasMore: false })
  const name = '-空 格[1].txt'
  await write(name, 'original'); await write('-空 格1.txt', 'other')
  await call('stage', { paths: [name] })
  assert.deepEqual((await call('status')).files.map(f => f.x).sort(), ['?', 'A'])
  await call('unstage', { paths: [name] })
  assert.ok((await call('status')).files.every(f => f.y === '?'))
  await call('stage', { paths: [name] })
  await call('commit', { message: 'first\n\nbody' })
  const first = await call('status')
  assert.equal((await call('detail', { hash: first.head })).message, 'first\n\nbody')
  await rename(file(name), file('new'))
  await call('stage', { paths: [name, 'new'] })
  assert.equal((await call('status')).files.find(f => f.path === 'new').oldPath, name)
  await call('unstage', { paths: ['new'] })
  await call('stage', { paths: [name, 'new'] })
  await call('commit', { message: 'rename' })
  await call('commit', { message: 'updated', amend: true })
  const graph = await call('graph', { limit: 1 })
  assert.equal(graph.hasMore, true)
  assert.equal(graph.commits[0].subject, 'updated')
  assert.deepEqual(graph.commits[0].parents, [first.head])
  assert.equal((await call('graph', { skip: 1 })).commits[0].hash, first.head)
  assert.deepEqual((await call('detail', { hash: graph.commits[0].hash })).files, [{ path: 'new', status: 'R', oldPath: name }])
  await write('new', 'changed')
  await call('discard', { paths: ['new', '-空 格1.txt'] })
  assert.equal(await readFile(file('new'), 'utf8'), 'original')
  assert.deepEqual((await call('status')).files, [])
  await call('undoCommit')
  assert.equal((await call('status')).head, first.head)
})

test('branch, merge abort, conflict resolution, tags, stash apply/drop/pop', async t => {
  const { call, initial, write, file } = await fixture(t)
  const { branch } = await initial()
  await call('createBranch', { name: 'topic' })
  await write('one', 'topic')
  await call('commit', { all: true, message: 'topic' })
  await call('checkout', { name: branch })
  await write('one', 'main')
  await call('commit', { all: true, message: 'main' })
  await assert.rejects(call('merge', { name: 'topic' }))
  assert.equal((await call('status')).merging, true)
  await call('abortMerge')
  await assert.rejects(call('merge', { name: 'topic' }))
  assert.equal((await call('status')).files[0].conflict, true)
  await call('resolve', { paths: ['one'], side: 'theirs' })
  assert.equal(await readFile(file('one'), 'utf8'), 'topic')
  await call('commit', { message: 'merged' })
  assert.equal((await call('graph')).commits[0].parents.length, 2)
  await call('deleteBranch', { name: 'topic' })
  await call('createTag', { name: 'v1', message: 'release' })
  assert.deepEqual((await call('refs')).tags, ['v1'])
  await call('deleteTag', { name: 'v1' })
  await write('extra', 'content')
  const stash = { message: 'work', includeUntracked: true }
  const saved = await call('stash', stash)
  assert.deepEqual((await call('status')).files, [], saved.output)
  const [entry] = (await call('refs')).stashes
  assert.equal(entry.ref, 'stash@{0}')
  await call('stashApply', entry)
  await call('stashDrop', entry)
  await call('stash', stash)
  await call('stashPop', entry)
  assert.deepEqual((await call('refs')).stashes, [])
})

test('a modify/delete conflict can be resolved by accepting the deletion', async t => {
  const { call, initial, write, file } = await fixture(t)
  const { branch } = await initial()
  await call('createBranch', { name: 'remove' })
  assert.equal(path.basename(file('one')), 'one')
  await rm(file('one'))
  await call('commit', { all: true, message: 'remove' })
  await call('checkout', { name: branch })
  await write('one', 'local')
  await call('commit', { all: true, message: 'edit' })
  await assert.rejects(call('merge', { name: 'remove' }))
  await call('resolve', { paths: ['one'], side: 'theirs' })
  assert.deepEqual((await call('status')).files, [{ path: 'one', x: 'D', y: ' ', conflict: false }])
})

test('local bare remote, publish, clone, fetch, pull, sync and remove remote', async t => {
  const { root, call, initial, write } = await fixture(t)
  const { branch } = await initial()
  execFileSync('git', ['init', '--bare', '-q', `--initial-branch=${branch}`, 'upstream'], { cwd: root })
  const remote = { name: 'origin', url: 'upstream' }
  await call('addRemote', remote)
  await call('setRemote', remote)
  await call('push', { remote: 'origin', branch })
  await call('clone', { repo: 'copy', url: 'upstream' })
  await write('one', 'v2')
  await call('commit', { all: true, message: 'second' })
  await call('push')
  await call('fetch', { repo: 'copy' })
  assert.equal((await call('status', { repo: 'copy' })).behind, 1)
  await call('pull', { repo: 'copy' })
  await call('sync', { repo: 'copy' })
  assert.equal(await readFile(path.join(root, 'copy', 'one'), 'utf8'), 'v2')
  await call('removeRemote', remote)
  assert.deepEqual((await call('refs')).remotes, [])
})
