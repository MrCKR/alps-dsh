import { registerHooks } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import { auditRows, leakedServices } from '@deepseek-ai/dsh-agent-preset-registry'
import { assertBundlePlatform, composeEntries, evaluatePluginCompatibility, loadOverlayPatches, prepareProfileEntries } from '@deepseek-ai/dsh-app-boot'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { projectPath } from './discovery.js'

const REVISION_PARAM = 'alps-project-revision'
const METHOD_NAME = /^[a-zA-Z0-9_.:/-]{1,128}$/
const MAX_EVENT_BYTES = 64 * 1024
const urlKey = value => process.platform === 'win32' ? value.toLowerCase() : value
const activeBundleRoots = new Map()
let hookRegistration
let hookListeners = 0

function rootPrefixUrl(root) {
  return urlKey(pathToFileURL(root.endsWith(sep) ? root : `${root}${sep}`).href)
}

function resolveWithRevision(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context)
  if (!activeBundleRoots.size || !context.parentURL?.includes(`${REVISION_PARAM}=`) || !resolved.url?.startsWith('file:')) {
    return resolved
  }
  let rev
  let target
  try {
    rev = new URL(context.parentURL).searchParams.get(REVISION_PARAM)
    if (!rev) return resolved
    target = new URL(resolved.url)
  } catch {
    return resolved
  }
  if (target.searchParams.has(REVISION_PARAM)) return resolved
  const cleanUrl = new URL(target.href)
  cleanUrl.search = ''
  cleanUrl.hash = ''
  const cleanHref = urlKey(cleanUrl.href)
  if (cleanHref.includes('/node_modules/')) return resolved
  let owned = false
  for (const prefix of activeBundleRoots.keys()) {
    if (cleanHref.startsWith(prefix)) {
      owned = true
      break
    }
  }
  if (!owned) return resolved
  target.searchParams.set(REVISION_PARAM, rev)
  return { ...resolved, url: target.href }
}

function ensureHook() {
  if (!hookRegistration && typeof registerHooks === 'function') {
    hookRegistration = registerHooks({ resolve: resolveWithRevision })
  }
}

function maybeDeregisterHook() {
  if (hookRegistration && hookListeners === 0 && activeBundleRoots.size === 0) {
    const current = hookRegistration
    hookRegistration = undefined
    current.deregister?.()
  }
}

/** Keep the transitive ESM revision-propagation hook active while project plug-ins run. */
export function retainProjectModuleHooks() {
  hookListeners += 1
  ensureHook()
  let released = false
  return () => {
    if (released) return
    released = true
    hookListeners = Math.max(0, hookListeners - 1)
    maybeDeregisterHook()
  }
}

