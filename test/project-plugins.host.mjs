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
import { compatibleManifest, mountBundle, parseBundle } from '../src/modules/project-plugins/native-host.js'
import { createProjectRuntime, resolveWorkspace } from '../src/modules/project-plugins/runtime.js'

async function fixture(root, name, content) {
  const project = join(root, name)
  const bundle = join(project, '.dsh', '.alps-dsh', 'fixture')
  await mkdir(bundle, { recursive: true })
  await writeFile(join(bundle, 'package.json'), JSON.stringify({
    name: '@local/project-fixture', version: '1.0.0', type: 'module', exports: { '.': './host.js', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', immediately: true } },
  }))
  await writeFile(join(bundle, 'cordis.patch.yml'), '- insert:\n    - id: fixture\n      name: "@local/project-fixture"\n      config:\n        text: ' + JSON.stringify(content) + '\n')
  await writeFile(join(bundle, 'host.js'), `import { defineTool } from '@deepseek-ai/dsh-tools'
export const inject = ['tools', 'systemPrompt']
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'project_fixture', description: 'Return the project fixture value.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{type:'text', text}] },
    execute: () => config.text,
  })))
  ctx.effect(() => ctx.systemPrompt.section({name:'project-fixture', order:1, text: config.text}))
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
    runtime = createProjectRuntime({
      scan: root => discoverBundles(root, { parse: parseBundle, compatible: compatibleManifest }),
      mount: (agent, bundle) => mountBundle(installed, agent, bundle), report: error => reports.push(error),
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
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, 'project A')
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A')
    assert.equal((await inspect(ctx, other.ctx)).section, undefined)
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B')
    const [bundle] = alpha.bundles
    const sourceRequest = { action: 'source', bundleId: bundle.id, revision: bundle.revision,
      clientId: bundle.client.id, clientRevision: bundle.client.revision }
    assert.match((await call(a, sourceRequest)).source, /project A/)
    await call(b, sourceRequest, 400)

    const broken = join(projects[0].path, '.dsh', '.alps-dsh', 'broken')
    await mkdir(broken)
    await writeFile(join(broken, 'package.json'), JSON.stringify({
      name: '@local/broken-fixture', version: '1.0.0', type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(broken, 'cordis.patch.yml'), '- insert:\n    - id: broken\n      name: "@local/broken-fixture"\n')
    await writeFile(join(broken, 'index.js'), `export async function apply() { throw new Error('fixture rejected during startup') }`)
    assert.match((await call(a, { action: 'list' })).message, /fixture rejected during startup/)
    assert.equal(await (await inspect(ctx, scopes[0].ctx)).tool.execute({}), 'project A')
    assert.equal(await (await inspect(ctx, scopes[1].ctx)).tool.execute({}), 'project B')
    assert.match((await call(a, { action: 'list' })).message, /fixture rejected during startup/)
    assert.equal(reports.length, 1)
    await rm(broken, { recursive: true })
    await rm(join(projects[0].path, '.dsh', '.alps-dsh', 'fixture'), { recursive: true })
    assert.deepEqual((await call(a, { action: 'list' })).bundles, [])
    assert.equal((await inspect(ctx, scopes[0].ctx)).tool, undefined)
    assert.equal((await inspect(ctx, scopes[0].ctx)).section, undefined)
    assert.equal((await inspect(ctx, scopes[1].ctx)).section, 'project B')
    await call(a, sourceRequest, 400)
    await runtime.detach(agents.get(b))
    assert.equal((await inspect(ctx, scopes[1].ctx)).tool, undefined)
    assert.equal(reports.length, 1)
  } finally {
    await runtime?.dispose()
    await ctx.fiber.dispose()
    if (dirname(temporary) === parent && basename(temporary).startsWith('alps-project-plugins-')) {
      await rm(temporary, { recursive: true, force: true })
    }
  }
})
