import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const electron = process.env.DSH_NODE_EXECUTABLE
if (process.argv[2] !== '--fixture') {
  test('built Gemini Web provider is opt-in and scoped to the module fiber', {
    skip: !electron || !process.env.DSH_INSTALL_DIR,
  }, () => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    delete env.NODE_TEST_CONTEXT
    const loader = new URL('../../../test/host-runtime-loader.mjs', import.meta.url)
    const result = spawnSync(electron, ['--import', loader.href, fileURLToPath(import.meta.url), '--fixture'], {
      env, stdio: 'inherit', timeout: 30000, windowsHide: true,
    })
    if (result.error) throw result.error
    assert.equal(result.status, 0)
  })
} else {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader')
  const { default: LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { default: Tools } = await import('@deepseek-ai/dsh-tools')
  const NativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const Alps = await import('../../../index.js')
  const ctx = new Context()
  const dir = mkdtempSync(join(tmpdir(), 'alps-gemini-host-'))
  const routes = new Map()
  const api = '/api/alps-dsh/gemini-web'
  try {
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    await ctx.plugin({ name: 'fixture-projections', apply(scope) {
      scope.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined, dispose: () => {} }) })
    } })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(NativeRegistry)
    await ctx.plugin({ name: 'test-local-gemini', apply(scope) {
      scope.provide('profileContext', {dir})
      scope.provide('connection', {fetch:{register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      }}})
    } })
    const options = { rewindEnabled:false, projectPluginsEnabled:false, workRecoveryEnabled:false, sessionMessagesEnabled:false }
    for (const config of [options, {...options,geminiWebEnabled:true}, {...options,geminiWebEnabled:true}]) {
      const plugin = ctx.plugin(Alps,config)
      await plugin
      await new Promise(resolve=>setImmediate(resolve))
      assert.equal(routes.has(api), !!config.geminiWebEnabled)
      assert.equal(ctx.llm.listProviders().length, config.geminiWebEnabled?1:0)
      assert.deepEqual(
        ctx.tools.getAll().map(t => t.name).sort(),
        config.geminiWebEnabled
          ? ['colab_launch', 'colab_logs', 'colab_status', 'colab_template', 'gemini_image_generate', 'gemini_music_generate', 'gemini_video_generate']
          : [],
      )
      if (config.geminiWebEnabled) {
        assert.deepEqual(await ctx.llm.listModels('gemini-web'),[])
        const origin='http://127.0.0.1:60510'
        const result=await routes.get(api).fetch(new Request(origin+api,{
          method:'POST',headers:{origin,'content-type':'application/json'},body:'{"action":"status"}',
        }))
        const {image, colab, ...snapshot}=await result.json()
        assert.deepEqual(snapshot,{profiles:[],error:'OFFLINE',accounts:[]})
        assert.equal(image.enabled,false)
        assert.equal(image.running,false)
        assert.ok(!Object.hasOwn(image,'key'))
        assert.equal(colab.enabled,false)
        assert.equal(colab.running,false)
        assert.ok(!Object.hasOwn(colab,'key'))
      }
      await plugin.dispose()
      assert.equal(routes.has(api),false)
      assert.equal(ctx.llm.listProviders().length,0)
      assert.equal(ctx.tools.getAll().length,0)
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir,{recursive:true,force:true})
  }
}
