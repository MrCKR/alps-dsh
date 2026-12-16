import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { diffRequest } from './diff-host.js'

function fixture(t, text) {
  const cwd = mkdtempSync(join(tmpdir(), 'alps-diff-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const path = '测试 [1].txt'
  const file = join(cwd, path)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.hooksPath', '.git/no-hooks')
  const write = value => writeFileSync(file, value)
  const commit = () => {
    git('add', '-A')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'test')
    return git('rev-parse', 'HEAD').trim()
  }
  if (text != null) write(text)
  const root = text != null && commit()
  const diff = (args = {}) => diffRequest(cwd, { op: 'diff', path, ...args })
  const patch = ({ version }, action, lines, hunk = 0) => diff({ op: 'patch', version, action, staged: action === 'unstage', confirmed: true, hunk, lines })
  return { diff, patch, write, commit, root, file, git, index: () => git('show', `:${path}`), work: () => readFileSync(file, 'utf8') }
}

test('stage, unstage and discard individual lines in a later hunk', async t => {
  const original = '0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n'
  const { diff, patch, write, work, index } = fixture(t, original)
  write(`start\n${original}A\nB\n`)
  const result = await diff()
  assert.equal(result.hunks.length, 2)
  await patch(result, 'stage', [4], 1)
  assert.equal(index(), original + 'B\n')
  await patch(await diff({ staged: true }), 'unstage', [3])
  assert.equal(index(), original)
  await patch(await diff(), 'discard', [3], 1)
  assert.equal(work(), `start\n${original}B\n`)
  await patch(await diff(), 'discard')
  assert.equal(work(), original + 'B\n')
})

test('whole replacement without final newline, historical comparisons and root', async t => {
  const { diff, patch, write, index, commit, root } = fixture(t, 'old')
  write('new')
  await patch(await diff(), 'stage')
  assert.equal(index(), 'new')
  await patch(await diff({ staged: true }), 'unstage')
  assert.equal(index(), 'old')
  commit()
  write('last')
  const hash = commit()
  const history = await diff({ commit: hash })
  assert.equal(history.readOnly, true)
  assert.equal(history.hunks[0].lines[0].text, 'new')
  assert.equal((await diff({ commit: hash, baseCommit: root })).hunks[0].lines[0].text, 'old')
  assert.equal((await diff({ commit: root })).hunks[0].lines[0].kind, '+')
  await assert.rejects(diff({ op: 'patch', commit: hash, action: 'stage' }), /Invalid patch/)
})

test('untracked file, partial new file and deletion', async t => {
  const { diff, patch, write, file, index, work, commit } = fixture(t)
  write('A\nB\n')
  await patch(await diff(), 'stage', [1])
  assert.equal(index(), 'B\n')
  await patch(await diff({ staged: true }), 'unstage')
  assert.equal((await diff({ staged: true })).changed, false)
  commit()
  unlinkSync(file)
  await patch(await diff(), 'discard', [0])
  assert.equal(work(), 'A\n')
  unlinkSync(file)
  await patch(await diff(), 'stage')
  await patch(await diff({ staged: true }), 'unstage', [1])
  assert.equal(index(), 'B\n')
})

test('partial replacement keeps CRLF and unaffected lines intact', async t => {
  const { diff, patch, write, index, work } = fixture(t, 'x\r\ny\r\nz\r\n')
  write('a\r\nb\r\nz\r\n')
  await patch(await diff(), 'stage', [1, 2])
  assert.equal(index(), 'x\r\na\r\nz\r\n')
  await patch(await diff({ staged: true }), 'unstage', [1])
  assert.equal(index(), 'x\r\ny\r\na\r\nz\r\n')
  await patch(await diff(), 'discard')
  assert.equal(work(), index())
})

test('Git converts worktree CRLF when core.autocrlf is enabled', async t => {
  const { diff, patch, write, index, work, git } = fixture(t, 'old\n')
  git('config', 'core.autocrlf', 'true')
  write('new\r\n')
  await patch(await diff(), 'stage')
  assert.equal(index(), 'new\n')
  write('changed\r\n')
  await patch(await diff(), 'discard')
  assert.equal(work(), 'new\r\n')
})

test('discard selected untracked lines and delete only when all discarded', async t => {
  const { diff, patch, write, work } = fixture(t)
  write('left\nright\n')
  await patch(await diff(), 'discard', [0])
  assert.equal(work(), 'right\n')
  await patch(await diff(), 'discard')
  assert.throws(work, { code: 'ENOENT' })
})

test('stale views, invalid selection, path traversal, binary files and confirmation', async t => {
  const { diff, patch, write, work } = fixture(t, 'before\n')
  write('after\n')
  const result = await diff()
  await assert.rejects(patch(result, 'stage', [10]), /Invalid line/)
  await assert.rejects(diff({ op: 'patch', action: 'discard', version: result.version, hunk: 0 }), /confirmation/)
  await assert.rejects(diff({ path: '../x' }), /Invalid diff/)
  await assert.rejects(diff({ commit: '--stat' }), /Invalid commit/)
  write('other\n')
  await assert.rejects(patch(result, 'discard'), /changed/)
  assert.equal(work(), 'other\n')
  write('a\0b')
  assert.equal((await diff()).binary, true)
})
