import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import { auditRows, leakedServices } from '@deepseek-ai/dsh-agent-preset-registry'
import { assertBundlePlatform, composeEntries, evaluatePluginCompatibility, loadOverlayPatches, prepareProfileEntries } from '@deepseek-ai/dsh-app-boot'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { projectPath } from './discovery.js'

export function compatibleManifest(manifest) {
  assertBundlePlatform(manifest.dsh.bundle.platforms, process.platform)
  const issue = evaluatePluginCompatibility(manifest)
  if (issue) return `Requires a different DSH version (running ${issue.runtimeVersion})`
}

function standardEntry(root, manifest) {
  const target = typeof manifest.exports === 'string' ? manifest.exports : manifest.exports?.['.'] ?? manifest.main
  const path = typeof target === 'object' && target ? target.import ?? target.default : target
  return projectPath(root, path ?? './index.js')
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

export async function mountBundle(ctx, agent, bundle) {
  if (!bundle.rows.length) return () => {}
  const key = scopeOf(agent.ctx)
  if (key === undefined) throw new Error('DSH did not supply an Agent scope')
  const scope = createScope(ctx, key)
  function pin(row) {
    if (row.name === 'cordis:group') return { ...row, config: row.config.map(pin) }
    const url = new URL(row.name)
    url.searchParams.set('alps-project-revision', bundle.revision)
    return { ...row, name: url.href }
  }
  try {
    await scope.ctx.fiber.await()
    const tree = new ProjectEntryTree(scope.ctx)
    scope.ctx.effect(() => () => { tree.root.stop() }, 'project-plugins: bundle entries')
    const base = pathToFileURL(join(bundle.root, 'package.json'))
    const rows = prepareProfileEntries(scope.ctx, bundle.rows, base)
    await tree.root.update(rows.map(pin))
    if (rows.some(row => !tree.store[row.id])) throw new Error('Cordis did not mount the complete Bundle entry list')
    const { failed, pending } = await auditRows(tree)
    const leaked = leakedServices(scope.ctx, scope.ctx.fiber)
    if (leaked.length) throw new Error(`Project Bundle services require a Cordis isolate realm: ${leaked.join(', ')}`)
    if (failed.length || pending.length) throw new Error([...failed, ...pending].join('\n'))
    return () => scope.dispose()
  } catch (error) {
    await scope.dispose().catch(() => {})
    throw error
  }
}
