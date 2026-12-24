import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Icon } from './icons.jsx'
import { absoluteFilePath, createTreeViewStore, groups } from './model.js'
import { Section, Dialog, actions } from './controls.jsx'
import { Files } from './files.jsx'
import { Graph } from './graph.jsx'
import { AiButton } from './ai-client.js'
import css from './panel.css'

const defaultTreeView = createTreeViewStore()

export function Panel({ sessionId, cwd, tab, call, changes, t, open, treeView = defaultTreeView }) {
  const [repos,setRepos] = useState(null)
  const [repo,choose] = useState('')
  const [error,report] = useState('')
  const [dialog,show] = useState(null)
  const [busy,setBusy] = useState(false)
  const [version,update] = useState(0)
  const [messages,setMessages] = useState(new Map())
  const asTree = useSyncExternalStore(treeView.subscribe, treeView.get, () => false)
  const toggleTree = useCallback(() => treeView.set(!treeView.get()), [treeView])
  const refresh = useCallback(() => update(n => n+1),[])
  const scanId = useRef(0)
  const scan = useCallback(async preferred => {
    const id = ++scanId.current
    try {
      const data = await call({op:'discover'})
      if (id !== scanId.current) return
      setRepos(data)
      choose(old => data.repos.includes(preferred) ? preferred : data.repos.includes(old) ? old : data.repos[0] || '')
    } catch (e) { report(e.message) }
  },[call])
  useEffect(() => tab.actions.bindCommands?.({ refresh: () => { refresh(); scan() } }), [tab.actions,refresh,scan])
  useEffect(() => { if (tab.visible) scan(); else show(null) }, [tab.visible,scan])
  useEffect(() => {
    changes.addEventListener(sessionId,refresh)
    return () => changes.removeEventListener(sessionId,refresh)
  },[changes,sessionId,refresh])
  const local = useCallback(request => call({ ...request, repo }),[call,repo])
  const resolvePath = useCallback(filePath => absoluteFilePath(cwd, repo, filePath), [cwd, repo])
  async function run(operation, done) {
    if (busy) return
    report(''); setBusy(true)
    try {
      if (operation.op === 'init' || operation.op === 'clone') {
        await call(operation); await scan(operation.repo)
      } else await local(operation)
      done?.()
    } catch (error) { report(error.message) }
    finally { setBusy(false); changes.dispatchEvent(new Event(sessionId)) }
  }
  const init = t('初始化仓库','Initialize Repository'), clone = t('克隆仓库','Clone Repository')
  function create(isClone) {
    show({title:isClone ? clone : init, fields:[...(isClone ? [['url','URL']] : []),['repo',t('工作区相对目录','Workspace-relative folder'),isClone ? '' : '.']], submit: values => run({op:isClone ? 'clone' : 'init',...values})})
  }
  const add = () => show({title:t('仓库','Repositories'), items:[[init, () => create(false)],[clone, () => create(true)]]})
  const display = p => p === '.' ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : p
  return <div className="alps-scm" aria-busy={busy} onKeyDown={e => {
    if (e.key === 'F5') { e.preventDefault(); refresh(); scan() }
  }}>
    <style>{css}</style>
    {error && <div className="sc-error" role="alert"><button onClick={() => report('')}>×</button>{error}</div>}
    {busy && <progress/>}
    <div inert={busy ? true : undefined}>
      <div className="sc-top sc-row">
        <button className="sc-repo" title={repo || t('仓库','Repositories')} onClick={() => show({title:t('仓库','Repositories'), items:[...(repos?.repos || []).map(p => [display(p), () => { report(''); choose(p) }]),[init,()=>create(false)],[clone,()=>create(true)]]})}>
          <Icon name="repo"/><span>{repo ? display(repo) : t('仓库','Repositories')}</span><Icon name="down" size={12}/>
        </button>
        <button title={t('刷新','Refresh')} onClick={() => { report(''); refresh(); scan() }}><Icon name="refresh"/></button>
        <button onClick={add} title={t('添加仓库','Add Repository')}><Icon name="plus"/></button>
      </div>
        {!repos && !error && <p>{t('正在查找仓库…','Searching for repositories…')}</p>}
        {repos?.truncated && <p>{t('部分目录未扫描或仓库不可用。','Some folders or repositories were skipped.')}</p>}
        {repos && !repo && <div className="sc-empty"><p>{t('此工作区中没有可用的 Git 仓库。','No Git repositories found in this workspace.')}</p><button className="primary" onClick={() => create(false)}>{init}</button><button onClick={() => create(true)}>{clone}</button></div>}
      {repo && <Repository key={repo} {...{t,version,run,show,report,busy,refresh,asTree,toggleTree,resolvePath}} visible={tab.visible} call={local} open={(data, mode) => open({...data,repo}, mode)}
        message={messages.get(repo) || ''} setMessage={text => setMessages(old => new Map(old).set(repo,text))}/>}
    </div>
    {dialog && <Dialog key={dialog.title} spec={dialog} close={() => show(null)} t={t}/>}
  </div>
}

