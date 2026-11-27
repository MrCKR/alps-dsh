import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// Verify the Cordis service declarations independently of React rendering.
test('native sidebar registration declares the services used by its draft actions', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./client.js', import.meta.url))],
    bundle: true, write: false, format: 'cjs', platform: 'browser',
    external: ['react'], loader: { '.css': 'text' },
  })
  const output = { exports: {} }
  const calls = []
  vm.runInNewContext(outputFiles[0].text, { module: output,
    async fetch(path, init) {
      calls.push([path, init.method, JSON.parse(init.body)])
      return Response.json({ drafts: [] })
    },
    require: name => {
      assert.equal(name, 'react')
      return { createElement() {} }
    },
  })
  const { inject, apply } = output.exports
  let face
  const services = {
    locale: { register() {}, bind: () => key => key },
    sidebarRight: { mounted: { getSnapshot: () => 'session-a' } },
    sidebarRightTabs: { register() {} },
    slots: { inject: (_slot, register) => register(), register(options) { face = options.inject() } },
    remote: {
      commands: { async execute() { assert.fail('Background drafts must not execute conversation commands') } },
      workspaceFiles: { async *changes(session, path) {
        calls.push([session, path])
        yield { ok: true, value: { kind: 'ready' } }
      } },
    },
  }
  apply(new Proxy({ effect: run => run() }, {
    get(target, name) {
      if (name in target) return target[name]
      assert.ok(inject.includes(name), `Service ${name} was accessed without inject`)
      return services[name]
    },
  }))
  assert.equal(face.save, undefined)
  assert.ok(!inject.includes('remote.commands'))
  const signal = new AbortController().signal
  assert.equal((await face.draft('session-a', { action: 'list' }, signal)).drafts.length, 0)
  await face.watch('session-a', '.alps-dsh/ui-prototypes', signal, frame => assert.equal(frame.kind, 'ready'))
  assert.deepEqual(calls, [
    ['api/alps-dsh/ui-prototype/drafts', 'POST', { sessionId: 'session-a', request: { action: 'list' } }],
    ['session-a', '.alps-dsh/ui-prototypes'],
  ])
})
