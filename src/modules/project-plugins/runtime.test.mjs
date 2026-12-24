import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverBundles, readBundleAsset } from './discovery.js'
import { createProjectRuntime, resolveWorkspace } from './runtime.js'
import { createProjectPluginStore } from './store.js'

const workspace = { root: '/fixture', id: 'workspace', key: '/fixture' }
const agent = { session: { id: 'session' } }
const signal = new AbortController().signal
const list = { action: 'list', sessionId: agent.session.id }

function bundle(id, revision = 'first') {
  return { id, name: id, revision, client: { id, revision, source: `client ${id}` } }
}

test('a failed Host revision is reported once and retried by an explicit reload or a new revision', async () => {
  const reports = []
  const mounted = []
  const disposed = []
  let bundles = [bundle('broken'), bundle('working')]
  const runtime = createProjectRuntime({
    scan: async () => ({ bundles, diagnostics: [] }),
    async mount(_agent, candidate) {
      mounted.push(candidate.id + '/' + candidate.revision)
      if (candidate.id === 'broken' && candidate.revision === 'first') throw null
      return async () => disposed.push(candidate.id)
    },
    report: error => reports.push(error.message),
  })
  try {
    await runtime.attach(agent, workspace)
    assert.match((await runtime.request(workspace, list, signal)).message, /broken: null/)
    const working = bundles[1]
    const source = await runtime.request(workspace, {
      action: 'source', bundleId: working.id, revision: working.revision,
      clientId: working.client.id, clientRevision: working.client.revision,
    }, signal)
    assert.equal(source.source, 'client working')
    assert.deepEqual(mounted, ['broken/first', 'working/first'])
    assert.equal(reports.length, 1)
    await runtime.request(workspace, { ...list, action: 'reload' }, signal)
    assert.deepEqual(mounted, ['broken/first', 'working/first', 'broken/first'])
    bundles = [bundle('broken', 'fixed'), working]
    const recovered = await runtime.request(workspace, list, signal)
    assert.equal(recovered.message, undefined)
    assert.equal(mounted.at(-1), 'broken/fixed')
  } finally {
    await runtime.dispose()
  }
  assert.deepEqual(disposed, ['working', 'broken'])
})

