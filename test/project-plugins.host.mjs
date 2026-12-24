import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { handleRequest } from '../src/modules/project-plugins/host.js'
import * as Alps from '../index.js'
import { discoverBundles } from '../src/modules/project-plugins/discovery.js'
import { compatibleManifest, mountBundle, parseBundle, retainProjectModuleHooks } from '../src/modules/project-plugins/native-host.js'
import { createProjectRuntime, resolveWorkspace } from '../src/modules/project-plugins/runtime.js'

async function fixture(root, name, content) {
  const project = join(root, name)
  const bundle = join(project, '.dsh', '.alps-dsh', 'fixture')
  await mkdir(join(bundle, 'sub'), { recursive: true })
  await writeFile(join(bundle, 'package.json'), JSON.stringify({
    name: '@local/project-fixture', version: '1.0.0', type: 'module', exports: { '.': './host.js', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', immediately: true } },
  }))
  await writeFile(join(bundle, 'cordis.patch.yml'), '- insert:\n    - id: fixture\n      name: "@local/project-fixture"\n      config:\n        text: ' + JSON.stringify(content) + '\n')
  await writeFile(join(bundle, 'sub', 'value.js'), `export function suffix() { return 'v1' }\n`)
  await writeFile(join(bundle, 'host.js'), `import { defineTool } from '@deepseek-ai/dsh-tools'
import { suffix } from './sub/value.js'
export const inject = ['tools', 'systemPrompt', 'projectPlugin']
export function apply(ctx, config) {
  const label = config.text + ':' + suffix()
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'project_fixture', description: 'Return the project fixture value.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{type:'text', text}] },
    execute: () => label,
  })))
  ctx.effect(() => ctx.systemPrompt.section({name:'project-fixture', order:1, text: label}))
  ctx.effect(() => ctx.projectPlugin.handle('inspect', params => ({
    workspaceRoot: ctx.projectPlugin.workspaceRoot,
    label,
    echo: params,
  })))
}
`)
  await writeFile(join(bundle, 'client.js'), `window.__ModuleLoader__.load({id:'@local/project-fixture',factory(){return {marker:${JSON.stringify(content)}}}})\n`)
  return { id: name, path: await realpath(project), sessionIds: [`${name}-session`] }
}

async function inspect(ctx, scope) {
  const key = scopeOf(scope)
  const assembly = await ctx.systemPrompt.assemble({ scope: key, signal: new AbortController().signal })
  return {
    tool: ctx.tools.get('project_fixture', key),
    section: assembly.sections.find(section => section.name === 'project-fixture')?.text,
  }
}

function post(sessionId, data) {
  return new Request('http://localhost/api/alps-dsh/project-plugins', {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ sessionId, ...data }),
  })
}

test('the built alps-dsh Host mounts and disposes the project route through its standard Config', async () => {
  const ctx = new Context()
  const registrations = new Map()
  try {
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    await ctx.plugin({ name: 'project-plugin-fixture-services', apply(scope) {
      scope.provide('profileContext', { dir: tmpdir() })
      scope.provide('agents', { list: () => [] })
      scope.provide('sessions', { get: () => undefined })
      scope.provide('workspaceRegistry', { list: () => [] })
      scope.provide('connection', { fetch: { register(options) {
        registrations.set(options.path, options.fetch)
        return () => registrations.delete(options.path)
      } } })
    } })
    const plugin = ctx.plugin(Alps, { rewindEnabled: false })
    await plugin
    await new Promise(resolve => setImmediate(resolve))
    const fetch = registrations.get('/api/alps-dsh/project-plugins')
    assert.equal(typeof fetch, 'function')
    const result = await fetch(post('unregistered-session', { action: 'list' }))
    assert.deepEqual(await result.json(), { status: 'unavailable', bundles: [] })
    await plugin.dispose()
    assert.equal(registrations.size, 0)
  } finally { await ctx.fiber.dispose() }
})