function Repository(props) {
  const { t, call, version, visible, open, run, report, message, setMessage, busy, asTree, toggleTree, resolvePath } = props
  const [status,setStatus] = useState(null)
  const [refs,setRefs] = useState(null)
  useEffect(() => {
    if (!visible || busy) return
    let active = true, timer
    async function poll() {
      try {
        const next = await call({op:'status'})
        if (active) setStatus(next)
      } catch (e) { if (active) { report(e.message); setStatus(null) }; return }
      if (active) timer = setTimeout(poll, 3500)
    }
    poll()
    return () => { active = false; clearTimeout(timer) }
  },[visible,call,version,busy])
  useEffect(() => {
    if (!visible || !status) return
    let active = true
    call({op:'refs'}).then(result => { if (active) setRefs(result) }, e => { if (active) report(e.message) })
    return () => { active = false }
  },[visible,call,version,status?.head,status?.branch])
  if (!status || !refs) return null
  const { more, menu, confirm, branch, commits, commit, network, ask } = actions({...props, refs, status})
  const grouped = groups(status.files)
  const titles = { conflict:t('合并更改','Merge Changes'), staged:t('暂存的更改','Staged Changes'), changes:t('更改','Changes') }
  const branchTitle = status.branch || status.head.slice(0,8) || 'HEAD'
  const commitTitle = t('提交','Commit')
  const sync = network.at(-1)
  return <>
    <div className="sc-row sc-toolbar">
      <button title={branchTitle} onClick={() => menu(t('分支','Branch'),branch)}><Icon name="branch"/><span>{branchTitle}</span></button>
      <button title={sync[0]} onClick={sync[1]}><Icon name="sync"/>{!!(status.behind || status.ahead) && `${status.behind}↓ ${status.ahead}↑`}</button>
      <button title={asTree ? t('列表','List') : t('目录树','Tree')} aria-pressed={asTree} onClick={toggleTree}><Icon name={asTree ? 'list' : 'tree'}/></button>
      <button title={t('更多操作','More Actions')} onClick={() => menu('Git', more)}><Icon name="more"/></button>
    </div>
    <div className="sc-changes">
      <div className="sc-commit">
        <div><textarea rows="2" value={message} aria-label={t('提交消息','Commit message')} placeholder={t('消息 (Ctrl+Enter 提交)','Message (Ctrl+Enter to commit)')} onChange={e => setMessage(e.target.value)} onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); commit() }
        }}/><AiButton call={call} t={t} disabled={busy || !grouped.staged.length} onMessage={setMessage}/></div>
        <div className="primary"><button disabled={!!grouped.conflict.length} onClick={() => commit()}><Icon name="check"/>{commitTitle}</button><button onClick={() => menu(commitTitle,commits)} aria-label={t('提交选项','Commit options')}><Icon name="down"/></button></div>
      </div>
      {Object.entries(grouped).map(([kind,files]) => files.length > 0 && <Files key={kind} title={titles[kind]} {...{ kind, files, asTree, open, run, menu, confirm, resolvePath, t }}/>) }
      {!status.files.length && <p>{t('没有待提交的更改','No pending changes')}</p>}
    </div>
    <Graph {...{call, visible, t, report, open, menu, ask, run, confirm, resolvePath}} version={status.head+':'+version}/>
  </>
}
