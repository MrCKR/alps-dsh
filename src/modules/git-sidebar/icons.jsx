import React from 'react'

const paths = {
  down:'M4 6l4 4 4-4', right:'M6 4l4 4-4 4', plus:'M8 2v12M2 8h12', minus:'M2 8h12',
  check:'M2 8l4 4 8-9', undo:'M5 3L1.5 6.5 5 10M2 6.5h8a4 4 0 0 1 0 8H7',
  refresh:'M14 2v5h-5M13.8 7A6 6 0 1 0 13 11',
  sync:'M14 2v4h-4M14 6A6.4 6.4 0 0 0 3 4M2 14v-4h4M2 10a6.4 6.4 0 0 0 11 2',
  repo:'M3 12V3a1 1 0 0 1 1-1h9v12H4a1.5 1.5 0 0 1 0-3h9M6 2v6l1.5-1.5L9 8V2',
  branch:'M4 5v6M4 10c0-4 8 0 8-5M6 3a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 13a2 2 0 1 1-4 0 2 2 0 1 1 4 0M14 3a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  tree:'M2 2h5v4H2zM9 10h5v4H9zM4.5 6v6H9', list:'M2 3h1m3 0h8M2 8h1m3 0h8M2 13h1m3 0h8',
  diff:'M6 2h8v10H6zM3 5H2v9h9M8 5h4m-2-2v4M8 9.5h4',
  more:'M3 8h.1M8 8h.1M13 8h.1',
  sparkle:'M6 3c.8 4.6 1.4 5.2 6 6-4.6.8-5.2 1.4-6 6-.8-4.6-1.4-5.2-6-6 4.6-.8 5.2-1.4 6-6ZM12 1v5m-2.5-2.5h5',
  file:'M3 1.5h6l4 4v9H3zM9 2v4h4M5 9h6M5 11h4',
  code:'M5 4L1 8l4 4M11 4l4 4-4 4M9 2L7 14',
  json:'M6 2Q3 2 3 5v1q0 2-2 2 2 0 2 2v1q0 3 3 3M10 2q3 0 3 3v1q0 2 2 2-2 0-2 2v1q0 3-3 3',
  md:'M1 3h14v10H1zM3 10V6l2 2 2-2v4m4-4v4m-2-2 2 2 2-2',
  css:'M6 2 4 14m8-12-2 12M2 6h12M1 10h12',
}
export function Icon({ name, size=16 }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={name==='more'?2.6:1.3} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}
export function FileIcon({path}) {
  const ext = path.split('.').pop().toLowerCase()
  const type = /^(tsx?|jsx?|mjs|cjs)$/.test(ext) ? (ext.startsWith('t')?'TS':'JS') : /^(html?|vue|py|rs|go)$/.test(ext) ? 'code' : ['css','json','md'].includes(ext) ? ext : 'file'
  return <i className="sc-type" data-type={type}>{type==='TS'||type==='JS' ? type : <Icon name={type}/>}</i>
}
