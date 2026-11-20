export const godotWebBase = '/api/alps-dsh/godot-web'
export const godotWebStatus = `${godotWebBase}/status`
export const godotWebFiles = Object.freeze({
  'index.html': 'text/html; charset=utf-8',
  'index.js': 'text/javascript; charset=utf-8',
  'index.wasm': 'application/wasm',
  'index.pck': 'application/octet-stream',
  'index.png': 'image/png',
  'index.icon.png': 'image/png',
  'index.apple-touch-icon.png': 'image/png',
  'index.audio.worklet.js': 'text/javascript; charset=utf-8',
  'index.audio.position.worklet.js': 'text/javascript; charset=utf-8',
})

export async function loadGodotWeb(fetcher, signal) {
  const response = await fetcher(godotWebStatus.slice(1), { signal, cache: 'no-store' })
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) throw new Error('Godot Web bundle unavailable')
  const status = await response.json()
  if (typeof status?.version !== 'string' || !/^[a-f0-9]{24}$/.test(status.version)) throw new Error('Invalid Godot Web bundle')
  return `${godotWebBase}/${status.version}/index.html`.slice(1)
}
