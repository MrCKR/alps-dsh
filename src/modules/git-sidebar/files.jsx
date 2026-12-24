import React, { useState } from 'react'
import { Icon, FileIcon } from './icons.jsx'
import { tree } from './model.js'
import { Section } from './controls.jsx'

function Directory({ node, render }) {
  return <>{Array.from(node.dirs, ([name, child]) => <details open key={name}><summary>{name}</summary><Directory node={child} render={render}/></details>)}{node.files.map(render)}</>
}
export function Files({ kind, title, files, asTree, open, run, menu, confirm, resolvePath, t }) {
  const [selection, select] = useState([])
  const staged = kind === 'staged', conflict = kind === 'conflict'
  const stage = staged ? t('取消暂存','Unstage') : t('暂存更改','Stage Changes')
  const discard = t('放弃更改','Discard Changes')
  const paths = files.map(f => f.path)
  const change = paths => run({ op: staged ? 'unstage' : 'stage', paths }, () => select([]))
  const drop = paths => confirm(discard, t('未暂存的内容将丢失，未跟踪文件将被删除。','Unstaged edits will be lost and untracked files deleted.')+'\n\n'+paths.join('\n'), () => run({ op:'discard', paths, confirmed:true }, () => select([])))
  const tools = list => <>{!staged && !conflict && <button title={discard} onClick={() => drop(list)}><Icon name="undo"/></button>}<button title={stage} onClick={() => change(list)}><Icon name={staged ? 'minus' : 'plus'}/></button></>
  function render({ path, x, y, oldPath }) {
    const selected = selection.includes(path)
    const list = selected ? paths.filter(p => selection.includes(p)) : [path]
    const removed = conflict ? x === 'D' && y === 'D' : y === 'D' || (x === 'D' && y === ' ')
    const diff = () => open({ path, staged, oldPath: staged ? oldPath : undefined }, 'diff')
    const openFile = () => open({ path }, 'file')
    function context(e) {
      e.preventDefault()
      const entries = [[t('查看差异','View diff'),diff],...(!removed ? [[t('打开文件','Open File'),openFile]] : []),[stage, () => change(list)]]
      if (!staged && !conflict) entries.push([discard, () => drop(list)])
      if (conflict) for (const side of ['ours','theirs']) {
        const label = side === 'ours' ? t('接受当前更改','Accept Current') : t('接受传入更改','Accept Incoming')
        entries.push([label, () => confirm(label, list.join('\n'), () => run({op:'resolve', paths:list, side, confirmed:true}))])
      }
      if (resolvePath) entries.push([t('复制绝对路径','Copy Absolute Path'), () => navigator.clipboard.writeText(list.map(resolvePath).join('\n'))])
      entries.push([t('复制相对路径','Copy Relative Path'), () => navigator.clipboard.writeText(list.join('\n'))])
      menu(list.length > 1 ? `${list.length} ${title}` : path,entries,e)
    }
    function click(e) {
      if (e.ctrlKey || e.metaKey) select(selected ? selection.filter(p => p !== path) : [...selection,path])
      else if (e.shiftKey && paths.includes(selection[0])) {
        const a = paths.indexOf(selection[0]), b = paths.indexOf(path)
        select(paths.slice(Math.min(a,b),Math.max(a,b)+1))
      } else { select([path]); diff() }
    }
    const mark = conflict ? '!' : staged ? x : y === '?' ? 'U' : y
    return <div key={path} className="sc-row sc-file" data-selected={selected} data-mark={mark} onContextMenu={context}>
      <button title={oldPath ? `${oldPath} → ${path}` : path} onClick={click} onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'a') { e.preventDefault(); select(paths) }
        if (e.key === 'Delete' && !staged && !conflict) drop(list)
        if (e.key === 'Escape') select([])
      }}><FileIcon path={path}/>
        <span>{path.split('/').pop()}</span>{!asTree && <em>{path.slice(0,Math.max(0,path.lastIndexOf('/')))}</em>}
      </button><div className="sc-hover">{!removed && <button title={t('打开文件','Open File')} onClick={openFile}><Icon name="openFile"/></button>}{tools(list)}<button title={t('更多','More')} onClick={context}><Icon name="more"/></button></div><b>{mark}</b>
    </div>
  }
  return <Section title={title} count={files.length} tools={tools(paths)}>{asTree ? <Directory node={tree(files)} render={render}/> : files.map(render)}</Section>
}
