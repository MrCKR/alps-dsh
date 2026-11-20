import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { loadGodotWeb, godotWebFiles, godotWebStatus } from './web-contract.js'
import { mountGodotWeb } from './web-host.js'

async function fixture(t, corrupted) {
  const folder = await mkdtemp(join(tmpdir(), 'alps-godot-web-web-'))
  const directory = pathToFileURL(folder + sep)
  const hashes = {}
  for (const name of Object.keys(godotWebFiles)) {
    hashes[name] = createHash('sha256').update(name).digest('hex')
    await writeFile(new URL(name, directory), name === corrupted ? 'unexpected bytes' : name)
  }
  await writeFile(new URL('manifest.json', directory), JSON.stringify(hashes))
  const routes = new Map()
  const unmount = mountGodotWeb({ connection: { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } } }, directory)
  t.after(async () => { await unmount(); await rm(folder, { recursive: true, force: true }) })
  const fetcher = (relative, options) => {
    const url = new URL(relative, 'dsh-app://app/')
    return routes.get(url.pathname)?.fetch(new Request(url, options)) ?? Promise.resolve(new Response(null, { status: 404 }))
  }
  return { fetcher, unmount, routes }
}

test('the pinned Web export supports exact GET and HEAD routes and unloads together', async t => {
  const { fetcher, unmount, routes } = await fixture(t)
  const page = await loadGodotWeb(fetcher)
  assert.match(page, /[a-f0-9]{24}\/index\.html$/)
  const wasm = page.replace('index.html', 'index.wasm')
  const response = await fetcher(wasm)
  assert.equal(response.headers.get('content-type'), 'application/wasm')
  assert.equal(await response.text(), 'index.wasm')
  assert.equal((await fetcher(wasm, { method: 'HEAD' })).body, null)
  assert.equal((await fetcher(wasm + '?path=other')).status, 404)
  await unmount()
  assert.equal(routes.size, 0)
})

test('a bad export fails before serving any executable assets', async t => {
  const { fetcher, routes } = await fixture(t, 'index.wasm')
  await assert.rejects(loadGodotWeb(fetcher), /unavailable/)
  assert.deepEqual([...routes.keys()], [godotWebStatus])
})
