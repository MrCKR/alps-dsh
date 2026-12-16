export const route = '/api/alps-dsh/file-open'
export const labels = Object.freeze({ edge: 'Microsoft Edge', chrome: 'Google Chrome', firefox: 'Mozilla Firefox', brave: 'Brave', vivaldi: 'Vivaldi', opera: 'Opera', chromium: 'Chromium', safari: 'Safari', arc: 'Arc' })
export const isHtml = path => typeof path === 'string' && !/[\x00-\x1f]/.test(path) && /\.html?$/i.test(path)

// Native application identifiers are opaque. Only pass them back to the same DSH Remote.
export function choices(apps, available) {
  const found = new Map()
  for (const app of apps) {
    if (!app?.id || typeof app.id !== 'string' || typeof app.name !== 'string') continue
    const token = app.name.toLowerCase().replace(/\.exe$/, '').replace(/[\s_-]/g, '')
    const key = Object.keys(labels).find(key => token === key || token === labels[key].toLowerCase().replaceAll(' ', '') || (key === 'edge' && token === 'msedge'))
    if (key && (!found.has(key) || app.default)) found.set(key, { key, application: app.id })
  }
  for (const key of available) if ((Object.hasOwn(labels, key) || key === 'choose') && !found.has(key)) found.set(key, { key })
  return [...found.values()].sort((a,b) => Number(b.key === 'edge') - Number(a.key === 'edge'))
}

export function createFace(session, fetcher) {
  async function fallback(sessionId, path, action, signal) {
    const result = await fetcher(route.slice(1), { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({sessionId,path,action}), signal })
    if (!result.ok) throw Error('Open failed')
    return result.json()
  }
  return {
    async desktop() { const r = await session.canOpenWorkspacePath(); return r.ok && r.value === true },
    async list(sessionId,path,signal) {
      if (!isHtml(path)) {
        const {available} = await fallback(sessionId,path,'list',signal)
        return available.includes('choose') ? [{key:'choose'}] : []
      }
      const [remote, local] = await Promise.allSettled([
        Promise.resolve().then(() => session.workspacePathApplications({path},signal)), fallback(sessionId,path,'list',signal),
      ])
      signal.throwIfAborted()
      return choices(remote.value?.ok ? remote.value.value : [], local.value?.available ?? [])
    },
    async launch(sessionId,path,choice,signal) {
      signal.throwIfAborted()
      if (!isHtml(path) && (choice.key !== 'choose' || choice.application)) throw Error('Invalid path')
      const result = choice.application ? await session.openWorkspacePath({path,application:choice.application},signal)
        : await fallback(sessionId,path,choice.key,signal)
      if (!result.ok) throw Error('Open failed')
    },
  }
}
