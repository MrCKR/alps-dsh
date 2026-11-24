import assert from 'node:assert/strict'
import test from 'node:test'
import { createProjectRuntime } from './runtime.js'

const workspace = { root: '/fixture', id: 'workspace', key: '/fixture' }
const agent = { session: { id: 'session' } }
const signal = new AbortController().signal
const list = { action: 'list', sessionId: agent.session.id }

function bundle(id, revision = 'first') {
  return { id, name: id, revision, client: { id, revision, source: `client ${id}` } }
}

test('a failed Host revision is reported once and retried by an explicit reload or a new revision', async () => {
  const reports = []
  const mounted = []
  const disposed = []
  let bundles = [bundle('broken'), bundle('working')]
  const runtime = createProjectRuntime({
    scan: async () => ({ bundles, diagnostics: [] }),
    async mount(_agent, candidate) {
      mounted.push(candidate.id + '/' + candidate.revision)
      if (candidate.id === 'broken' && candidate.revision === 'first') throw null
      return async () => disposed.push(candidate.id)
    },
    report: error => reports.push(error.message),
  })
  try {
    await runtime.attach(agent, workspace)
    assert.match((await runtime.request(workspace, list, signal)).message, /broken: null/)
    const working = bundles[1]
    const source = await runtime.request(workspace, {
      action: 'source', bundleId: working.id, revision: working.revision,
      clientId: working.client.id, clientRevision: working.client.revision,
    }, signal)
    assert.equal(source.source, 'client working')
    assert.deepEqual(mounted, ['broken/first', 'working/first'])
    assert.equal(reports.length, 1)
    await runtime.request(workspace, { ...list, action: 'reload' }, signal)
    assert.deepEqual(mounted, ['broken/first', 'working/first', 'broken/first'])
    bundles = [bundle('broken', 'fixed'), working]
    const recovered = await runtime.request(workspace, list, signal)
    assert.equal(recovered.message, undefined)
    assert.equal(mounted.at(-1), 'broken/fixed')
  } finally {
    await runtime.dispose()
  }
  assert.deepEqual(disposed, ['working', 'broken'])
})
