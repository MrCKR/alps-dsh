import { createElement as h, Fragment, useId, useRef, useState } from 'react'

import { Icon } from './icons.jsx'

const key = 'alps-dsh.git-sidebar.ai.v1'
const fieldStyle = { width: '100%', boxSizing: 'border-box', font: 'inherit', color: 'inherit', background: 'Canvas', border: '1px solid GrayText', borderRadius: 4, padding: 6 }

function preferences() {
  let saved
  try { saved = JSON.parse(localStorage.getItem(key)) } catch { /* Storage may be unavailable. */ }
  return {
    provider: saved?.provider, model: saved?.model,
    prompt: typeof saved?.prompt === 'string' ? saved.prompt : '',
    convention: typeof saved?.convention === 'string' ? saved.convention : 'Conventional Commits',
  }
}

export function AiButton({ call, onMessage, t, disabled }) {
  const title = t('生成提交消息', 'Generate commit message')
  const labelId = useId()
  const dialog = useRef(null)
  const pending = useRef(null)
  const [routes, setRoutes] = useState([])
  const [options, setOptions] = useState(preferences)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const selected = routes.findIndex(r => r.provider === options.provider && r.model === options.model)

  function close() {
    pending.current = null
    setBusy('')
    dialog.current?.close()
  }

  async function request(action) {
    if (disabled || pending.current) return
    const token = Symbol()
    pending.current = token
    setBusy(action)
    setError('')
    try {
      const result = await call({ op: 'generate', action, language: t('zh', 'en'), ...(action === 'message' ? options : {}) })
      if (!dialog.current?.open || pending.current !== token) return
      if (action === 'models') {
        const catalog = JSON.parse(result)
        setRoutes(catalog.routes)
        if (!catalog.routes.length) setError(t('暂无可用模型。', 'No models available.'))
        setOptions(prev => prev.provider ? prev : { ...prev, ...catalog.default })
      } else {
        onMessage(result)
        close()
      }
    } catch (err) {
      if (dialog.current?.open && pending.current === token) setError(err.message || String(err))
    } finally {
      if (pending.current === token) {
        pending.current = null
        setBusy('')
      }
    }
  }

  function save() {
    try { localStorage.setItem(key, JSON.stringify(options)) } catch {
      setError(t('无法保存到本地。', 'Local storage is unavailable.'))
      return
    }
    close()
  }

  const input = (name, label, maxLength, rows) => h('label', null, label,
    h('textarea', { style: { ...fieldStyle, resize: 'vertical' }, rows, maxLength, disabled: !!busy,
      value: options[name], onChange: e => setOptions({ ...options, [name]: e.target.value }) }))
  return h(Fragment, null,
    h('button', { type: 'button', disabled, title, 'aria-label': title, 'aria-haspopup': 'dialog',
      onClick() {
        setRoutes([])
        setOptions(preferences())
        dialog.current.showModal()
        void request('models')
      } }, h(Icon, {name:'sparkle'})),
    h('dialog', { ref: dialog, 'aria-labelledby': labelId,
      style: { width: 'min(420px, 85vw)', maxHeight: '85vh', padding: 18, borderRadius: 8, border: '1px solid GrayText', background: 'Canvas', color: 'CanvasText', boxShadow: '0 12px 48px #0004', whiteSpace: 'normal', textAlign: 'start' },
      onKeyDown: e => e.stopPropagation(), onCancel(e) { e.preventDefault(); close() } },
    h('div', { style: { display: 'grid', gap: 12, gridTemplateColumns: 'minmax(0, 1fr)' } },
      h('strong', { id: labelId }, title),
      h('label', null, t('模型', 'Model'),
        h('select', { value: selected, disabled: !!busy, style: fieldStyle,
          onChange: e => setOptions({ ...options, ...routes[e.target.value] }) },
        h('option', { value: -1, disabled: true }, busy === 'models' ? t('加载中…', 'Loading…') : t('选择模型', 'Select a model')),
        routes.map((route, i) => h('option', { key: i, value: i }, `${route.provider} / ${route.model}`)))),
      input('convention', t('提交规范', 'Commit convention'), 1024, 2),
      input('prompt', t('自定义提示词', 'Custom prompt'), 4096, 4),
      h('small', null, t('生成会将暂存差异和提示词写入会话日志，并发送给所选模型，可能产生费用。请先检查敏感内容。', 'Generation logs the staged diff and instructions in the session and sends them to the selected model. Check for secrets. Charges may apply.')),
      error && h('div', { role: 'alert', style: { overflowWrap: 'anywhere' } }, error),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' } },
        h('button', { type: 'button', onClick: close }, t('关闭', 'Close')),
        h('button', { type: 'button', disabled: !!busy, onClick: save }, t('保存设置', 'Save settings')),
        h('button', { type: 'button', disabled: disabled || !!busy || selected < 0, onClick: () => request('message') },
          busy === 'message' ? t('生成中…', 'Generating…') : t('生成', 'Generate'))))))
}
