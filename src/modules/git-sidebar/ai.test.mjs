import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { generate } from './ai-host.js'

const route = { provider: 'mock', model: 'offline' }
const request = { op: 'generate', action: 'message', ...route, language: 'en', prompt: 'Short title', convention: 'Team style' }

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ai-git-test-'))
  t.after(() => {
    assert.equal(dirname(cwd), tmpdir())
    rmSync(cwd, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })
  git('init', '--quiet')
  function stage(text) {
    writeFileSync(join(cwd, 'fixture'), text)
    git('add', 'fixture')
    writeFileSync(join(cwd, 'fixture'), 'unstaged secret')
  }
  const events = []
  const session = { id: 'offline-test', append: (...args) => events.push(args) }
  const calls = []
  const ctx = {
    sessionController: { async modelCatalog() {
      return { default: route, groups: [{ id: 'mock', models: [{ id: 'offline' }] }], routableProviders: ['mock'] }
    } },
    llm: { async prepareCall(config, signal) {
      calls.push(config)
      return { config, async *stream(options) {
        assert.equal(options.signal, signal)
        assert.equal(options.sessionId, session.id)
        assert.equal(events.at(-1)[0], 'alps/git-commit-request')
        assert.deepEqual(events.at(-1)[1].messages, options.messages)
        assert.match(options.system, /Short title/)
        assert.match(options.system, /Team style/)
        yield { type: 'reasoning-delta', text: 'private' }
        yield { type: 'text-delta', text: '```text\nfeat: ' }
        yield { type: 'text-delta', text: 'demo\n```' }
        yield { type: 'finish', reason: { kind: ctx.finish || 'stop' } }
      } }
    } },
  }
  return { ctx, events, calls, stage, run: overrides => generate(ctx, session, cwd, { ...request, ...overrides }) }
}

test('AI commit: discovery, invalid options and empty index never dispatch or log', async t => {
  const { run, calls, events } = fixture(t)
  assert.deepEqual(JSON.parse(await run({ action: 'models' })), { routes: [route], default: route })
  await assert.rejects(run({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(run({ action: undefined }), /Unknown/)
  await assert.rejects(run({ prompt: 'x'.repeat(4097) }), /Invalid/)
  await assert.rejects(run({ provider: 'stale' }), /available model/)
  await assert.rejects(run(), /Stage changes/)
  assert.deepEqual([calls, events], [[], []])
})

test('AI commit: only staged content, no concurrent generation, plain result', async t => {
  const { run, calls, events, stage } = fixture(t)
  stage('staged only')
  const result = run()
  await assert.rejects(run(), /Already generating/)
  assert.equal(await result, 'feat: demo')
  assert.deepEqual(calls, [{ ...route, maxTokens: 2048 }])
  const diff = events[0][1].messages[0].content[0].text
  assert.match(diff, /staged only/)
  assert.doesNotMatch(diff, /unstaged secret/)
})

test('AI commit: reject oversized diffs before inference and discard incomplete outputs', async t => {
  const { stage, ctx, calls, run } = fixture(t)
  stage('x'.repeat(70000))
  await assert.rejects(run(), /64 KiB/)
  assert.equal(calls.length, 0)
  stage('tiny')
  ctx.finish = 'max-tokens'
  await assert.rejects(run(), /complete commit/)
  ctx.finish = 'error'
  await assert.rejects(run(), /complete commit/)
})