test('two native DSH Bundles with identical names register only in their respective Agent scopes', async () => {
  const parent = await realpath(tmpdir())
  const temporary = await mkdtemp(join(parent, 'alps-project-plugins-'))
  const ctx = new Context()
  let runtime
  try {
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    await ctx.plugin({ name: 'fixture-projections', apply(scope) {
      scope.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined, dispose: () => {} }) })
    } })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(NativeRegistry)
    const projects = await Promise.all([fixture(temporary, 'a', 'project A'), fixture(temporary, 'b', 'project B')])
    const scopes = projects.map(project => createScope(ctx, project.id))
    const other = createScope(ctx, 'other')
    const agents = new Map(projects.map((project, i) => {
      const id = project.sessionIds[0]
      return [id, { ctx: scopes[i].ctx, session: { id, header: { cwd: project.path } } }]
    }))
    const host = { sessions: { get: id => agents.get(id)?.session }, get() {}, workspaceRegistry: { list: () => projects } }
    const reports = []
    let installed
    const owner = ctx.plugin({ name: 'fixture-loader', inject: ['loader'], apply(moduleCtx) {
      installed = moduleCtx
    } })
    await owner
    const releaseHooks = retainProjectModuleHooks()
    runtime = createProjectRuntime({
      scan: root => discoverBundles(root, { parse: parseBundle, compatible: compatibleManifest }),
      mount: (agent, bundle, info) => mountBundle(installed, agent, bundle, info), report: error => reports.push(error),
    })
    for (const [id, agent] of agents) await runtime.attach(agent, await resolveWorkspace(host, id, agent.session))
    const signal = new AbortController().signal
    const call = async (id, body, status = 200) => {
      const result = await handleRequest(host, runtime, post(id, body), signal)
      const data = await result.json()
      assert.equal(result.status, status, JSON.stringify(data))
      return data
    }
    const [a, b] = projects.map(project => project.sessionIds[0])
    const alpha = await call(a, { action: 'list' })
    assert.equal(alpha.status, 'ready')
    if (reports.length) throw reports[0]
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, 'project A:v1')
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A:v1')
    assert.equal((await inspect(ctx, other.ctx)).section, undefined)
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B:v1')
    const [bundle] = alpha.bundles
    const sourceRequest = { action: 'source', bundleId: bundle.id, revision: bundle.revision,
      clientId: bundle.client.id, clientRevision: bundle.client.revision }
    assert.match((await call(a, sourceRequest)).source, /project A/)
    await call(b, sourceRequest, 400)

    // Host projectPlugin.handle RPC stays isolated to the owning session and workspace.
    const rpcReply = await call(a, { action: 'call', bundleId: bundle.id, method: 'inspect', params: { ok: 1 } })
    assert.deepEqual(rpcReply, {
      ok: true,
      result: { workspaceRoot: projects[0].path, label: 'project A:v1', echo: { ok: 1 } },
    })

    // Transitive ESM sub-module hot-reload: modify only ./sub/value.js without touching host.js.
    await writeFile(join(projects[0].path, '.dsh', '.alps-dsh', 'fixture', 'sub', 'value.js'), `export function suffix() { return 'v2' }\n`)
    await call(a, { action: 'list' })
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, 'project A:v2')
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A:v2')
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B:v1')

    // Subdirectory cwd session resolves to the owning registered workspace.
    const subDir = join(projects[0].path, 'packages', 'sub')
    await mkdir(subDir, { recursive: true })
    const subScope = createScope(ctx, 'a-sub')
    const subAgent = { ctx: subScope.ctx, session: { id: 'a-sub-session', header: { cwd: subDir } } }
    agents.set(subAgent.session.id, subAgent)
    const subWorkspace = await resolveWorkspace(host, subAgent.session.id, subAgent.session)
    assert.equal(subWorkspace?.id, projects[0].id)
    await runtime.attach(subAgent, subWorkspace)
    assert.equal(await (await inspect(ctx, subScope.ctx)).tool.execute({}), 'project A:v2')

    // Per-bundle toggle unmounts cleanly and re-enables cleanly.
    await call(a, { action: 'toggle', bundleId: bundle.id, enabled: false })
    assert.equal((await inspect(ctx, scopes[0].ctx)).tool, undefined)
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, undefined)
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B:v1')
    await call(a, { action: 'toggle', bundleId: bundle.id, enabled: true })
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A:v2')

    // Single-file plugin (.dsh/.alps-dsh/quick.mjs) loads without package.json or cordis.patch.yml and emits live watch events.
    const quickPath = join(projects[0].path, '.dsh', '.alps-dsh', 'quick.mjs')
    await writeFile(quickPath, `import { defineTool } from '@deepseek-ai/dsh-tools'
export const inject = ['tools', 'projectPlugin']
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'project_quick', description: 'Quick single-file tool.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: () => {
      ctx.projectPlugin.emit('tick', { n: 1 })
      return 'quick-ok'
    },
  })))
}
`)
    const afterQuick = await call(a, { action: 'list' })
    const quickTool = ctx.tools.get('project_quick', scopeOf(scopes[0].ctx))
    assert.equal(typeof quickTool?.execute, 'function')
    assert.equal(ctx.tools.get('project_quick', scopeOf(scopes[1].ctx)), undefined)
    const watchPromise = call(a, { action: 'watch', since: afterQuick.stateRev, eventSeq: afterQuick.eventSeq })
    assert.equal(await quickTool.execute({}), 'quick-ok')
    const eventFrame = await watchPromise
    assert.equal(eventFrame.changed, false)
    assert.equal(eventFrame.events.length, 1)
    assert.equal(eventFrame.events[0].event, 'tick')
    assert.deepEqual(eventFrame.events[0].data, { n: 1 })
    await rm(quickPath)
    await call(a, { action: 'list' })
    assert.equal(ctx.tools.get('project_quick', scopeOf(scopes[0].ctx)), undefined)

    await runtime.detach(subAgent)
    agents.delete(subAgent.session.id)

    const broken = join(projects[0].path, '.dsh', '.alps-dsh', 'broken')
    await mkdir(broken)
    await writeFile(join(broken, 'package.json'), JSON.stringify({
      name: '@local/broken-fixture', version: '1.0.0', type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(broken, 'cordis.patch.yml'), '- insert:\n    - id: broken\n      name: "@local/broken-fixture"\n')
    await writeFile(join(broken, 'index.js'), `export async function apply() { throw new Error('fixture rejected during startup') }`)
    assert.match((await call(a, { action: 'list' })).message, /fixture rejected during startup/)
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A:v2')
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B:v1')
    assert.match((await call(a, { action: 'list' })).message, /fixture rejected during startup/)
    assert.equal(reports.length, 1)
    await rm(broken, { recursive: true })
    await rm(join(projects[0].path, '.dsh', '.alps-dsh', 'fixture'), { recursive: true })
    assert.deepEqual((await call(a, { action: 'list' })).bundles, [])
    assert.equal((await inspect(ctx, scopes[0].ctx)).tool, undefined)
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, undefined)
    assert.equal((await inspect(ctx, scopes[1].ctx)).section, 'project B:v1')
    await call(a, sourceRequest, 400)
    await runtime.detach(agents.get(b))
    assert.equal((await inspect(ctx, scopes[1].ctx)).tool, undefined)
    assert.equal(reports.length, 1)
    releaseHooks()
  } finally {
    await runtime?.dispose()
    await ctx.fiber.dispose()
    if (dirname(temporary) === parent && basename(temporary).startsWith('alps-project-plugins-')) {
      await rm(temporary, { recursive: true, force: true })
    }
  }
})