test('resolveWorkspace matches root, deepest nested workspace ancestor, and worktree sessionIds', async () => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'alps-ws-match-'))
  try {
    const outer = join(temp, 'repo')
    const inner = join(outer, 'apps', 'web')
    const innerSub = join(inner, 'src')
    const outerSub = join(outer, 'packages', 'core')
    const worktree = join(temp, 'external-worktree')
    const unregistered = join(temp, 'other')
    for (const dir of [innerSub, outerSub, worktree, unregistered]) await mkdir(dir, { recursive: true })
    const workspaces = [
      { id: 'ws-outer', title: 'Outer', path: outer, sessionIds: ['s-worktree'] },
      { id: 'ws-inner', title: 'Inner', path: inner, sessionIds: [] },
    ]
    const ctx = {
      sessions: { get: () => undefined },
      workspaceRegistry: { list: () => workspaces },
      get() {},
    }
    assert.equal((await resolveWorkspace(ctx, 's1', { header: { cwd: outer } }))?.id, 'ws-outer')
    assert.equal((await resolveWorkspace(ctx, 's2', { header: { cwd: outerSub } }))?.id, 'ws-outer')
    assert.equal((await resolveWorkspace(ctx, 's3', { header: { cwd: innerSub } }))?.id, 'ws-inner')
    assert.equal((await resolveWorkspace(ctx, 's-worktree', { header: { cwd: worktree } }))?.id, 'ws-outer')
    assert.equal(await resolveWorkspace(ctx, 's4', { header: { cwd: unregistered } }), undefined)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('discoverBundles hashes nested files, accepts client-only bundles, and readBundleAsset validates boundaries', async () => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'alps-discover-'))
  try {
    const project = join(temp, 'project')
    const bundleRoot = join(project, '.dsh', '.alps-dsh', 'ui-only')
    await mkdir(join(bundleRoot, 'sub'), { recursive: true })
    await mkdir(join(bundleRoot, 'locale'), { recursive: true })
    await writeFile(join(bundleRoot, 'package.json'), JSON.stringify({
      name: '@local/ui-only',
      version: '1.2.3',
      description: 'Client only test',
      exports: { './client': './client.js' },
      dsh: { client: { platform: 'web', immediately: true } },
    }))
    await writeFile(join(bundleRoot, 'client.js'), 'window.__ModuleLoader__.load({id:"@local/ui-only",factory(){return {apply(){}}}})\n')
    await writeFile(join(bundleRoot, 'sub', 'helper.js'), 'export const value = 1\n')
    await writeFile(join(bundleRoot, 'locale', 'zh.json'), JSON.stringify({ meta: { title: '界面插件', description: '中文描述' } }))
    await writeFile(join(bundleRoot, 'icon.svg'), '<svg/>')

    const first = await discoverBundles(project, { parse: () => { throw new Error('should not parse patchless bundle') } })
    assert.deepEqual(first.diagnostics, [])
    assert.equal(first.bundles.length, 1)
    assert.equal(first.bundles[0].hasHost, false)
    assert.equal(first.bundles[0].hasClient, true)
    assert.equal(first.bundles[0].locales?.zh?.title, '界面插件')

    await writeFile(join(bundleRoot, 'sub', 'helper.js'), 'export const value = 2\n')
    const second = await discoverBundles(project, { parse: () => { throw new Error('should not parse patchless bundle') } })
    assert.notEqual(second.bundles[0].revision, first.bundles[0].revision)

    const asset = await readBundleAsset(project, bundleRoot, 'icon.svg')
    assert.deepEqual(asset, { mimeType: 'image/svg+xml', encoding: 'utf8', data: '<svg/>' })
    await assert.rejects(() => readBundleAsset(project, bundleRoot, '../secret.txt'))

    const outside = join(temp, 'outside.txt')
    await writeFile(outside, 'secret')
    try {
      await symlink(outside, join(bundleRoot, 'escape.txt'))
      await assert.rejects(() => readBundleAsset(project, bundleRoot, 'escape.txt'))
    } catch (error) {
      if (error?.code !== 'EPERM') throw error
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('runtime supports persistent toggle, long-poll watch notifications, and Host call dispatch', async () => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'alps-store-'))
  let version = 'v1'
  const store = createProjectPluginStore(temp)
  const runtime = createProjectRuntime({
    store,
    watchTimeoutMs: 500,
    scan: async () => ({
      bundles: [{ id: 'b1'.padEnd(24, '0'), name: 'demo', revision: version, root: temp, rows: [] }],
      diagnostics: [],
    }),
    mount: async (_agent, candidate) => ({
      invoke: async (method, params) => `${candidate.revision}:${method}:${params?.x}`,
      dispose: async () => {},
    }),
  })
  const bundleId = 'b1'.padEnd(24, '0')
  try {
    await runtime.attach(agent, workspace)
    const initial = await runtime.request(workspace, list, signal)
    assert.equal(initial.bundles[0].enabled, true)

    const callRes = await runtime.request(workspace, { action: 'call', sessionId: agent.session.id, bundleId, method: 'echo', params: { x: 42 } }, signal)
    assert.deepEqual(callRes, { ok: true, result: 'v1:echo:42' })

    const waitPromise = runtime.request(workspace, { action: 'watch', sessionId: agent.session.id, since: initial.stateRev }, signal)
    version = 'v2'
    const toggled = await runtime.request(workspace, { action: 'toggle', sessionId: agent.session.id, bundleId, enabled: false }, signal)
    assert.equal(toggled.bundles[0].enabled, false)
    const waited = await waitPromise
    assert.equal(waited.changed, true)
    assert.notEqual(waited.stateRev, initial.stateRev)

    // Verify persistence in a second store instance pointing at the same profileDir.
    const reloadedStore = createProjectPluginStore(temp)
    assert.equal((await reloadedStore.disabledSet(workspace.id)).has(bundleId), true)

    await assert.rejects(
      () => runtime.request(workspace, { action: 'call', sessionId: agent.session.id, bundleId, method: 'echo' }, signal),
      /unavailable/,
    )
    const reenabled = await runtime.request(workspace, { action: 'toggle', sessionId: agent.session.id, bundleId, enabled: true }, signal)
    assert.equal(reenabled.bundles[0].enabled, true)
  } finally {
    await runtime.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})

