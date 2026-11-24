import { createHash } from 'node:crypto'
import { COMMAND, formatSnapshotReference, parseSavePayload } from './model.js'
import { renderHtml } from './html.js'
import { registerCollaboration } from './collaboration-host.js'

export const name = 'my-dsh/ui-prototype'
export const inject = ['commands', 'connection', 'sessionController', 'fs', 'sandboxPolicy']

export async function saveSnapshot(fs, policy, prototype, signal) {
  signal.throwIfAborted()
  if (policy.mode === 'read-only') throw new Error('The current session has read-only file permissions.')
  if (!policy.workspaceRoot) throw new Error('The session has no workspace.')
  const html = renderHtml(prototype)
  const hash = createHash('sha256').update(html).digest('hex').slice(0, 24)
  const base = 'prototypes'
  const relative = `${base}/ui-prototype-${hash}.html`
  const cwd = policy.workspaceRoot
  // The provider owns canonical workspace identities and applies session policy on write.
  const root = await fs.resolve(cwd, { signal })
  const folder = await fs.lstat(base, { cwd }, signal)
  if (folder && folder.type !== 'directory') throw new Error('The prototypes path must be a real directory.')
  const file = await fs.lstat(relative, { cwd }, signal)
  if (file && file.type !== 'file') throw new Error('The snapshot path must be a regular file.')
  const target = await fs.resolve(relative, { cwd, signal })
  if (!fs.contains(root, target)) throw new Error('The snapshot path is outside the session workspace.')
  // Refuse aliases into other workspace directories as well. Backends can spell paths
  // with either slash convention, so compare against their own canonical root.
  const canonical = path => (/^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replaceAll('\\', '/') : path).replace(/\/$/, '')
  const absolute = canonical(fs.processPath(target))
  if (absolute !== `${canonical(fs.processPath(root))}/${relative}`) {
    throw new Error('The snapshot path must not resolve through a link.')
  }
  if (!formatSnapshotReference(absolute)) throw new Error('The workspace path cannot be used in a file reference.')
  const guard = { kind: 'createIfAbsent' }
  if (!file) {
    try {
      await fs.writeText(target, html, guard, signal, policy)
      return absolute
    } catch (error) {
      if (error?.code !== 'FS_NOT_OBSERVED') throw error
    }
  }
  // Identical exports share one immutable snapshot, including concurrent retries.
  const expected = Buffer.from(html)
  const bytes = await fs.readBytes(target, signal, expected.byteLength)
  if (!expected.equals(bytes)) throw new Error('A different file already occupies this snapshot path.')
  return absolute
}

export function apply(ctx) {
  const lifetime = new AbortController()
  ctx.effect(() => {
    const dispose = ctx.commands.register({
      name: COMMAND,
      description: 'Save an HTML snapshot from the UI prototype sidebar',
      input: { hint: '<prototype JSON>' },
      recordInput: false,
      async handler({ agent, rawInput, signal }) {
        try {
          const prototype = parseSavePayload(rawInput)
          if (!agent.session.header.cwd) throw new Error('The session has no workspace.')
          const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
          const path = await saveSnapshot(ctx.fs, policy, prototype, AbortSignal.any([lifetime.signal, signal]))
          return { kind: 'success', text: path }
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : 'Could not save prototype' }
        }
      },
    })
    return () => { lifetime.abort(); return dispose() }
  }, 'ui-prototype: snapshot command')
  registerCollaboration(ctx)
}
