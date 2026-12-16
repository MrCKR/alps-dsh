import React, { createElement as h, useEffect, useRef, useState } from 'react'
import css from './diff.css'

// Pair runs of removed and inserted lines, preserving each original line ID.
function paired(lines) {
  const rows = []
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind === ' ') {
      rows.push([i, i])
      i++
      continue
    }
    const left = [], right = []
    while (i < lines.length && lines[i].kind !== ' ') {
      const column = lines[i].kind === '-' ? left : right
      column.push(i++)
    }
    for (let j = 0; j < Math.max(left.length, right.length); j++) rows.push([left[j], right[j]])
  }
  return rows
}

function Hunk({ hunk, split, apply, staged, busy, t }) {
  const [selected, setSelected] = useState([])
  const { lines, header } = hunk
  const selection = new Set(selected)
  const target = selected.length ? t(`所选 ${selected.length} 行`, `${selected.length} selected lines`) : t('此块', 'hunk')
  function cell(index, side) {
    const line = lines[index]
    if (!line) return h('div', { className: 'agd-empty' })
    const { kind, text, oldLine, newLine, noNewline } = line
    const changed = kind !== ' '
    const name = kind === '+' ? 'add' : kind === '-' ? 'del' : 'same'
    const label = t('选择行', 'Select line') + ` ${kind}${kind === '+' ? newLine : oldLine}`
    return h('div', { className: `agd-cell agd-${name}${selection.has(index) ? ' agd-selected' : ''}` },
      apply && h('span', { className: 'agd-check' }, changed && h('input', {
        type: 'checkbox', checked: selection.has(index), disabled: busy, title: label, 'aria-label': label,
        onChange: e => setSelected(e.target.checked ? [...selected, index] : selected.filter(i => i !== index)),
      })),
      side !== 'right' && h('span', { className: 'agd-num' }, oldLine),
      side !== 'left' && h('span', { className: 'agd-num' }, newLine),
      h('span', { className: 'agd-sign' }, kind),
      h('span', { className: 'agd-text' }, text, noNewline && h('span', { title: t('文件末尾没有换行', 'No newline at end of file'), className: 'agd-eof' }, ' ⏎̸')))
  }
  function action(id, label) {
    return h('button', { type: 'button', disabled: busy, onClick: () => apply(id, selected.length ? selected : undefined) }, label + ' ' + target)
  }
  return h('section', null,
    h('div', { className: 'agd-bar agd-hunk' },
      h('span', { className: 'agd-title', title: header }, header),
      selected.length > 0 && h('button', { type: 'button', onClick: () => setSelected([]), title: t('清除选择', 'Clear selection') }, '×'),
      apply && (staged ? action('unstage', t('取消暂存', 'Unstage')) : action('stage', t('暂存', 'Stage'))),
      apply && !staged && action('discard', t('放弃', 'Discard'))),
    h('div', { className: 'agd-code' }, split
      ? paired(lines).map(([left, right], i) => h('div', { className: 'agd-pair', key: i }, cell(left, 'left'), cell(right, 'right')))
      : lines.map((_, i) => h(React.Fragment, { key: i }, cell(i)))))
}

function DiffContent({ request, call, onChange, openFile, t }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)
  const [split, setSplit] = useState(false)
  const latest = useRef()
  latest.current = { call, request }
  useEffect(() => {
    let active = true
    const { call, request } = latest.current
    setError('')
    setBusy(true)
    Promise.resolve().then(() => call({ ...request, op: 'diff' })).then(result => {
      if (active) setData(result)
    }).catch(err => {
      if (active) setError(String(err?.message || err))
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [revision])

  async function apply(hunk, action, lines) {
    const confirmed = action === 'discard'
    if (confirmed && !window.confirm(`${request.path}\n${lines ? t(`永久放弃所选 ${lines.length} 行更改？`, `Permanently discard ${lines.length} selected lines?`) : t('永久放弃此块更改？', 'Permanently discard this hunk?')}${data.added ? t(' 放弃全部内容将删除此文件。', ' Discarding all contents deletes this file.') : ''}`)) return
    setBusy(true)
    setError('')
    try {
      await call({ ...request, op: 'patch', action, version: data.version, confirmed, hunk, lines })
      refresh(n => n + 1)
      await onChange?.()
    } catch (err) {
      setError(String(err?.message || err))
      setBusy(false)
    }
  }
  const source = request.commit ? [request.baseCommit?.slice(0, 8), request.commit.slice(0, 8)].filter(Boolean).join(' → ')
    : request.staged ? t('已暂存', 'Staged') : t('工作树', 'Working tree')
  const title = `${request.path} · ${source}`
  return h('div', { className: 'alps-git-diff', 'aria-busy': busy },
    h('style', null, css),
    h('div', { className: 'agd-bar' },
      h('strong', { className: 'agd-title', title }, title),
      openFile && data && !data.deleted && h('button', { type:'button', onClick: openFile }, t('打开工作区文件','Open working file')),
      h('button', { type: 'button', onClick: () => setSplit(!split) }, split ? t('行内', 'Inline') : t('并排', 'Side by side')),
      h('button', { type: 'button', disabled: busy, title: t('刷新', 'Refresh'), onClick: () => refresh(n => n + 1) }, '↻')),
    error && h('div', { className: 'agd-msg', role: 'alert' }, error),
    busy && !data && h('div', { className: 'agd-msg', role: 'status' }, t('正在加载差异…', 'Loading diff…')),
    data && h('div', { className: 'agd-scroll' },
      !data.hunks.length && h('div', { className: 'agd-msg' }, data.binary ? t('二进制文件', 'Binary file') : data.changed
        ? t('此更改没有可显示的文本差异', 'No displayable text diff for this change') : t('没有更改', 'No changes')),
      data.hunks.map((hunk, i) => h(Hunk, { key: `${data.version}-${i}`, hunk, t, busy, split, staged: request.staged,
        apply: data.readOnly ? null : (action, lines) => apply(i, action, lines) }))))
}

export function DiffView(props) {
  return h(DiffContent, { ...props, key: JSON.stringify(props.request) })
}
