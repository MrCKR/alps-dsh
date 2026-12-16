import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

function git(cwd, args, input, allowDifference = false) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--literal-pathspecs', ...args], {
      cwd, windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024,
      encoding: 'buffer', env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error && !(allowDifference && error.code === 1 && !error.killed)) {
        reject(new Error(stderr.toString().trim() || error.message))
      } else resolve(stdout)
    })
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(input)
  })
}

async function regularFile(cwd, path) {
  let current = cwd
  try {
    for (const part of path.split('/')) {
      current = join(current, part)
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) throw new Error('Symlink paths are not supported')
      if (stat.isDirectory()) continue
      if (!stat.isFile() || current !== join(cwd, path)) throw new Error('Expected a file')
      return true
    }
    throw new Error('Expected a file, not a directory')
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function readDiff(cwd, { path, staged, commit, baseCommit }) {
  const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index',
    '--submodule=short', '--unified=3', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ']
  if (commit != null || baseCommit != null) {
    const revision = value => {
      if (typeof value !== 'string' || !/^[a-f0-9]{4,64}$/i.test(value)) throw new Error('Invalid commit')
      return `${value}^{commit}`
    }
    const target = revision(commit)
    if (baseCommit != null) return git(cwd, ['diff', ...flags, revision(baseCommit), target, '--', path])
    const history = await git(cwd, ['rev-list', '--parents', '-1', target, '--'])
    const [hash, parent] = history.toString().trim().split(' ')
    return parent ? git(cwd, ['diff', ...flags, parent, hash, '--', path])
      : git(cwd, ['diff-tree', '--root', '--no-commit-id', '-p', ...flags, hash, '--', path])
  }
  const exists = !staged && await regularFile(cwd, path)
  const raw = await git(cwd, ['diff', ...flags, ...(staged ? ['--cached'] : []), '--', path])
  if (exists && !raw.length && (await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', path])).length) {
    return git(cwd, ['diff', '--no-index', ...flags, '--', '/dev/null', path], undefined, true)
  }
  return raw
}

function parse(raw) {
  const text = raw.toString('utf8')
  const header = text.split('\n@@ ', 1)[0]
  const binary = /^Binary files /m.test(header)
  const hunks = []
  const special = /^(?:diff --(?:cc|combined)|\* Unmerged|(?:new file|deleted file|old|new) mode (?:120|160)|index .* (?:120|160))/m.test(header)
  if (binary || special || !Buffer.from(text).equals(raw)) return { binary, hunks }
  let hunk, oldLine, newLine, count = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ') && hunk) throw new Error('Expected one file')
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[2])
      hunk = { header: line, oldStart: oldLine, newStart: newLine, lines: [] }
      hunks.push(hunk)
    } else if (hunk && line.startsWith('\\ ')) {
      hunk.lines.at(-1).noNewline = true
    } else if (hunk && line) {
      const kind = line[0]
      if (!' +-'.includes(kind)) throw new Error('Unexpected Git diff format')
      if (++count > 20000) throw new Error('Diff exceeds 20,000 lines')
      hunk.lines.push({ kind, text: line.slice(1), oldLine: kind === '+' ? null : oldLine++, newLine: kind === '-' ? null : newLine++ })
    }
  }
  const added = /^new file mode (100[67]\d\d)/m.exec(header)?.[1]
  const deleted = /^deleted file mode (100[67]\d\d)/m.exec(header)?.[1]
  return { binary, hunks, added, deleted }
}

// Rebuild one forward patch against the actual source (index or worktree).
// Omitted removals become context. Omitted insertions never enter the target.
function makePatch(req, diff) {
  const hunk = Number.isInteger(req.hunk) && diff.hunks[req.hunk]
  if (!hunk) throw new Error('Invalid hunk')
  if (req.lines !== undefined && (!Array.isArray(req.lines) || !req.lines.length || req.lines.length > hunk.lines.length ||
    req.lines.some(i => !Number.isInteger(i) || !['+', '-'].includes(hunk.lines[i]?.kind)))) throw new Error('Invalid line selection')
  const selected = req.lines && new Set(req.lines)
  const reverse = req.action !== 'stage'
  const create = reverse ? diff.deleted : diff.added
  const remove = reverse ? diff.added : diff.deleted
  const body = []
  let source = 0, target = 0, eof = false
  for (const [index, line] of hunk.lines.entries()) {
    let kind = line.kind
    if (reverse && kind !== ' ') kind = kind === '+' ? '-' : '+'
    if (selected && !selected.has(index)) {
      if (kind === '+') continue
      kind = ' '
    }
    if (kind !== '+') source++
    if (kind !== '-') {
      if (eof) throw new Error('Select the complete change at end of file')
      eof = line.noNewline
      target++
    }
    body.push(kind + line.text)
    if (line.noNewline) body.push('\\ No newline at end of file')
  }
  const start = reverse ? hunk.newStart : hunk.oldStart
  const offset = source ? start - 1 : start
  const from = JSON.stringify(`a/${req.path}`), to = JSON.stringify(`b/${req.path}`)
  const removing = remove && !target
  return [`diff --git ${from} ${to}`,
    ...(create ? [`new file mode ${create}`] : removing ? [`deleted file mode ${remove}`] : []),
    `--- ${create ? '/dev/null' : from}`, `+++ ${removing ? '/dev/null' : to}`,
    `@@ -${offset + Number(!!source)},${source} +${offset + Number(!!target)},${target} @@`, ...body, ''].join('\n')
}

export async function diffRequest(cwd, req) {
  const { op, path, staged = false, action } = req
  if (!['diff', 'patch'].includes(op) || typeof staged !== 'boolean' || typeof path !== 'string' ||
    /[\\:\x00-\x1f]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..' || /^\.git$/i.test(p))) throw new Error('Invalid diff request')
  const history = req.commit != null || req.baseCommit != null
  if (op === 'patch' && (history || !(staged ? ['unstage'] : ['stage', 'discard']).includes(action) ||
    (action === 'discard' && req.confirmed !== true))) throw new Error('Invalid patch action or confirmation')
  const raw = await readDiff(cwd, req)
  const version = createHash('sha256').update(JSON.stringify([cwd, path, staged])).update(raw).digest('hex')
  const diff = parse(raw)
  if (op === 'diff') return { version, ...diff, changed: !!raw.length, readOnly: history || !diff.hunks.length }
  if (req.version !== version) throw new Error('Diff has changed. Refresh before applying changes.')
  const patch = makePatch(req, diff)
  await git(cwd, ['apply', '--whitespace=nowarn', ...(action === 'discard' ? [] : ['--cached']), '-'], patch)
  return { ok: true }
}