test('discoverBundles supports single-file Host plugins with shared helpers and patchless package Bundles', async () => {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'alps-modes-'))
  try {
    const project = join(temp, 'project')
    const pluginDir = join(project, '.dsh', '.alps-dsh')
    await mkdir(join(pluginDir, '_lib'), { recursive: true })
    await mkdir(join(pluginDir, 'patchless'), { recursive: true })
    await writeFile(join(pluginDir, '_lib', 'helper.mjs'), 'export const tag = "h1"\n')
    await writeFile(join(pluginDir, 'quick-tool.mjs'), 'import { tag } from "./_lib/helper.mjs"\nexport function apply() { return tag }\n')
    await writeFile(join(pluginDir, 'patchless', 'package.json'), JSON.stringify({
      name: '@local/patchless',
      version: '0.1.0',
      type: 'module',
      exports: { '.': './index.js', './client': './client.js' },
      dsh: { bundle: { config: { mode: 'auto' } }, client: { platform: 'web' } },
    }))
    await writeFile(join(pluginDir, 'patchless', 'index.js'), 'export function apply() {}\n')
    await writeFile(join(pluginDir, 'patchless', 'client.js'), 'window.__ModuleLoader__.load({id:"@local/patchless",factory(){return {apply(){}}}})\n')

    const first = await discoverBundles(project, { parse: () => { throw new Error('unexpected patch parse') } })
    assert.deepEqual(first.diagnostics, [])
    const single = first.bundles.find(b => b.name === '@project/quick-tool')
    const patchless = first.bundles.find(b => b.name === '@local/patchless')
    assert.ok(single && single.hasHost && !single.hasClient)
    assert.equal(single.rows.length, 1)
    assert.ok(patchless && patchless.hasHost && patchless.hasClient)
    assert.deepEqual(patchless.rows[0].config, { mode: 'auto' })

    await writeFile(join(pluginDir, '_lib', 'helper.mjs'), 'export const tag = "h2"\n')
    const second = await discoverBundles(project, { parse: () => { throw new Error('unexpected patch parse') } })
    const singleAfter = second.bundles.find(b => b.name === '@project/quick-tool')
    assert.notEqual(singleAfter.revision, single.revision)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('runtime delivers sequenced Host emit events over watch without changing stateRev', async () => {
  let emitFn
  const bundleId = 'e1'.padEnd(24, '0')
  const runtime = createProjectRuntime({
    watchTimeoutMs: 500,
    scan: async () => ({
      bundles: [{ id: bundleId, name: 'events-demo', revision: 'r1', root: '/fixture', rows: [] }],
      diagnostics: [],
    }),
    mount: async (_agent, _bundle, options) => {
      emitFn = options.emit
      return { dispose: async () => {} }
    },
  })
  try {
    await runtime.attach(agent, workspace)
    const initial = await runtime.request(workspace, list, signal)
    assert.equal(initial.eventSeq, 0)
    const waiting = runtime.request(workspace, {
      action: 'watch', sessionId: agent.session.id, since: initial.stateRev, eventSeq: 0,
    }, signal)
    emitFn('status', { ok: true, count: 3 })
    const frame = await waiting
    assert.equal(frame.changed, false)
    assert.equal(frame.stateRev, initial.stateRev)
    assert.equal(frame.eventSeq, 1)
    assert.deepEqual(frame.events, [{ seq: 1, bundleId, event: 'status', data: { ok: true, count: 3 } }])
  } finally {
    await runtime.dispose()
  }
})

test('runtime reuses cached scan across attach, list and source while watcher is active', async () => {
  let scanCount = 0
  let revision = 'rev-1'
  let trigger
  let closedWatcher = false
  const mounted = []
  const secondAgent = { session: { id: 'session-2' } }
  const runtime = createProjectRuntime({
    scan: async () => {
      scanCount += 1
      return { bundles: [bundle('cached', revision)], diagnostics: [] }
    },
    mount: async (target, candidate) => {
      mounted.push(`${target.session.id}:${candidate.revision}`)
      return async () => {}
    },
    watchWorkspace: (_root, onChange) => {
      trigger = onChange
      return () => { closedWatcher = true }
    },
  })
  try {
    await runtime.attach(agent, workspace)
    assert.equal(scanCount, 1)
    assert.equal(typeof trigger, 'function')

    await runtime.attach(secondAgent, workspace)
    assert.equal(scanCount, 1)
    assert.deepEqual(mounted, ['session:rev-1', 'session-2:rev-1'])

    const listed = await runtime.request(workspace, { action: 'list', sessionId: secondAgent.session.id }, signal)
    assert.equal(scanCount, 1)
    assert.equal(listed.bundles[0].revision, 'rev-1')

    const source = await runtime.request(workspace, {
      action: 'source', sessionId: secondAgent.session.id,
      bundleId: 'cached', revision: 'rev-1', clientId: 'cached', clientRevision: 'rev-1',
    }, signal)
    assert.equal(scanCount, 1)
    assert.equal(source.source, 'client cached')

    revision = 'rev-2'
    trigger()
    await new Promise(resolve => setImmediate(resolve))
    await runtime.request(workspace, list, signal)
    assert.equal(scanCount, 2)
    assert.equal((await runtime.request(workspace, list, signal)).bundles[0].revision, 'rev-2')

    revision = 'rev-3'
    const reloaded = await runtime.request(workspace, { ...list, action: 'reload' }, signal)
    assert.equal(scanCount, 3)
    assert.equal(reloaded.bundles[0].revision, 'rev-3')
  } finally {
    await runtime.dispose()
  }
  assert.equal(closedWatcher, true)
})
