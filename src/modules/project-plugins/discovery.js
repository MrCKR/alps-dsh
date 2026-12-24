import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const MANIFEST = 'package.json'
const MAX_BUNDLES = 32
const MAX_DIRECTORY_ENTRIES = 256
const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_PATCH_BYTES = 256 * 1024
const MAX_CLIENT_BYTES = 4 * 1024 * 1024
const MAX_BUNDLE_FILES = 256
const MAX_BUNDLE_DEPTH = 8
const MAX_BUNDLE_TOTAL_BYTES = 16 * 1024 * 1024
const SKIPPED_DIRS = new Set(['node_modules', '.git'])
const SKIPPED_FILES = new Set(['.DS_Store', 'Thumbs.db'])
const TEXT_ASSET_EXTENSIONS = new Set(['.svg', '.json', '.css', '.txt', '.md', '.html'])
const MIME_TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.css': 'text/css',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.wasm': 'application/wasm',
}
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SINGLE_FILE = /^([a-z0-9][a-z0-9._-]*)\.(?:mjs|js)$/
const sha = value => createHash('sha256').update(value).digest('hex')

const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path

export function projectPath(root, path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(':') || isAbsolute(path)) {
    throw new Error('Expected a project-relative path')
  }
  const parts = path.replace(/^\.\//, '').split('/')
  if (parts.some(part => !part || part === '..' || part === '.' || /[\x00-\x1f]/.test(part))) {
    throw new Error('Expected a path within the Bundle')
  }
  return resolve(root, ...parts)
}

async function checkPath(root, path, kind) {
  const suffix = relative(pathKey(root), pathKey(path))
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
    throw new Error('Path is outside the Bundle')
  }
  let cursor = root
  const parts = relative(root, path).split(sep)
  for (const [index, part] of parts.entries()) {
    cursor = join(cursor, part)
    const stat = await lstat(cursor)
    const final = index === parts.length - 1
    if (stat.isSymbolicLink() || !(final && kind === 'file' ? stat.isFile() : stat.isDirectory())) {
      throw new Error('Plugin paths must use regular files and directories')
    }
  }
  if (pathKey(await realpath(path)) !== pathKey(path)) throw new Error('Plugin path resolves through an alias')
  return path
}

async function readBuffer(root, path, limit) {
  await checkPath(root, path, 'file')
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('Plugin file exceeds its size limit')
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) throw new Error('Plugin file changed during discovery')
    return bytes.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function readFile(root, path, limit) {
  const buffer = await readBuffer(root, path, limit)
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
}

function shouldSkipFile(name) {
  return SKIPPED_FILES.has(name) || name.endsWith('.swp') || name.endsWith('~')
}

async function walkDirectory(directory, baseRoot, depth, state) {
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length > MAX_DIRECTORY_ENTRIES) {
    throw new Error('Too many entries in project Bundle directory')
  }
  for (const entry of entries) {
    const name = entry.name
    if (SKIPPED_DIRS.has(name)) continue
    const entryPath = join(directory, name)
    const stat = await lstat(entryPath)
    if (stat.isSymbolicLink()) {
      throw new Error('Plugin paths must use regular files and directories')
    }
    if (stat.isDirectory()) {
      if (depth >= MAX_BUNDLE_DEPTH) {
        throw new Error('Project Bundle directory nesting exceeds limit')
      }
      await walkDirectory(entryPath, baseRoot, depth + 1, state)
      continue
    }
    if (!stat.isFile()) {
      throw new Error('Plugin paths must use regular files and directories')
    }
    if (shouldSkipFile(name)) continue
    if (state.files.length >= MAX_BUNDLE_FILES) {
      throw new Error('Project Bundle contains too many files')
    }
    if (stat.size > MAX_CLIENT_BYTES) {
      throw new Error('Plugin file exceeds its size limit')
    }
    state.totalBytes += stat.size
    if (state.totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      throw new Error('Project Bundle exceeds its total size limit')
    }
    if (pathKey(await realpath(entryPath)) !== pathKey(entryPath)) {
      throw new Error('Plugin path resolves through an alias')
    }
    const handle = await open(entryPath, 'r')
    let buffer
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_CLIENT_BYTES) {
        throw new Error('Plugin file exceeds its size limit')
      }
      const bytes = Buffer.alloc(info.size + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== info.size) throw new Error('Plugin file changed during discovery')
      buffer = bytes.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
    const rel = relative(baseRoot, entryPath).split(sep).join('/')
    state.files.push([rel, sha(buffer)])
  }
}

async function collectBundleSnapshot(project, root) {
  const state = { files: [], totalBytes: 0 }
  await checkPath(project, root, 'directory')
  await walkDirectory(root, root, 0, state)
  state.files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  return sha(JSON.stringify(state.files))
}

async function collectHelperSnapshot(project, directory, helperDirs) {
  if (!helperDirs.length) return ''
  const state = { files: [], totalBytes: 0 }
  for (const dir of [...helperDirs].sort()) {
    await checkPath(project, dir, 'directory')
    await walkDirectory(dir, directory, 1, state)
  }
  state.files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  return sha(JSON.stringify(state.files))
}

