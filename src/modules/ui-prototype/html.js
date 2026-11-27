import { CANVAS_WIDTH, normalizePrototype } from './model.js'
import { computeLayout } from './geometry.js'

const escape = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char])

const STYLES = `
  * { box-sizing: border-box; }
  body { max-width: 56rem; margin: auto; padding: 1.5rem; color: #1f2937; background: #f3f4f6; font: 1rem system-ui, sans-serif; }
  .page-index { display: flex; flex-wrap: wrap; gap: .75rem; }
  .page { margin: 2rem 0; scroll-margin-top: 1rem; }
  .stage { container-type: inline-size; }
  .frame { position: relative; flex: none; outline: thin solid #94a3b8; outline-offset: -1px; background: #f8fafc; }
  .page-frame { width: 100%; background: #fff; }
  .viewport { width: 100%; height: 100%; scrollbar-width: thin; }
  .viewport[tabindex] { overscroll-behavior: contain; }
  .surface { position: relative; }
  .surface[data-layout="free"] > .frame { position: absolute; }
  .surface[data-layout="horizontal"], .surface[data-layout="vertical"] { display: flex; align-items: flex-start; }
  .surface[data-layout="vertical"] { flex-direction: column; }
  .annotations p { white-space: pre-wrap; overflow-wrap: anywhere; }
`

const relative = value => `${Number((100 * value / CANVAS_WIDTH).toFixed(5))}cqw`

function renderViewport(frame, layout, scroll, renderChildren, indent) {
  const { width, height, scrollWidth, scrollHeight } = frame
  const x = scroll && scrollWidth > width
  const y = scroll && scrollHeight > height
  const overflow = scroll ? `overflow-x:${x ? 'auto' : 'hidden'};overflow-y:${y ? 'auto' : 'hidden'}` : 'overflow:clip'
  const viewport = x || y ? ' tabindex="0" role="region" aria-label="Scrollable content"' : ''
  const size = `width:${relative(scrollWidth)};height:${relative(scrollHeight)}`
  const padding = layout.mode === 'free' ? '' : `;padding:${relative(layout.padding)};gap:${relative(layout.gap)}`
  return [
    `${indent}<div class="viewport"${viewport} style="${overflow}">`,
    `${indent}  <div class="surface" data-layout="${layout.mode}" data-padding="${layout.padding}" data-gap="${layout.gap}" style="${size}${padding}">`,
    ...renderChildren(indent + '    '),
    `${indent}  </div>`,
    `${indent}</div>`,
  ]
}

function renderPage(page, title) {
  const { root, containers } = computeLayout(page)
  const byParent = new Map()
  for (const node of page.nodes) {
    if (!byParent.has(node.parentId)) byParent.set(node.parentId, [])
    byParent.get(node.parentId).push(node)
  }
  const domId = node => `container-${page.id}_${node.id}`

  function renderChildren(parentId, mode, indent) {
    return (byParent.get(parentId) ?? []).flatMap(node => {
      const frame = containers.get(node.id)
      const placement = mode === 'free' ? `left:${relative(frame.x)};top:${relative(frame.y)};` : ''
      const sized = `${placement}width:${relative(frame.width)};height:${relative(frame.height)}`
      const dockX = mode === 'free' && node.dockX ? ` data-dock-x="${node.dockX}"` : ''
      const dockY = mode === 'free' && node.dockY ? ` data-dock-y="${node.dockY}"` : ''
      const sizing = node.sizing === 'fixed' ? 'proportional' : node.sizing
      const weight = sizing === 'fill' ? ` data-weight="${node.weight}"` : ''
      const scrolled = node.scroll ? 'auto' : 'clip'
      const note = node.note.trim() ? ` data-note="${escape(node.note)}" aria-describedby="note-${domId(node)}"` : ''
      return [
        `${indent}<div class="frame" id="${domId(node)}" data-sizing="${sizing}" data-overflow="${scrolled}"${weight}${dockX}${dockY}${note} style="${sized}">`,
        ...renderViewport(frame, node.layout, node.scroll, inner => renderChildren(node.id, node.layout.mode, inner), indent + '  '),
        `${indent}</div>`,
      ]
    })
  }

  const notes = page.nodes.flatMap(node => {
    if (!node.note.trim()) return []
    return [`    <p id="note-${domId(node)}"><a href="#${domId(node)}">${node.id}</a> ${escape(node.note)}</p>`]
  })
  return [
    `<section class="page" id="page-${page.id}" aria-labelledby="heading-${page.id}">`,
    `  <h2 id="heading-${page.id}">${title}</h2>`,
    '  <div class="stage">',
    `    <div class="frame page-frame" style="height:${relative(root.height)}">`,
    ...renderViewport(root, page.layout, false, indent => renderChildren('', page.layout.mode, indent), '      '),
    '    </div>',
    '  </div>',
    ...(notes.length ? ['  <details class="annotations"><summary>Container notes</summary>', ...notes, '  </details>'] : []),
    '</section>',
  ]
}

export function formatHtmlHandoff(snapshot, pageId) {
  const { document, id, revision, appliedRevision, round, archived, deleted, dirty } = snapshot
  if (round || archived || deleted || dirty) throw new Error('Select an applied prototype version first.')
  const page = pageId === undefined ? undefined : document.pages.find(item => item.id === pageId)
  if (pageId !== undefined && !page) throw new Error('The selected page is no longer in this prototype.')
  const html = renderHtml(page ? { ...document, pages: [page] } : document)
  let fence = '```'
  for (const match of html.matchAll(/`+/gu)) {
    if (match[0].length >= fence.length) fence = '`'.repeat(match[0].length + 1)
  }
  const source = page ? `scope=page draftId=${id} pageId=${page.id}` : `scope=prototype draftId=${id}`
  const title = page ? `${JSON.stringify(document.title)} / ${JSON.stringify(page.name)}` : JSON.stringify(document.title)
  return `[ui-prototype-html ${source} revision=${appliedRevision ?? revision}] ${title}\n\n${fence}html\n${html}${fence}`
}

export function renderHtml(document) {
  const { title, pages } = normalizePrototype(document)
  const titles = pages.map((page, index) => escape(page.name || `Page ${index + 1}`))
  const documentTitle = escape(title || 'UI prototype')
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${documentTitle}</title>`,
    `<style>${STYLES}</style></head><body>`,
    `<header><h1>${documentTitle}</h1><nav class="page-index" aria-label="Prototype pages">`,
    ...pages.map((page, index) => `  <a href="#page-${page.id}">${titles[index]}</a>`),
    '</nav></header>',
    '<main>',
    ...pages.flatMap((page, index) => renderPage(page, titles[index])),
    '</main></body></html>',
    '',
  ].join('\n')
}
