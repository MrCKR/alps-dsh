import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { createPanelModel } from './client/model.js'
import { MAX_TEXT, matchPrefix } from './contract.js'

const initial = {
  revision: 'r1', rules: [{ id: 'r', position: 'prefix', text: 'old' }],
  favorites: [{ id: 'f', text: 'global' }],
}

test('registers a session section with localized title, keys content by session and disposes both resources', async () => {
  const source = await readFile(new URL('./client.jsx', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: 'client.jsx', compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
  })
  const plugin = {}
  const react = { createElement: (type, props) => ({ type, props }) }
  runInNewContext(outputText, { exports: plugin, require: name => name === 'react' ? { default: react } : { Panel: 'panel', matchPrefix } })
  const cleanup = []
  let entry, render, dictionaries, matcher, inline
  plugin.apply({
    effect: setup => cleanup.push(setup()),
    uiConversation: { userText: { register(rule) { matcher = rule; return () => { matcher = null } } } },
    locale: {
      register(ns, dicts) { dictionaries = dicts; return () => { dictionaries = null } },
      bind: () => key => dictionaries.zh[key],
    },
    slots: {
      inject(slot, setup) { cleanup.push(setup()) },
      register(options, component) {
        if (options.name === 'conversation.user.text.node') { inline = options; return () => { inline = null } }
        entry = options; render = component; return () => { entry = null }
      },
    },
  })
  assert.equal(entry.label(), '会话规则')
  assert.equal(matcher.match, matchPrefix)
  assert.equal(matcher.id, inline.key)
  assert.equal(entry.name, 'conversation.session.panel.section')
  assert.notEqual(entry.id, 'environment')
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort())
  assert.equal(render({}), null)
  for (const sessionId of ['A', 'B']) assert.equal(render({ sessionId }).props.key, sessionId)
  for (const dispose of cleanup.reverse()) dispose()
  assert.equal(entry, null)
  assert.equal(matcher, null)
  assert.equal(inline, null)
  assert.equal(dictionaries, null)
})

async function fixture(t, handle, id = 'A') {
  const calls = []
  const model = createPanelModel(id, (body, signal) => {
    calls.push(body)
    return calls.length === 1 ? initial : handle(body, signal)
  })
  const unmount = model.mount()
  t.after(unmount)
  await tick()
  return { model, calls, unmount }
}

test('manual and global-favorite drafts stay independent, all writes use the returned revision', async t => {
  const { model, calls } = await fixture(t, (body) => {
    if (body.action === 'deleteFavorite') return { ...initial, favorites: [], revision: 'r2' }
    return { ...initial, revision: 'r3', favorites: [{ id: 'f2', text: 'edited' }] }
  })
  model.open()
  model.edit({ manual: 'manual' })
  model.edit({ source: 'favorites' })
  model.selectFavorite('f')
  model.edit({ favorites: 'edited', position: 'prefix' })
  assert.equal(model.snapshot().data.favorites[0].text, 'global')
  assert.equal(model.snapshot().draft.manual, 'manual')
  await model.deleteFavorite('f')
  assert.equal(model.snapshot().draft.favoriteId, '')
  assert.equal(model.snapshot().draft.favorites, 'edited')
  assert.equal(model.snapshot().data.rules.length, 1)
  await model.submit('addFavorite')
  await model.submit('saveRule')
  assert.equal(model.snapshot().draft, null)
  assert.deepEqual(calls, [
    { sessionId: 'A', action: 'get' },
    { sessionId: 'A', action: 'deleteFavorite', id: 'f', revision: 'r1' },
    { sessionId: 'A', action: 'addFavorite', text: 'edited', revision: 'r2' },
    { sessionId: 'A', action: 'saveRule', text: 'edited', position: 'prefix', revision: 'r3' },
  ])
})

test('opening favorites refreshes the global list while protecting a concurrent edit', async t => {
  const fresh = { revision: 'r2', favorites: [{ id: 'new', text: 'added' }], rules: [] }
  const { model } = await fixture(t, () => fresh)
  model.open(initial.rules[0])
  model.edit({ manual: 'my change' })
  await model.chooseSource('favorites')
  assert.equal(model.snapshot().data.favorites[0].text, 'added')
  assert.equal(model.snapshot().draft.id, undefined)
  assert.equal(model.snapshot().draft.manual, 'my change')
  assert.equal(model.snapshot().error.key, 'copyConflict')
})

