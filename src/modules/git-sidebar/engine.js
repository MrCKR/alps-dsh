import { execFile } from 'node:child_process'
import { lstat, readdir, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'

// The workspace's Git configuration (including credential helpers and filters)
// must be trusted. Never take a command, shell fragment or Git option from RPC.
const flags = ['--no-pager', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false']
const redact = text => text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
function git(cwd, args, { input, local = false, codes = [] } = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' + (local ? ':file' : '') }
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(?:_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS)?)$/i.test(key)) delete env[key]
  }
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...flags, ...args], { cwd, env, shell: false, windowsHide: true,
      timeout: 120000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error && !codes.includes(error.code)) {
        reject(new Error(redact((stderr || stdout || error.message).trim()).slice(-4096)))
      } else resolve({ stdout, stderr })
    })
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(input)
  })
}
const read = async (cwd, args, options) => (await git(cwd, args, options)).stdout
async function run(cwd, args, options) {
  const { stdout, stderr } = await git(cwd, args, options)
  return { output: redact([stdout.trim(), stderr.trim()].filter(Boolean).join('\n')) }
}
function check(ok, message = 'Git 参数无效') {
  if (!ok) throw new Error(message)
}
function text(value, max = 4096) {
  check(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'))
  return value
}
function ref(value) {
  text(value, 512)
  check(!/^[-./]|[.\/]$|\.\.|\/\.|\.lock(?:\/|$)|\/\/|@\{|[\x00-\x20\x7f~^:?*\[\\]|^@$/.test(value), '无效 Git 引用')
  return value
}
function remoteName(value) {
  check(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(ref(value)), '无效远程名称')
  return value
}
function inside(root, target) {
  const rel = path.relative(root, target)
  check(rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel), '路径超出工作区')
}
function parts(value) {
  const list = text(value).split('/')
  check(list.every(s => s && !/[\\:\0]/.test(s) && !/^(?:\.|\.\.|\.git|git~1)$/i.test(s) &&
    (process.platform !== 'win32' || !/[. ]$|^(?:nul|con|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(s))), '无效相对路径')
  return list
}
async function stat(file) {
  try { return await lstat(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
async function directory(root, repo, create = false) {
  let dir = root
  if (repo === '.') return dir
  for (const component of parts(repo)) {
    dir = path.join(dir, component)
    const entry = await stat(dir)
    if (!entry && create) continue
    check(entry?.isDirectory() && !entry.isSymbolicLink(), '目录不存在或为链接')
    inside(root, await realpath(dir))
  }
  return dir
}
async function inspect(root, repo) {
  const dir = await directory(root, repo)
  const marker = await stat(path.join(dir, '.git'))
  check(marker && !marker.isSymbolicLink(), '不是 Git 仓库根目录')
  const [top, gitDir, common] = (await read(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])).trimEnd().split(/\r?\n/)
  check(!path.relative(dir, await realpath(top)), '工作树路径不匹配')
  for (const file of [gitDir, common]) inside(root, await realpath(file))
  return { dir, gitDir }
}
export async function repoRoot(root, repo = '.') {
  return (await inspect(await realpath(root), repo)).dir
}

const ignored = new Set(['.git', 'node_modules', '.venv', '.pnpm-store', '__pycache__', '.cache'])
async function discover(root) {
  const queue = ['.'], repos = []
  let truncated = false
  for (let i = 0; i < queue.length; i++) {
    const repo = queue[i]
    let entries
    try { entries = await readdir(path.join(root, repo), { withFileTypes: true }) }
    catch { truncated = true; continue }
    if (entries.some(e => e.name === '.git')) {
      try { await inspect(root, repo); repos.push(repo) } catch { truncated = true }
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || ignored.has(e.name)) continue
      if (queue.length >= 4096 || repo.split('/').length >= 10) { truncated = true; continue }
      queue.push(repo === '.' ? e.name : `${repo}/${e.name}`)
    }
  }
  return { repos, truncated }
}
async function status(dir, gitDir) {
  const lines = (await read(dir, ['status', '--porcelain=v2', '--branch', '-z', '-uall', '--renames'])).split('\0')
  const result = { branch: '', head: '', upstream: '', ahead: 0, behind: 0,
    merging: !!await stat(path.join(gitDir, 'MERGE_HEAD')),
    rebasing: !!(await stat(path.join(gitDir, 'rebase-merge')) || await stat(path.join(gitDir, 'rebase-apply'))), files: [] }
  for (let i = 0; i < lines.length && lines[i]; i++) {
    const line = lines[i]
    if (line.startsWith('# ')) {
      const [, key, value, behind] = line.split(' ')
      if (key === 'branch.head' && value !== '(detached)') result.branch = value
      if (key === 'branch.oid' && value !== '(initial)') result.head = value
      if (key === 'branch.upstream') result.upstream = value
      if (key === 'branch.ab') { result.ahead = Number(value); result.behind = -Number(behind) }
      continue
    }
    if (line.startsWith('? ')) {
      result.files.push({ path: line.slice(2), x: '?', y: '?', conflict: false })
      continue
    }
    const type = line[0], count = { 1: 8, 2: 9, u: 10 }[type]
    check(count, '无法解析 Git 状态')
    const [x, y] = line.slice(2, 4).replaceAll('.', ' ')
    const file = { path: line.split(' ').slice(count).join(' '), x, y, conflict: type === 'u' }
    if (type === '2') file.oldPath = lines[++i]
    result.files.push(file)
  }
  return result
}
async function refs(dir) {
  const [names, remoteList, stashList] = await Promise.all([
    read(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']),
    read(dir, ['remote', '-v']), read(dir, ['stash', 'list', '--format=%gd%x00%gs'])
  ])
  const list = prefix => names.split(/\r?\n/).filter(s => s.startsWith(prefix)).map(s => s.slice(prefix.length))
  const remotes = remoteList.split(/\r?\n/).flatMap(line => {
    const match = /^([^\t]+)\t(.*) \(fetch\)$/.exec(line)
    return match ? [{ name: match[1], url: redact(match[2]) }] : []
  })
  const stashes = stashList.split(/\r?\n/).filter(Boolean).map(line => {
    const [ref, message] = line.split('\0')
    return { ref, message }
  })
  return { branches: list('refs/heads/'), remoteBranches: list('refs/remotes/').filter(s => !s.endsWith('/HEAD')), tags: list('refs/tags/'), remotes, stashes }
}
const format = '--format=%H%x00%P%x00%D%x00%an%x00%ae%x00%aI%x00%s'
async function history(dir, args, detail = false) {
  const data = (await read(dir, ['log', '-z', '--decorate=short', '--no-show-signature', format + (detail ? '%x00%B' : ''), ...args, '--'])).split('\0')
  const commits = []
  for (let i = 0; i < data.length && data[i]; i += detail ? 8 : 7) {
    const [hash, parents, refs, author, email, date, subject, message] = data.slice(i, i + 8)
    commits.push({ hash, parents: parents.split(' ').filter(Boolean), refs: refs.split(', ').filter(Boolean), author, email, date, subject,
      ...(detail ? { message: message.trimEnd() } : {}) })
  }
  return commits
}
async function graph(dir, { skip = 0, limit = 100 }) {
  check(Number.isSafeInteger(skip) && skip >= 0 && Number.isInteger(limit) && limit > 0 && limit <= 500)
  const commits = await history(dir, ['--all', '--topo-order', `--skip=${skip}`, `--max-count=${limit + 1}`])
  return { commits: commits.slice(0, limit), hasMore: commits.length > limit }
}
async function detail(dir, hash) {
  check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(text(hash)))
  const [commit] = await history(dir, ['-1', hash], true)
  check(commit, '找不到提交')
  const fields = (await read(dir, ['diff-tree', '--no-commit-id', '--root', '-r', '-M', '--name-status', '-z', ...commit.parents.slice(0, 1), hash, '--'])).split('\0')
  const files = []
  for (let i = 0; fields[i];) {
    const status = fields[i++][0]
    const oldPath = /[RC]/.test(status) ? fields[i++] : undefined
    files.push({ status, path: fields[i++], ...(oldPath ? { oldPath } : {}) })
  }
  return { ...commit, files }
}

// Resolve selections against a fresh status. In particular, never allow a
// directory pathspec or recursively delete an untracked directory.
async function changeFiles(dir, gitDir, { op, paths, side }) {
  check(Array.isArray(paths) && paths.length && paths.length <= 50000, '请选择文件')
  const current = await status(dir, gitDir)
  const files = new Map(current.files.map(file => [file.path, file]))
  const tracked = new Set(), untracked = [], deleted = []
  for (const file of new Set(paths)) {
    const components = parts(file)
    const item = files.get(file)
    check(item, '文件状态已变化，请刷新')
    const parent = components.slice(0, -1).join('/')
    if (parent && await stat(path.join(dir, parent))) await directory(dir, parent)
    const entry = await stat(path.join(dir, file))
    check(!entry?.isDirectory(), '不允许操作整个目录')
    if (op === 'discard') {
      check(!item.conflict && item.y !== ' ', '仅可放弃未暂存更改')
      if (item.y === '?') { untracked.push(path.join(dir, file)); continue }
    }
    if (op === 'resolve') {
      check(item.conflict && ['ours', 'theirs'].includes(side), '无效冲突选择')
      if ((side === 'ours' ? item.x : item.y) === 'D' || (side === 'ours' ? item.y : item.x) === 'A' && item.x !== item.y) {
        deleted.push(file)
        continue
      }
    }
    if (op === 'unstage' && item.x === 'R') { parts(item.oldPath); tracked.add(item.oldPath) }
    tracked.add(file)
  }
  const apply = (...args) => run(dir, ['--literal-pathspecs', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: [...tracked].join('\0') + '\0' })
  if (op === 'unstage') return apply('reset', '-q')
  if (op === 'discard') {
    const result = tracked.size ? await apply('restore', '--worktree') : { output: '' }
    for (const file of untracked) await unlink(file)
    return result
  }
  if (deleted.length) {
    const result = await run(dir, ['--literal-pathspecs', 'rm', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: deleted.join('\0') + '\0' })
    if (!tracked.size) return result
  }
  if (op === 'resolve') await apply('restore', '--worktree', `--${side}`)
  return apply('add', '-A')
}

async function endpoint(root, base, url) {
  text(url)
  check(!/^[\s-]|[\x00-\x1f\x7f]|::/.test(url), '无效仓库地址')
  if (/^(?:https?|ssh|git):\/\//i.test(url)) {
    const parsed = new URL(url)
    check(parsed.hostname && !parsed.hostname.startsWith('-') && !parsed.password && !/\s/.test(url), '无效仓库地址')
    return { url, local: false }
  }
  if (/^(?:[\w.-]+@)?[\w][\w.-]+:[^/\\\s][^\s]*$/.test(url)) return { url, local: false }
  check(!/^[a-z]+:|^[/\\]{2}/i.test(url) || /^[a-z]:[/\\]/i.test(url), '不支持该传输协议')
  const file = path.resolve(base, url)
  inside(root, file)
  const target = await realpath(file)
  inside(root, target)
  check((await stat(target)).isDirectory(), '无效本地仓库')
  return { url: target, local: true }
}
async function transfer(root, dir, { op, remote, branch }) {
  const state = await refs(dir)
  if (!remote) {
    const branchName = (await read(dir, ['branch', '--show-current'])).trim()
    const configured = branchName && (await read(dir, ['config', '--get', `branch.${branchName}.remote`], { codes: [1] })).trim()
    remote = configured || (state.remotes.length === 1 ? state.remotes[0].name : 'origin')
  }
  remoteName(remote)
  check(state.remotes.some(item => item.name === remote), '请先配置远程仓库')
  if (branch !== undefined) ref(branch)
  const send = async kind => {
    const push = kind === 'push'
    const urls = await read(dir, ['remote', 'get-url', '--all', ...(push ? ['--push'] : []), remote])
    const targets = await Promise.all(urls.trimEnd().split(/\r?\n/).map(url => endpoint(root, dir, url)))
    const options = push ? ['--set-upstream'] : kind === 'pull' ? ['--no-edit', '--no-rebase'] : []
    const refs = branch ? [push ? `HEAD:refs/heads/${branch}` : branch] : []
    return run(dir, [...(push ? ['-c', 'push.autoSetupRemote=true'] : []), kind, ...options, '--', remote, ...refs], { local: targets.some(t => t.local) })
  }
  if (op !== 'sync') return send(op)
  const pulled = await send('pull')
  const pushed = await send('push')
  return { output: `${pulled.output}\n${pushed.output}`.trim() }
}

/** All file paths use Git's slash-separated, repository-relative spelling. */
export async function execute(root, request) {
  check(request && typeof request === 'object' && !Array.isArray(request))
  root = await realpath(root)
  const { op, repo = '.', name, from, message, url } = request
  if (op === 'discover') return discover(root)
  if (op === 'init' || op === 'clone') {
    const target = await directory(root, repo, true)
    check(!await stat(path.join(target, '.git')), '目标已有 Git 仓库')
    if (op === 'init') return run(root, ['init', '--', target])
    const source = await endpoint(root, root, url)
    return run(root, ['clone', '--no-local', '--', source.url, target], source)
  }
  const { dir, gitDir } = await inspect(root, repo)
  switch (op) {
    case 'status': return status(dir, gitDir)
    case 'refs': return refs(dir)
    case 'graph': return graph(dir, request)
    case 'detail': return detail(dir, request.hash)
    case 'stage': case 'unstage': case 'discard': case 'resolve': return changeFiles(dir, gitDir, request)
    case 'commit': {
      const options = []
      if (request.amend === true) options.push('--amend')
      if (request.all === true) options.push('--all')
      return run(dir, ['commit', ...options, '-F', '-'], { input: text(message, 1024 * 1024) })
    }
    case 'undoCommit': return run(dir, ['reset', '--soft', 'HEAD~1', '--'])
    case 'fetch': case 'pull': case 'push': case 'sync': return transfer(root, dir, request)
    case 'createBranch': return run(dir, ['switch', '-c', ref(name), ...(from ? [ref(from)] : [])])
    case 'checkout': {
      const { branches, remoteBranches, tags } = await refs(dir)
      ref(name)
      if (branches.includes(name)) return run(dir, ['switch', name])
      if (remoteBranches.includes(name)) return run(dir, ['switch', '--track', name])
      check(tags.includes(name) || /^[a-f0-9]{7,64}$/i.test(name), '无效分支或提交')
      return run(dir, ['switch', '--detach', name])
    }
    case 'merge': return run(dir, ['merge', '--no-edit', ref(name)])
    case 'abortMerge': return run(dir, ['merge', '--abort'])
    case 'deleteBranch': return run(dir, ['branch', '-d', '--', ref(name)])
    case 'stash': return run(dir, ['stash', 'push', ...(request.includeUntracked === true ? ['-u'] : []), ...(message ? ['-m', text(message)] : [])])
    case 'stashApply': case 'stashPop': case 'stashDrop': {
      check(/^stash@\{\d{1,8}\}$/.test(text(request.ref)))
      return run(dir, ['stash', op.slice(5).toLowerCase(), request.ref])
    }
    case 'createTag': return run(dir, ['tag', ...(message ? ['-a', '-m', text(message)] : []), '--', ref(name), ...(from ? [ref(from)] : [])])
    case 'deleteTag': return run(dir, ['tag', '-d', '--', ref(name)])
    case 'addRemote': case 'setRemote': {
      const target = await endpoint(root, root, url)
      return run(dir, ['remote', op === 'addRemote' ? 'add' : 'set-url', remoteName(name), target.url])
    }
    case 'removeRemote': return run(dir, ['remote', 'remove', remoteName(name)])
    default: throw new Error('不支持的 Git 操作')
  }
}
