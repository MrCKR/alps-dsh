import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { godotWebBase, godotWebFiles, godotWebStatus } from './web-contract.js'

const MAX_ASSET = 64 * 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function readPinnedAsset(url, expected) {
  const file = await open(url, 'r')
  try {
    const info = await file.stat()
    const { size } = info
    if (!info.isFile() || size === 0 || size > MAX_ASSET) throw new Error('Invalid Godot Web file size')
    const content = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await file.read(content, offset, size - offset, offset)
      if (bytesRead === 0) throw new Error('Godot Web file changed during read')
      offset += bytesRead
    }
    if (sha256(content) !== expected) throw new Error('Godot Web file failed verification')
    return content
  } finally { await file.close() }
}

export function mountGodotWeb(ctx, directory) {
  let closed = false
  const dispose = []
  const register = (path, fetch) => {
    dispose.push(ctx.connection.fetch.register({ path, methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch }))
  }
  const ready = (async () => {
    const manifest = JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8'))
    const files = Object.entries(godotWebFiles)
    if (!manifest || Object.keys(manifest).length !== files.length || files.some(([name]) => !/^[a-f0-9]{64}$/.test(manifest[name]))) {
      throw new Error('Invalid Godot Web manifest')
    }
    const version = sha256(files.map(([name]) => `${name}:${manifest[name]}`).join('\n')).slice(0, 24)
    const assets = await Promise.all(files.map(async ([name, type]) => ({ name, type, bytes: await readPinnedAsset(new URL(name, directory), manifest[name]) })))
    if (closed) return null
    for (const { name, type, bytes } of assets) {
      const path = `${godotWebBase}/${version}/${name}`
      register(path, async request => {
        if (closed || new URL(request.url).search) return new Response(null, { status: 404 })
        const headers = { 'content-type': type, 'content-length': String(bytes.length), 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=86400, immutable' }
        if (name === 'index.html') headers['content-security-policy'] = "frame-ancestors 'self'; object-src 'none'; base-uri 'none'"
        return new Response(request.method === 'HEAD' ? null : bytes, { headers })
      })
    }
    return version
  })().catch(() => {
    if (!closed) ctx.logger?.warn?.('Godot Web bundle failed validation or registration')
    return null
  })
  register(godotWebStatus, async request => {
    const version = await ready
    if (closed || !version) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } })
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' }
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ version }), { headers })
  })
  return async () => {
    closed = true
    await ready
    await Promise.all(dispose.map(remove => remove()))
  }
}