test('blank means generate, nonempty means optimize, neither suggestion auto-saves', async t => {
  const { model, calls } = await fixture(t, () => ({ text: 'suggestion' }))
  model.open()
  model.edit({ manual: '  ' })
  await model.submit('saveRule')
  await model.submit('suggest')
  assert.deepEqual(calls[1], { sessionId: 'A', action: 'suggest', text: '', position: 'system' })
  assert.equal(model.snapshot().draft.manual, '  ')
  model.edit({ position: 'system' })
  await model.chooseSource('favorites')
  assert.equal(model.snapshot().draft.suggestion, 'suggestion')
  model.cancelSuggestion()
  assert.equal(model.snapshot().draft.suggestion, '')
  model.edit({ manual: 'input', position: 'prefix' })
  await model.submit('suggest')
  assert.deepEqual(calls[2], { sessionId: 'A', action: 'suggest', text: 'input', position: 'prefix' })
  await model.submit('saveRule')
  model.acceptSuggestion()
  assert.equal(model.snapshot().draft.manual, 'suggestion')
  assert.equal(model.snapshot().draft.suggestion, '')
  model.edit({ manual: 'x'.repeat(MAX_TEXT + 1) })
  await model.submit('saveRule')
  assert.equal(calls.length, 3)
})

test('closing a session or cancelling a suggestion drops even a late response that ignores abort', async t => {
  const pending = []
  const { model, calls, unmount } = await fixture(t, (body, signal) => new Promise(resolve => pending.push({ resolve, signal })))
  const other = await fixture(t, () => initial, 'B')
  model.open()
  const cancelled = model.submit('suggest')
  model.cancelSuggestion()
  const next = model.submit('suggest')
  pending[0].resolve({ text: 'late' })
  await cancelled
  assert.equal(model.snapshot().busy, 'suggest')
  assert.equal(model.snapshot().draft.suggestion, '')
  unmount()
  pending[1].resolve({ text: 'stale' })
  await next
  assert.ok(pending.every(({ signal }) => signal.aborted))
  assert.equal(model.snapshot().draft.suggestion, '')
  assert.equal(other.model.snapshot().draft, null)
  await other.model.deleteRule('r')
  assert.deepEqual(other.calls[1], { sessionId: 'B', action: 'deleteRule', id: 'r', revision: 'r1' })
  assert.ok(calls.every(body => body.sessionId === 'A'))
})

test('revision conflict refreshes without replaying a write or silently replacing a concurrent edit', async t => {
  const { model, calls } = await fixture(t, body => {
    if (body.action !== 'get') throw Object.assign(Error('stale'), { status: 409 })
    return { ...initial, revision: 'updated', rules: [{ ...initial.rules[0], text: 'theirs' }] }
  })
  model.open(initial.rules[0])
  model.edit({ manual: 'mine' })
  await model.submit('saveRule')
  assert.deepEqual(calls.slice(1), [
    { action: 'saveRule', sessionId: 'A', position: 'prefix', text: 'mine', revision: 'r1', id: 'r' },
    { action: 'get', sessionId: 'A' },
  ])
  const { data, draft, error } = model.snapshot()
  assert.equal(data.revision, 'updated')
  assert.equal(data.rules[0].text, 'theirs')
  assert.equal(draft.manual, 'mine')
  assert.equal(draft.id, undefined)
  assert.equal(error.key, 'copyConflict')
})

test('panel posts relative JSON and keeps drafts on server failures', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, ...init })
    return requests.length === 1 ? Response.json(initial) : Response.json({ error: 'Unavailable' }, { status: 503 })
  })
  const model = createPanelModel('A')
  t.after(model.mount())
  await tick()
  model.open(initial.rules[0])
  await model.submit('saveRule')
  assert.equal(requests[0].url, 'api/alps-dsh/session-prompts')
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].headers['Content-Type'], 'application/json')
  assert.equal(model.snapshot().draft.manual, 'old')
  assert.equal(model.snapshot().error.detail, 'Unavailable')
})