async function readLocaleMeta(root) {
  const locales = {}
  for (const lang of ['zh', 'en']) {
    try {
      const path = join(root, 'locale', `${lang}.json`)
      const text = await readFile(root, path, MAX_MANIFEST_BYTES)
      const parsed = JSON.parse(text)
      const meta = parsed?.meta
      if (!meta || typeof meta !== 'object') continue
      const entry = {}
      if (typeof meta.title === 'string' && meta.title) entry.title = meta.title.slice(0, 120)
      if (typeof meta.description === 'string' && meta.description) entry.description = meta.description.slice(0, 280)
      if (entry.title || entry.description) locales[lang] = entry
    } catch (error) {
      if (!missing(error)) {
        // Invalid optional locale JSON should not block Bundle loading.
      }
    }
  }
  return Object.keys(locales).length ? locales : undefined
}

export async function readBundleAsset(projectRoot, bundleRoot, assetPath) {
  const target = projectPath(bundleRoot, assetPath)
  await checkPath(projectRoot, target, 'file')
  const buffer = await readBuffer(bundleRoot, target, MAX_CLIENT_BYTES)
  const ext = extname(target).toLowerCase()
  const mimeType = MIME_TYPES[ext] ?? 'application/octet-stream'
  if (TEXT_ASSET_EXTENSIONS.has(ext)) {
    try {
      const data = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      return { mimeType, encoding: 'utf8', data }
    } catch {
      // Fall back to base64 if bytes are not valid UTF-8.
    }
  }
  return { mimeType, encoding: 'base64', data: buffer.toString('base64') }
}

function readClient(manifest) {
  const client = manifest.dsh?.client
  if (client === undefined) return undefined
  if (client?.platform !== 'web') throw new Error('Expected dsh.client.platform to be web')
  const exportTarget = manifest.exports?.['./client']
  const target = typeof exportTarget === 'object' ? exportTarget.import ?? exportTarget.default : exportTarget
  if (typeof target !== 'string') throw new Error('Missing ./client export')
  const stringList = (value, field) => {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== 'string' || !item || item.length > 200)) {
      throw new Error(`Invalid dsh.client.${field}`)
    }
    return [...new Set(value)]
  }
  if (client.immediately !== undefined && typeof client.immediately !== 'boolean') {
    throw new Error('Invalid dsh.client.immediately')
  }
  return {
    target, id: manifest.name, platform: 'web', immediately: client.immediately ?? false,
    inject: stringList(client.inject, 'inject'), external: stringList(client.external, 'external'),
  }
}

async function findCandidates(directory) {
  try {
    await lstat(join(directory, MANIFEST))
    return { singleRoot: true, items: [{ kind: 'package', path: directory }], helperDirs: [] }
  } catch (error) {
    if (!missing(error)) throw error
  }
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length > MAX_DIRECTORY_ENTRIES) throw new Error('Too many entries in .dsh/.alps-dsh')
  const items = []
  const helperDirs = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue
    const candidate = join(directory, entry.name)
    if (entry.isDirectory()) {
      try {
        await lstat(join(candidate, MANIFEST))
        items.push({ kind: 'package', path: candidate, dirName: entry.name })
      } catch (error) {
        if (!missing(error)) throw error
        helperDirs.push(candidate)
      }
      continue
    }
    if (entry.isFile() || entry.isSymbolicLink()) {
      const match = SINGLE_FILE.exec(entry.name)
      if (match) items.push({ kind: 'file', path: candidate, fileName: entry.name, stem: match[1] })
    }
  }
  if (items.length > MAX_BUNDLES) throw new Error('Too many project Bundles')
  items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { singleRoot: false, items, helperDirs }
}

