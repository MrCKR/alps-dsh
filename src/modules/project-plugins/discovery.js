import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const MANIFEST = 'package.json'
const MAX_BUNDLES = 32
const MAX_DIRECTORY_ENTRIES = 256
const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_PATCH_BYTES = 256 * 1024
const MAX_CLIENT_BYTES = 4 * 1024 * 1024
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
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

async function readFile(root, path, limit) {
  await checkPath(root, path, 'file')
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('Plugin file exceeds its size limit')
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) throw new Error('Plugin file changed during discovery')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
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

async function findPackages(directory) {
  try {
    await lstat(join(directory, MANIFEST))
    return [directory]
  } catch (error) {
    if (!missing(error)) throw error
  }
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length > MAX_DIRECTORY_ENTRIES) throw new Error('Too many entries in .dsh/.alps-dsh')
  const packages = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const candidate = join(directory, entry.name)
    try {
      await lstat(join(candidate, MANIFEST))
      packages.push(candidate)
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
  if (packages.length > MAX_BUNDLES) throw new Error('Too many project Bundles')
  return packages.sort()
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
  for (const root of await findPackages(directory)) {
    const label = relative(project, root).split(sep).join('/')
    try {
      const manifestText = await readFile(project, join(root, MANIFEST), MAX_MANIFEST_BYTES)
      const manifest = JSON.parse(manifestText)
      if (typeof manifest.name !== 'string' || manifest.name.length > 214 || !NAME.test(manifest.name)) {
        throw new Error('Invalid Bundle package name')
      }
      const patch = manifest.dsh?.bundle?.patch
      if (!patch) continue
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
      const patchFiles = typeof patch === 'string' ? [patch] : patch
      if (!Array.isArray(patchFiles) || !patchFiles.length || patchFiles.length > 12) {
        throw new Error('Expected dsh.bundle.patch to name one or more patch files')
      }
      const inputs = []
      for (const file of patchFiles) {
        const path = projectPath(root, file)
        const text = await readFile(root, path, MAX_PATCH_BYTES)
        inputs.push({ path, text })
      }
      const { rows, files = [] } = await parse(root, inputs, manifest)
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
      const revision = sha(JSON.stringify(contents))
      bundles.push({ id, name: manifest.name, revision, root, rows, ...(client ? { client } : {}) })
    } catch (error) {
      diagnostics.push(`${label}: ${error.message}`)
    }
  }
  return { bundles: bundles.filter(bundle => !duplicates.has(bundle.name)), diagnostics }
}

export function publicBundle({ id, name, revision, client }) {
  const entry = { id, name, revision }
  if (client) {
    const { source: _source, ...metadata } = client
    entry.client = metadata
  }
  return entry
}
