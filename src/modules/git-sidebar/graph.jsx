import React, { useState, useEffect, useMemo } from 'react'
import { Icon } from './icons.jsx'
import { lanes } from './model.js'
import { Section } from './controls.jsx'

const color = i => ['#429be2','#cb83db','#34ac90','#e28849','#baac44'][i % 5]
function Trace({ row }) {
  return <svg width={row.width} height="26" viewBox={`0 0 ${row.width} 22`} preserveAspectRatio="none" fill="none" strokeWidth="1.6">
    {row.edges.map(([a,y,b,z,c], i) => <path key={i} stroke={color(c)} d={`M${9+a*12} ${y} C${9+a*12} ${z} ${9+b*12} ${y} ${9+b*12} ${z}`}/>)}
    <circle cx={9+row.lane*12} cy="11" r="4" fill={color(row.lane)}/>
  </svg>
}
export function Graph({ call, version, visible, t, report, open, menu, ask, run, confirm, resolvePath }) {
  const [data,setData] = useState({ commits: [] })
  const [detail,setDetail] = useState(null)
  const [hash,pick] = useState('')
  const [page,setPage] = useState(0)
  useEffect(() => { setPage(0) }, [version])
  useEffect(() => {
    if (!visible) return
    let alive = true
    call({ op:'graph', skip: page*50, limit:50 }).then(next => {
      if (alive) setData(prev => page ? { ...next, commits: [...prev.commits.slice(0,page*50), ...next.commits] } : next)
    }, e => { if (alive) report(e.message) })
    return () => { alive = false }
  }, [page,call,version,visible])
  useEffect(() => {
    setDetail(null)
    if (!hash) return
    let alive = true
    call({op:'detail',hash}).then(value => { if (alive) setDetail(value) }, e => { if (alive) report(e.message) })
    return () => { alive = false }
  }, [call,hash])
  const rows = useMemo(() => lanes(data.commits),[data])
  return <Section major title={t('源代码管理图','Source Control Graph')}>
    <div className="sc-log">{rows.map(row => {
      const { commit:c } = row
      const info = `${c.subject}\n${c.author} · ${new Date(c.date).toLocaleString()}\n${c.hash}`
      function context(e) {
        e.preventDefault()
        menu(c.subject,[[t('复制提交 ID','Copy Commit ID'), () => navigator.clipboard.writeText(c.hash)],
          [t('从此处创建分支','Create Branch From…'), () => ask(t('新建分支','Create Branch'),'createBranch',[['name',t('分支名','Branch')]],{from:c.hash})],
          [t('创建标签','Create Tag'), () => ask(t('创建标签','Create Tag'),'createTag',[['name',t('名称','Name')]],{from:c.hash})],
          [t('签出此提交','Checkout Commit'), () => confirm(t('分离 HEAD','Detach HEAD'),info, () => run({op:'checkout',name:c.hash}))]],e)
      }
      return <React.Fragment key={c.hash}><button className="sc-row sc-node" title={info} onContextMenu={context} aria-expanded={hash===c.hash} onClick={() => pick(hash === c.hash ? '' : c.hash)}>
        <Trace row={row}/><span>{c.subject}</span>
        {c.refs.length ? <small title={c.refs.join(', ')}><Icon name="branch" size={12}/><span>{c.refs[0].replace(/^HEAD -> /,'')}{c.refs.length > 1 && ` +${c.refs.length-1}`}</span></small> : <em>{c.author}</em>}</button>
        {detail?.hash === c.hash && <div className="sc-detail"><pre>{detail.message}</pre><em>{c.author} · {c.hash.slice(0,8)} · {new Date(c.date).toLocaleString()}</em>
          {detail.files.map(f => {
            const diff = () => open({ path:f.path, oldPath:f.oldPath, commit:c.hash }, 'diff')
            const openFile = () => open({ path:f.path }, 'file')
            const removed = f.status === 'D'
            function fileContext(e) {
              e.preventDefault()
              const items = [[t('查看提交差异','View commit diff'), diff]]
              if (!removed) items.push([t('打开工作区文件','Open working file'), openFile])
              if (resolvePath) items.push([t('复制绝对路径','Copy Absolute Path'), () => navigator.clipboard.writeText(resolvePath(f.path))])
              items.push([t('复制相对路径','Copy Relative Path'), () => navigator.clipboard.writeText(f.path)])
              menu(f.path, items, e)
            }
            return <div className="sc-row" key={f.path} onContextMenu={fileContext}>
              <button title={t('查看提交差异','View commit diff')} onClick={diff}>{f.status}　{f.path}</button>
              {!removed && <button style={{width:'auto'}} title={t('打开工作区文件','Open working file')} onClick={openFile}><Icon name="openFile"/></button>}
            </div>
          })}
        </div>}
      </React.Fragment>
    })}{data.hasMore && <button onClick={() => setPage(page+1)}>{t('加载更多…','Load More…')}</button>}</div>
  </Section>
}
