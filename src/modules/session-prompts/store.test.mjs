import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { openStore } from './store.js'

const signal = new AbortController().signal
const add = { action: 'add', text: 'alpha', position: 'prefix' }
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'alps-rule-store-'))
  t.after(async () => {
    assert.equal(dirname(dir), tmpdir())
    await rm(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'alps-dsh', 'session-prompts.json')
  let store = openStore(dir)
  const snap = (id = 's') => store.snapshot(id)
  const cmd = fields => ({ sessionId: 's', revision: snap().revision, ...fields })
  return {
    file, get store() { return store }, snap, cmd,
    reopen() { store = openStore(dir) },
    user: fields => store.write(cmd(fields), signal),
    ai: (fields, confirmed) => store.writeAI(cmd({ reason: 'why', ...fields }), signal, confirmed),
  }
}

test('v1 keeps old rules user-locked and migrates on the next successful write', async t => {
  const f = await fixture(t)
  const legacy = { id: 'old', position: 'system', text: 'legacy' }
  const favorites = [{ id: 'saved', text: 'saved text' }]
  const original = JSON.stringify({ version: 1, sessions: [{ sessionId: 's', rules: [legacy] }], favorites })
  await mkdir(dirname(f.file))
  await writeFile(f.file, original)
  f.reopen()
  assert.deepEqual(f.snap().rules, [{ ...legacy, author: 'user', locked: true }])
  assert.equal(f.snap().mode, 'auto')
  assert.equal(f.snap().undo, null)
  await assert.rejects(f.ai({ action: 'delete', id: 'old' }, true), /read-only/)
  assert.equal(await readFile(f.file, 'utf8'), original)
  const next = await f.user({ action: 'setMode', mode: 'off' })
  f.reopen()
  assert.deepEqual(f.snap(), next)
  assert.deepEqual(f.snap('other').favorites, favorites)
  assert.equal(f.store.mode('other'), 'auto')
  assert.equal(f.store.mode('s'), 'off')
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).version, 2)
})

test('legacy manual sessions disable automatic writes, preserving protected and user-owned rules', async t => {
  const f = await fixture(t)
  const original = { id: 'old', text: 'old', position: 'prefix', author: 'user', locked: false }
  const session = { sessionId: 's', generation: 5, mode: 'manual', rules: [
    { ...original, text: 'changed' }, { ...original, id: 'protected', author: 'ai', locked: true },
  ], undo: { id: 'undo', ruleId: 'old', action: 'update', before: original, index: 0, reason: 'edit' } }
  await mkdir(dirname(f.file))
  await writeFile(f.file, JSON.stringify({ version: 2, sessions: [session], favorites: [] }))
  f.reopen()
  assert.equal(f.snap().mode, 'off')
  assert.ok(f.snap().rules.every(r => r.author === 'user' && r.locked))
  await f.user({ action: 'setMode', mode: 'auto' })
  f.reopen()
  await f.user({ action: 'undo', id: 'undo' })
  assert.equal(f.snap().rules[0].text, 'old')
  for (const { id } of f.snap().rules) await assert.rejects(f.ai({ action: 'delete', id }, true), /read-only/)
})

test('user saves take ownership and invalidate the pending AI inverse', async t => {
  const f = await fixture(t)
  const { rules: [rule] } = await f.user({ action: 'saveRule', position: 'prefix', text: 'initial' })
  assert.equal(rule.author, 'user')
  assert.equal(rule.locked, true)
  const change = { action: 'update', id: rule.id, text: 'changed' }
  await assert.rejects(f.ai(change, true), /read-only/)
  await assert.rejects(f.user({ action: 'setLock', id: rule.id, locked: false }))
  const { rules: [, second], undo } = await f.ai(add)
  const edited = await f.user({ action: 'saveRule', id: second.id, position: 'system', text: 'mine' })
  assert.deepEqual(edited.rules[1], { id: second.id, text: 'mine', position: 'system', locked: true, author: 'user' })
  assert.equal(edited.undo, null)
  await assert.rejects(f.user({ action: 'undo', id: undo.id }), /unavailable/)
  await assert.rejects(f.ai({ action: 'delete', id: second.id }, true), /read-only/)
  await f.ai(add)
  assert.equal((await f.user({ action: 'deleteRule', id: rule.id })).undo, null)
})

test('system changes require confirmation and disabling AI management rejects all writes', async t => {
  const f = await fixture(t)
  const sys = { ...add, position: 'system' }
  await assert.rejects(f.ai(sys), /Confirmation/)
  const { rules: [{ id }] } = await f.ai(sys, true)
  const move = { action: 'update', id, position: 'prefix' }
  await assert.rejects(f.ai(move), /Confirmation/)
  await assert.rejects(f.ai({ action: 'delete', id }), /Confirmation/)
  await f.ai(move, true)
  await assert.rejects(f.ai({ ...move, position: 'system' }), /Confirmation/)
  await assert.rejects(f.user({ action: 'setMode', mode: 'manual' }))
  for (const confirmed of [undefined, 'true', 1, {}]) await assert.rejects(f.ai({ ...move, position: 'system' }, confirmed), /Confirmation/)
  await f.ai({ action: 'delete', id })
  await f.user({ action: 'setMode', mode: 'off' })
  await assert.rejects(f.ai(add, true), /disabled/)
  assert.equal(f.snap().rules.length, 0)
  assert.equal(f.store.mode('other'), 'auto')
  await f.user({ action: 'undo', id: f.snap().undo.id })
  assert.equal(f.snap().rules[0].id, id)
  assert.equal(f.store.mode('s'), 'off')
})