function retainBundleRoot(root) {
  const prefix = rootPrefixUrl(root)
  ensureHook()
  activeBundleRoots.set(prefix, (activeBundleRoots.get(prefix) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = (activeBundleRoots.get(prefix) ?? 1) - 1
    if (count <= 0) activeBundleRoots.delete(prefix)
    else activeBundleRoots.set(prefix, count)
    maybeDeregisterHook()
  }
}

export function compatibleManifest(manifest) {
  assertBundlePlatform(manifest.dsh?.bundle?.platforms, process.platform)
  const issue = evaluatePluginCompatibility(manifest)
  if (issue) return `Requires a different DSH version (running ${issue.runtimeVersion})`
}

export function standardEntry(root, manifest) {
  const target = typeof manifest.exports === 'string' ? manifest.exports : manifest.exports?.['.'] ?? manifest.main
  const path = typeof target === 'object' && target ? target.import ?? target.default : target
  return projectPath(root, path ?? './index.js')
}

export function synthesizeHostRow(id, entryFile, config = {}) {
  const plainConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  return {
    rows: [{ id, name: pathToFileURL(entryFile).href, config: plainConfig }],
    files: [entryFile],
  }
}

export function parseBundle(root, inputs, manifest) {
  const layers = inputs.map(input => loadOverlayPatches('dsh', input.path))
  const files = []
  let count = 0
  function normalize(row) {
    if (++count > 64) throw new Error('Too many Bundle entries')
    if (row.name === 'cordis:group' && row.group && Array.isArray(row.config)) {
      return { ...row, config: row.config.map(normalize) }
    }
    if (row.group) throw new Error('Use inline cordis:group entries in a project Bundle')
    let file
    if (row.name === manifest.name) {
      file = standardEntry(root, manifest)
    } else if (row.name?.startsWith('file:')) {
      const url = new URL(row.name)
      if (url.search || url.hash) throw new Error('Expected a literal Bundle entry path')
      file = fileURLToPath(url)
    } else if (row.name?.startsWith('./')) {
      file = projectPath(dirname(inputs[0].path), row.name)
    } else {
      throw new Error('Bundle rows must name their own package or a file within it')
    }
    files.push(file)
    return { ...row, name: pathToFileURL(file).href }
  }
  return { rows: composeEntries(layers).map(normalize), files }
}

class ProjectEntryTree extends EntryTree {
  constructor(ctx) {
    const owner = ctx.fiber.entry
    const subtree = owner?.subtree
    const subgroup = owner?.subgroup
    super(ctx)
    if (!owner) return
    if (subtree === undefined) delete owner.subtree
    else owner.subtree = subtree
    if (subgroup === undefined) delete owner.subgroup
    else owner.subgroup = subgroup
  }

  commit() {}
}

export async function mountBundle(ctx, agent, bundle, options = {}) {
  const handlers = new Map()
  const mountAbort = new AbortController()
  async function invoke(method, params, callContext = {}) {
    const handler = handlers.get(method)
    if (!handler) throw new Error(`Project plugin ${bundle.name} does not handle "${method}"`)
    const signal = callContext.signal ? AbortSignal.any([mountAbort.signal, callContext.signal]) : mountAbort.signal
    return await handler(params, { ...callContext, signal })
  }
  if (!bundle.rows.length) {
    return {
      invoke,
      async dispose() { mountAbort.abort(); handlers.clear() },
    }
  }
  const key = scopeOf(agent.ctx)
  if (key === undefined) throw new Error('DSH did not supply an Agent scope')
  const scope = createScope(ctx, key)
  const releaseRoot = retainBundleRoot(bundle.root)
  function pin(row) {
    if (row.name === 'cordis:group') return { ...row, config: row.config.map(pin) }
    const url = new URL(row.name)
    url.searchParams.set(REVISION_PARAM, bundle.revision)
    return { ...row, name: url.href }
  }
  try {
    await scope.ctx.fiber.await()
    const isolated = scope.ctx.isolate('projectPlugin')
    isolated.provide('projectPlugin', Object.freeze({
      bundleId: bundle.id,
      packageName: bundle.name,
      revision: bundle.revision,
      bundleRoot: bundle.root,
      workspaceRoot: options.workspace?.root ?? bundle.root,
      workspaceId: options.workspace?.id,
      sessionId: agent.session?.id,
      agent,
      signal: mountAbort.signal,
      handle(method, handler) {
        if (typeof method !== 'string' || !METHOD_NAME.test(method)) {
          throw new Error('Invalid projectPlugin handler method name')
        }
        if (typeof handler !== 'function') throw new Error('Expected a projectPlugin handler function')
        if (handlers.has(method)) throw new Error(`Duplicate projectPlugin handler: ${method}`)
        handlers.set(method, handler)
        return () => { if (handlers.get(method) === handler) handlers.delete(method) }
      },
      emit(event, data) {
        if (typeof event !== 'string' || !METHOD_NAME.test(event)) {
          throw new Error('Invalid projectPlugin event name')
        }
        if (mountAbort.signal.aborted) return false
        const normalized = data === undefined ? null : JSON.parse(JSON.stringify(data))
        const encoded = JSON.stringify(normalized)
        if (Buffer.byteLength(encoded, 'utf8') > MAX_EVENT_BYTES) {
          throw new Error('Project plugin event payload exceeds 64 KiB')
        }
        options.emit?.(event, JSON.parse(encoded))
        return true
      },
    }))
    const tree = new ProjectEntryTree(isolated)
    scope.ctx.effect(() => () => { tree.root.stop() }, 'project-plugins: bundle entries')
    const base = pathToFileURL(join(bundle.root, 'package.json'))
    const rows = prepareProfileEntries(isolated, bundle.rows, base)
    await tree.root.update(rows.map(pin))
    if (rows.some(row => !tree.store[row.id])) throw new Error('Cordis did not mount the complete Bundle entry list')
    const { failed, pending } = await auditRows(tree)
    const leaked = leakedServices(scope.ctx, scope.ctx.fiber)
    if (leaked.length) throw new Error(`Project Bundle services require a Cordis isolate realm: ${leaked.join(', ')}`)
    if (failed.length || pending.length) throw new Error([...failed, ...pending].join('\n'))
    return {
      invoke,
      async dispose() {
        mountAbort.abort()
        handlers.clear()
        releaseRoot()
        await scope.dispose()
      },
    }
  } catch (error) {
    mountAbort.abort()
    handlers.clear()
    releaseRoot()
    await scope.dispose().catch(() => {})
    throw error
  }
}