async function hasRegularFile(path) {
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

export async function discoverBundles(project, { parse, compatible = () => undefined }) {
  const directory = join(project, '.dsh', '.alps-dsh')
  try {
    await checkPath(project, directory, 'directory')
  } catch (error) {
    if (missing(error)) return { bundles: [], diagnostics: [] }
    return { bundles: [], diagnostics: [error.message] }
  }
  const diagnostics = []
  const bundles = []
  const names = new Set()
  const duplicates = new Set()
  const { items, helperDirs } = await findCandidates(directory)
  let sharedDigest = ''
  if (items.some(item => item.kind === 'file') && helperDirs.length) {
    try {
      sharedDigest = await collectHelperSnapshot(project, directory, helperDirs)
    } catch (error) {
      diagnostics.push(`${relative(project, directory).split(sep).join('/')}: ${error.message}`)
    }
  }
  for (const item of items) {
    const label = relative(project, item.path).split(sep).join('/')
    try {
      if (item.kind === 'file') {
        const pkgName = `@project/${item.stem}`
        if (names.has(pkgName)) {
          duplicates.add(pkgName)
          throw new Error(`Duplicate Bundle name ${pkgName}`)
        }
        names.add(pkgName)
        const source = await readFile(project, item.path, MAX_CLIENT_BYTES)
        const id = sha(label).slice(0, 24)
        const revision = sha(JSON.stringify(['single-file', item.fileName, sha(source), sharedDigest]))
        const rows = [{ id: item.stem, name: pathToFileURL(item.path).href, config: {} }]
        bundles.push({
          id, name: pkgName, version: '0.0.0', revision, root: directory, rows,
          hasHost: true, hasClient: false, title: item.stem,
        })
        continue
      }
      const root = item.path
      const manifestText = await readFile(project, join(root, MANIFEST), MAX_MANIFEST_BYTES)
      const manifest = JSON.parse(manifestText)
      if (typeof manifest.name !== 'string' || manifest.name.length > 214 || !NAME.test(manifest.name)) {
        throw new Error('Invalid Bundle package name')
      }
      const patch = manifest.dsh?.bundle?.patch
      const bundleDecl = manifest.dsh?.bundle
      const hasClientDecl = manifest.dsh?.client !== undefined
      const explicitHostExport = typeof manifest.exports === 'string'
        || manifest.exports?.['.'] !== undefined
        || typeof manifest.main === 'string'
      const explicitHostBundle = bundleDecl === true
        || (typeof bundleDecl === 'object' && bundleDecl !== null && bundleDecl.patch === undefined)
      const hasDefaultIndex = !patch && !explicitHostExport && !explicitHostBundle && !hasClientDecl && bundleDecl !== false
        ? await hasRegularFile(join(root, 'index.js'))
        : false
      const wantsPatchlessHost = !patch && bundleDecl !== false && (explicitHostBundle || explicitHostExport || hasDefaultIndex)
      if (!patch && !wantsPatchlessHost && !hasClientDecl) continue
      if (names.has(manifest.name)) {
        duplicates.add(manifest.name)
        throw new Error(`Duplicate Bundle name ${manifest.name}`)
      }
      names.add(manifest.name)
      if (typeof manifest.version !== 'string' || !manifest.version || manifest.version.length > 100) {
        throw new Error('Invalid Bundle version')
      }
      const id = sha(label).slice(0, 24)
      const blocked = compatible(manifest)
      if (blocked) throw new Error(blocked)
      const inputs = []
      let rows = []
      let files = []
      if (patch) {
        const patchFiles = typeof patch === 'string' ? [patch] : patch
        if (!Array.isArray(patchFiles) || !patchFiles.length || patchFiles.length > 12) {
          throw new Error('Expected dsh.bundle.patch to name one or more patch files')
        }
        for (const file of patchFiles) {
          const path = projectPath(root, file)
          const text = await readFile(root, path, MAX_PATCH_BYTES)
          inputs.push({ path, text })
        }
        const parsed = await parse(root, inputs, manifest)
        rows = parsed.rows ?? []
        files = parsed.files ?? []
      } else if (wantsPatchlessHost) {
        const rawTarget = typeof manifest.exports === 'string'
          ? manifest.exports
          : (manifest.exports?.['.'] ?? manifest.main ?? './index.js')
        const relEntry = typeof rawTarget === 'object' && rawTarget ? (rawTarget.import ?? rawTarget.default) : rawTarget
        const entryFile = projectPath(root, relEntry ?? './index.js')
        const rawCfg = bundleDecl && typeof bundleDecl === 'object' ? bundleDecl.config : undefined
        const config = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {}
        rows = [{ id: manifest.name, name: pathToFileURL(entryFile).href, config }]
        files = [entryFile]
      }
      const contents = [manifestText, ...inputs.map(({ text }) => text)]
      for (const file of new Set(files)) contents.push(await readFile(root, file, MAX_CLIENT_BYTES))
      const declaration = readClient(manifest)
      let client
      if (declaration) {
        const { target, ...fields } = declaration
        const source = await readFile(root, projectPath(root, target), MAX_CLIENT_BYTES)
        const revision = sha(source)
        client = { ...fields, revision, source }
        contents.push(revision)
      }
      contents.push(await collectBundleSnapshot(project, root))
      const locales = await readLocaleMeta(root)
      const title = typeof manifest.dsh?.title === 'string' && manifest.dsh.title ? manifest.dsh.title.slice(0, 120) : undefined
      const description = typeof manifest.description === 'string' && manifest.description ? manifest.description.slice(0, 280) : undefined
      const revision = sha(JSON.stringify(contents))
      bundles.push({
        id, name: manifest.name, version: manifest.version, revision, root, rows,
        hasHost: rows.length > 0, hasClient: Boolean(client),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(locales ? { locales } : {}),
        ...(client ? { client } : {}),
      })
    } catch (error) {
      diagnostics.push(`${label}: ${error.message}`)
    }
  }
  return { bundles: bundles.filter(bundle => !duplicates.has(bundle.name)), diagnostics }
}

export function publicBundle({ id, name, version, revision, enabled, title, description, locales, hasHost, hasClient, client }) {
  const entry = {
    id, name, revision,
    ...(version !== undefined ? { version } : {}),
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(locales !== undefined ? { locales } : {}),
    hasHost: hasHost ?? false,
    hasClient: hasClient ?? Boolean(client),
  }
  if (client) {
    const { source: _source, ...metadata } = client
    entry.client = metadata
  }
  return entry
}
