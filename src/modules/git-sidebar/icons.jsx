import React from 'react'

const paths = {
  down:'M4 6l4 4 4-4', right:'M6 4l4 4-4 4', plus:'M8 2v12M2 8h12', minus:'M2 8h12',
  check:'M2 8l4 4 8-9', undo:'M5 3L1.5 6.5 5 10M2 6.5h8a4 4 0 0 1 0 8H7',
  refresh:'M14 2v5h-5M13.8 7A6 6 0 1 0 13 11',
  sync:'M14 2v4h-4M14 6A6.4 6.4 0 0 0 3 4M2 14v-4h4M2 10a6.4 6.4 0 0 0 11 2',
  tree:'M2 2h5v4H2zM9 10h5v4H9zM4.5 6v6H9', list:'M2 3h1m3 0h8M2 8h1m3 0h8M2 13h1m3 0h8',
  diff:'M4.5 4.5V3A1.5 1.5 0 0 1 6 1.5h7A1.5 1.5 0 0 1 14.5 3v7a1.5 1.5 0 0 1-1.5 1.5h-1.5M3 4.5h7A1.5 1.5 0 0 1 11.5 6v7a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 13V6A1.5 1.5 0 0 1 3 4.5ZM4.75 8h3.5M6.5 6.25v3.5M4.75 11.75h3.5',
  more:'M3 8h.1M8 8h.1M13 8h.1',
  sparkle:'M6 3c.8 4.6 1.4 5.2 6 6-4.6.8-5.2 1.4-6 6-.8-4.6-1.4-5.2-6-6 4.6-.8 5.2-1.4 6-6ZM12 1v5m-2.5-2.5h5',
  openFile:'M6 2h5l3 3v9H4v-3M11 2v3h3M1 8.5h6.5M5.5 6.5l2 2-2 2',
  file:'M3 1.5h6l4 4v9H3zM9 2v4h4M5 9h6M5 11h4',
  code:'M5 4L1 8l4 4M11 4l4 4-4 4M9 2L7 14',
  json:'M6 2Q3 2 3 5v1q0 2-2 2 2 0 2 2v1q0 3 3 3M10 2q3 0 3 3v1q0 2 2 2-2 0-2 2v1q0 3-3 3',
  md:'M1 3h14v10H1zM3 10V6l2 2 2-2v4m4-4v4m-2-2 2 2 2-2',
  css:'M6 2 4 14m8-12-2 12M2 6h12M1 10h12',
}

function GitDiamond({ size = 36, className, style, viewBox = '0 0 36 36' }) {
  const rawId = typeof React.useId === 'function' ? React.useId() : 'git'
  const clip = 'alps_git_mark_' + String(rawId).replace(/[^\w-]/g, '')
  return <svg aria-hidden="true" width={size} height={size} className={className} style={style} viewBox={viewBox} fill="none">
    <defs>
      <clipPath id={clip}><rect x="9.6" y="9.6" width="16.8" height="16.8" rx="2.6" transform="rotate(45 18 18)"/></clipPath>
    </defs>
    <g clipPath={`url(#${clip})`}>
      <rect x="9.6" y="9.6" width="16.8" height="16.8" rx="2.6" transform="rotate(45 18 18)" fill="#F05032"/>
      <path d="M12.5 9.7L21.4 18.6M16.5 13.7v8" stroke="#fff" strokeWidth="1.95" strokeLinecap="round"/>
      <circle cx="16.5" cy="13.7" r="2.05" fill="#fff"/>
      <circle cx="21.4" cy="18.6" r="2.05" fill="#fff"/>
      <circle cx="16.5" cy="21.7" r="2.05" fill="#fff"/>
    </g>
  </svg>
}

export function GuideGitIcon({ size = 36, className }) {
  return <GitDiamond size={size} className={className} viewBox="0 0 36 36"/>
}

export function GitBranchIcon({ size = 16, className, style }) {
  return <svg aria-hidden="true" width={size} height={size} className={className} style={style} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="4.5" cy="3.5" r="1.75"/>
    <circle cx="4.5" cy="12.5" r="1.75"/>
    <circle cx="11.5" cy="4.75" r="1.75"/>
    <path d="M4.5 5.25v5.5M11.5 6.5v.5a2.5 2.5 0 0 1-2.5 2.5H4.5"/>
  </svg>
}

export function Icon({ name, size = 16, className, style }) {
  if (name === 'branch' || name === 'git') return <GitBranchIcon size={size} className={className} style={style}/>
  if (name === 'repo') return <GitDiamond size={size} className={className} style={style} viewBox="5.8 5.8 24.4 24.4"/>
  return <svg aria-hidden="true" width={size} height={size} className={className} style={style} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={name === 'more' ? 2.6 : 1.3} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}

export function FileIcon({ path }) {
  const ext = path.split('.').pop().toLowerCase()
  const type = /^(tsx?|jsx?|mjs|cjs)$/.test(ext) ? (ext.startsWith('t') ? 'TS' : 'JS') : /^(html?|vue|py|rs|go)$/.test(ext) ? 'code' : ['css', 'json', 'md'].includes(ext) ? ext : 'file'
  return <i className="sc-type" data-type={type}>{type === 'TS' || type === 'JS' ? type : <Icon name={type}/>}</i>
}
