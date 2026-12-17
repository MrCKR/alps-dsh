// Do not replay #create=true, auth parameters or arbitrary redirect links.
export function notebookLink(raw) {
  if (typeof raw !== 'string') return undefined
  try {
    const url = new URL(raw)
    if (url.origin !== 'https://colab.research.google.com' || url.username || url.password) return undefined
    if (!/^\/(?:drive\/[\w-]+|(?:github|notebooks)\/[\w./-]+\.ipynb)$/.test(url.pathname)) return undefined
    return url.origin + url.pathname
  } catch { return undefined }
}
