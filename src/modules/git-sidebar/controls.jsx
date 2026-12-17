import React, { useEffect, useRef, useState } from 'react'

import { Icon } from './icons.jsx'

export function Section({ title, tools, children, count, initial = true, major }) {
  const [expanded, set] = useState(initial)
  return <section className={major ? 'major' : ''}>
    <div className="sc-row sc-heading"><button aria-expanded={expanded} onClick={() => set(!expanded)}><Icon name={expanded ? 'down' : 'right'} size={14}/>{title}</button>{tools}{count != null && <small>{count}</small>}</div>
    {expanded && children}
  </section>
}
export function Dialog({ spec, close, t }) {
  const ref = useRef(null)
  const [filter, set] = useState('')
  useEffect(() => {
    const el = ref.current
    el.showModal()
    if (spec.point) {
      el.style.margin = '0'
      el.style.left = Math.max(4, Math.min(spec.point.x, window.innerWidth - el.offsetWidth - 4)) + 'px'
      el.style.top = Math.max(4, Math.min(spec.point.y, window.innerHeight - el.offsetHeight - 4)) + 'px'
      el.querySelector('.sc-options button')?.focus()
    }
    return () => el.close()
  }, [])
  const { title, fields = [], items, submit, text } = spec
  const choices = items?.filter(([label]) => label.toLowerCase().includes(filter.toLowerCase()))
  function choose(action) { close(); action() }
  return <dialog className={spec.point ? 'sc-dialog sc-context' : 'sc-dialog'} aria-label={title} onKeyDown={e => {
    if (!items || !['ArrowUp','ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const entries = [...ref.current.querySelectorAll('.sc-options button')]
    const i = entries.indexOf(document.activeElement)
    entries[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + entries.length) % entries.length]?.focus()
  }} ref={ref} onCancel={close} onClick={e => { if (e.target === ref.current) close() }}>
    <form onSubmit={e => {
      e.preventDefault()
      if (items) { if (choices.length) choose(choices[0][1]); return }
      const values = Object.fromEntries(new FormData(e.currentTarget))
      choose(() => submit(values))
    }}>
      <div className="sc-row"><strong>{title}</strong><button type="button" onClick={close}>×</button></div>
      {text && <pre>{text}</pre>}
      {items && <><input type="search" autoFocus placeholder={t('筛选…','Filter…')} value={filter} onChange={e => set(e.target.value)}/>
        <div className="sc-options">{choices.map(([label, action], i) => <button key={i} type="button" onClick={() => choose(action)}>{label}</button>)}</div></>}
      {fields.map(([key,label,value,optional], i) => <label key={key}>{label}<input name={key} defaultValue={value} required={!optional} autoFocus={i === 0}/></label>)}
      {!items && <footer><button type="button" onClick={close}>{t('取消','Cancel')}</button><button className="primary">{title}</button></footer>}
    </form>
  </dialog>
}

export function actions({ t, run, show, refs, status, message, setMessage, call, report }) {
  const menu = (title, items, event) => show({ title, items, point: event && { x:event.clientX, y:event.clientY } })
  const confirm = (title, text, submit) => show({ title, text, submit })
  const ask = (title, op, fields, extra = {}) => show({ title, fields, submit: values => run({ op, ...extra, ...values }) })
  const action = (label, op, fields, extra) => [label, () => ask(label, op, fields, extra)]
  const select = (title, list, op, destructive = false) => [title, () => menu(title, list.map(name => [name, () => {
    const submit = () => run({ op, name, confirmed:destructive })
    if (destructive) confirm(title, name, submit); else submit()
  }]))]
  const name = ['name',t('名称','Name')], url = ['url', 'URL']
  const branch = [action(t('新建分支…','Create Branch…'),'createBranch',[name]),
    select(t('切换分支…','Checkout…'), [...refs.branches, ...refs.remoteBranches], 'checkout'),
    select(t('合并分支…','Merge Branch…'), [...refs.branches,...refs.remoteBranches], 'merge', true),
    select(t('删除分支…','Delete Branch…'), refs.branches, 'deleteBranch', true)]
  const stash = [action(t('储藏更改…','Stash…'),'stash',[['message',t('说明','Message'),'',true]]),
    action(t('储藏并包含未跟踪文件…','Stash Including Untracked…'),'stash',[['message',t('说明','Message'),'',true]], { includeUntracked: true }),
    ...refs.stashes.map(({ ref, message }) => [`${ref} ${message}`, () => menu(message, [
      [t('应用','Apply'), () => run({ op: 'stashApply', ref })],
      [t('弹出','Pop'), () => confirm(t('弹出','Pop'),message, () => run({ op: 'stashPop', ref }))],
      [t('删除','Drop'), () => confirm(t('删除储藏','Drop Stash'),message, () => run({ op: 'stashDrop', ref, confirmed:true }))],
    ])])]
  const remote = [action(t('添加远程仓库…','Add Remote…'),'addRemote',[name,url]),
    ...refs.remotes.map(r => [r.name, () => menu(r.name,[action(t('修改地址','Set URL'),'setRemote',[url],{name:r.name}),
      [t('移除','Remove'), () => confirm(t('移除','Remove'),r.name, () => run({ op:'removeRemote',name:r.name,confirmed:true }))]])])]
  const tags = [action(t('创建标签…','Create Tag…'),'createTag',[name]),select(t('删除标签…','Delete Tag…'),refs.tags,'deleteTag',true), select(t('签出标签…','Checkout Tag…'),refs.tags,'checkout',true)]
  const network = [['fetch',t('提取','Fetch')],['pull',t('拉取','Pull')],['push',t('推送','Push')],['sync',t('同步更改','Sync Changes')]].map(([op,label]) => [label, () => {
    if (op === 'fetch') return run({op})
    const go = remote => confirm(label, `${status.branch} ⇄ ${remote || status.upstream || 'origin'}`, () => run({ op, ...(remote && { remote, branch: status.branch }) }))
    if (!status.upstream && refs.remotes.length) menu(label, refs.remotes.map(({name}) => [name, () => go(name)])); else go()
  }])
  const commit = (all = false, amend = false) => {
    if (amend && !message.trim()) {
      call({op:'detail',hash:status.head}).then(last => setMessage(last.message), e => report(e.message))
      return
    }
    if (!message.trim()) return report(t('请输入提交消息','Enter a commit message'))
    if (status.files.some(f => f.conflict)) return report(t('请先解决合并冲突','Resolve merge conflicts first'))
    const tracked = status.files.filter(f => f.x !== '?')
    if (!amend && !all && !tracked.some(f => f.x !== ' ') && !status.merging) all = true
    if (all && !tracked.length) return report(t('没有已跟踪的更改，请先暂存新文件。','No tracked changes. Stage new files first.'))
    const submit = () => run({ op:'commit', message, all, amend }, () => setMessage(''))
    if (amend) confirm(t('修改上次提交','Amend Commit'), message, submit)
    else if (all) confirm(t('提交全部已跟踪更改','Commit All Tracked Changes'), message+'\n\n'+tracked.map(f => f.path).join('\n'), submit)
    else submit()
  }
  const commits = [[t('提交暂存的更改','Commit Staged'), () => commit()], [t('提交全部更改','Commit All'), () => commit(true)],
    [t('修改上次提交','Amend Commit'), () => commit(false,true)], [t('撤销上次提交','Undo Last Commit'), () => confirm(t('撤销上次提交','Undo Last Commit'), status.head, () => run({op:'undoCommit',confirmed:true}))]]
  const more = [...network, ...[[t('提交','Commit'),commits],[t('分支','Branch'),branch],[t('储藏','Stash'),stash],[t('远程仓库','Remote'),remote],[t('标签','Tags'),tags]].map(([label, items]) => [label+'  ›', () => menu(label,items)])]
  if (status.merging) more.push([t('中止合并','Abort Merge'), () => confirm(t('中止合并','Abort Merge'),status.branch, () => run({op:'abortMerge',confirmed:true}))])
  return { more, menu, confirm, branch, commits, commit, network, ask }
}