test('only the latest change can be undone, restores exact order after restart, and guards revisions', async t => {
  const f = await fixture(t)
  const first = await f.ai(add)
  const id = first.rules[0].id
  assert.deepEqual(first.rules[0], { id, text: 'alpha', position: 'prefix', author: 'ai', locked: false })
  const second = await f.ai({ ...add, text: 'beta' })
  const updated = await f.ai({ action: 'update', id, text: 'new', position: 'system' }, true)
  await assert.rejects(f.user({ action: 'undo', id: second.undo.id }), /unavailable/)
  await assert.rejects(f.user({ action: 'undo', id: updated.undo.id, revision: second.revision }), { status: 409 })
  f.reopen()
  assert.deepEqual(f.snap(), updated)
  const revert = await f.user({ action: 'undo', id: updated.undo.id })
  assert.deepEqual(revert.rules, second.rules)
  assert.equal(revert.undo, null)
  assert.notEqual(revert.revision, second.revision)
  const deleted = await f.ai({ action: 'delete', id })
  assert.equal(deleted.undo.text, 'alpha')
  assert.equal(deleted.undo.ruleId, id)
  await f.user({ action: 'addFavorite', text: 'favorite' })
  f.reopen()
  const restored = await f.user({ action: 'undo', id: deleted.undo.id })
  assert.deepEqual(restored.rules, second.rules)
  assert.equal(restored.favorites[0].text, 'favorite')
  assert.equal(restored.undo, null)
  const added = await f.ai({ ...add, text: 'gamma' })
  f.reopen()
  const final = await f.user({ action: 'undo', id: added.undo.id })
  assert.deepEqual(final.rules, second.rules)
  await assert.rejects(f.user({ action: 'undo', id: added.undo.id }), /unavailable/)
})

test('commands cannot forge privileges, touch other sessions or mutate state through a snapshot', async t => {
  const f = await fixture(t)
  const start = await f.ai(add)
  const { id } = start.rules[0]
  for (const cmd of [add, { action: 'writeAI' }, { action: 'constructor' },
    { action: 'saveRule', text: 'x', position: 'prefix', author: 'ai' },
    { action: 'saveRule', text: 'x', position: 'prefix', locked: false },
    { action: 'setMode', mode: 'bogus' }, { action: 'setLock', id, locked: 'false' },
  ]) await assert.rejects(f.user(cmd))
  for (const cmd of [{ ...add, text: ' alpha ' }, { ...add, text: '' }, { ...add, position: '' },
    { ...add, id: 'forged' }, { ...add, reason: ' ' }, { ...add, reason: 'a'.repeat(241) },
    { ...add, confirmed: true }, { action: 'update', id }, { action: 'delete', id, text: 'other' },
    { action: 'update', id, text: 'x', author: 'user' }, { action: 'update', id, locked: false },
    { action: 'setLock', id, locked: false }, { action: 'setMode', mode: 'auto' },
    { action: 'undo', id: start.undo.id }, { action: 'addFavorite', text: 'any' },
    { action: 'delete', id, sessionId: 'other', revision: f.snap('other').revision },
  ]) await assert.rejects(f.ai(cmd, true))
  const leaked = f.snap()
  leaked.rules[0].locked = true
  leaked.undo.text = 'forged'
  f.store.rules('s').pop()
  assert.deepEqual(f.snap(), start)
})

test('one writer serializes human and AI updates, stale approval and replay after undo fail', async t => {
  const f = await fixture(t)
  assert.equal(f.store.generation('s'), 0)
  const start = f.snap()
  const cmd = f.cmd({ ...add, reason: 'approved' })
  const first = f.store.writeAI(cmd, signal)
  cmd.text = 'mutated'
  const second = f.user({ action: 'setMode', mode: 'off' })
  const saved = await first
  assert.equal(saved.rules[0].text, 'alpha')
  await assert.rejects(second, { status: 409 })
  await f.user({ action: 'undo', id: saved.undo.id })
  await assert.rejects(f.ai({ ...add, revision: start.revision }, true), { status: 409 })
  await assert.rejects(f.store.writeAI(f.cmd({ ...add, reason: 'cancelled' }), AbortSignal.abort()), { name: 'AbortError' })
  await f.store.settled()
  f.reopen()
  assert.equal(f.snap().rules.length, 0)
  assert.equal(f.snap().undo, null)
  assert.equal(f.store.generation('s'), 2)
  await f.user({ action: 'addFavorite', text: 'fav' })
  assert.equal(f.store.generation('s'), 2)
  assert.equal(f.store.generation('other'), 0)
})

test('a failed atomic replacement publishes neither a rule nor an undo record', async t => {
  const f = await fixture(t)
  const initial = f.snap()
  // An existing directory at the destination makes rename fail on Windows and POSIX.
  await mkdir(f.file, { recursive: true })
  await assert.rejects(f.ai(add), error => error.syscall === 'rename')
  await f.store.settled()
  assert.deepEqual(f.snap(), initial)
  assert.deepEqual(await readdir(dirname(f.file)), ['session-prompts.json'])
})
