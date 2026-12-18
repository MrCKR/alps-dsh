import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { MAX_TEXT } from './contract.js'
import { createPanelModel } from './client/model.js'
import { css } from './style.js'

const paths = {
  plus: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6L6 18',
  down: 'M6 9l6 6 6-6', right: 'M9 6l6 6-6 6',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  star: 'M12 2l3.1 6.4 7 1-5.1 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5.1-5 7-1Z',
  spark: 'M10 4Q10 13 2 13Q10 13 10 22Q10 13 18 13Q10 13 10 4Z M18 1v7M14.5 4.5h7',
}

function Icon({ name, filled }) {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'}
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}

function Button({ icon, label, children, ...props }) {
  return <button type="button" aria-label={label} title={label} {...props}>
    {icon && <Icon name={icon}/>}{children}
  </button>
}

function Rule({ rule, model, t, confirm }) {
  const [expanded, setExpanded] = useState(true)
  return <div className="sp-rule">
    <div className="sp-row">
      <Button className="sp-fold" icon={expanded ? 'down' : 'right'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t(rule.position)}{!expanded && <span>{rule.text}</span>}
      </Button>
      <Button className="sp-muted" onClick={() => model.open(rule)}>{t('edit')}</Button>
      <Button className="sp-danger" icon="trash" label={t('deleteRule')} onClick={() => confirm('deleteRule', rule)}/>
    </div>
    {expanded && <p className="sp-text" dir="auto">{rule.text}</p>}
  </div>
}

function RuleList({ model, data, t, confirm }) {
  const [expanded, setExpanded] = useState(true)
  return <>
    <div className="sp-row">
      {data.rules.length > 0 && <Button icon={expanded ? 'down' : 'right'} label={t('title')}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{data.rules.length}</Button>}
      <Button className="sp-link sp-end" icon="plus" onClick={() => model.open()}>{t('add')}</Button>
    </div>
    {expanded && data.rules.map(rule => <Rule key={rule.id} {...{ rule, model, t, confirm }}/>)}
  </>
}

function Choice({ values, value, onSelect, t, disabled }) {
  return <div className="sp-choice">{values.map(key =>
    <Button key={key} disabled={disabled} aria-pressed={value === key} onClick={() => onSelect(key)}>
      {key === 'favorites' && <Icon name="star"/>}{t(key)}
    </Button>)}
  </div>
}

function Editor({ model, data, draft, t, confirm }) {
  const text = draft[draft.source]
  const empty = !text.trim()
  const tooLong = text.length > MAX_TEXT
  const saved = data.favorites.some(f => f.text === text.trim())
  const selected = data.favorites.find(f => f.id === draft.favoriteId)
  return <>
    <div className="sp-row">
      <strong>{t(draft.id ? 'editRule' : 'addRule')}</strong>
      <Button className="sp-end" icon="close" label={t('close')} onClick={model.close}/>
    </div>
    <Choice t={t} disabled={!!draft.suggestion} values={['system', 'prefix']} value={draft.position} onSelect={position => model.edit({ position })}/>
    <Choice t={t} disabled={!!draft.suggestion} values={['manual', 'favorites']} value={draft.source} onSelect={model.chooseSource}/>
    {draft.source === 'favorites' && <div className="sp-row sp-gap">
      <select disabled={!!draft.suggestion} aria-label={t('favorites')} value={draft.favoriteId} onChange={e => model.selectFavorite(e.target.value)}>
        <option value="">{t('select')}</option>
        {data.favorites.map(f => <option key={f.id} value={f.id}>{f.text.length > 60 ? f.text.slice(0, 60) + '…' : f.text}</option>)}
      </select>
      <Button className="sp-danger" icon="trash" label={t('deleteFavorite')} disabled={!selected || !!draft.suggestion}
        onClick={() => confirm('deleteFavorite', selected)}/>
    </div>}
    <div className="sp-editor sp-gap">
      <textarea dir="auto" readOnly={!!draft.suggestion} aria-label={t('placeholder')} placeholder={t('placeholder')} value={text} aria-invalid={tooLong}
        onChange={e => model.edit({ [draft.source]: e.target.value })}/>
      <div className="sp-row">
        {tooLong && <span className="sp-danger" role="alert">{t('tooLong')} ({MAX_TEXT})</span>}
        <Button icon="spark" className="sp-link sp-end" title={t('aiHint')} disabled={tooLong || !!draft.suggestion}
          onClick={() => model.submit('suggest')}>{t(empty ? 'generate' : 'optimize')}</Button>
      </div>
    </div>
    {draft.suggestion && <div className="sp-preview sp-gap" aria-live="polite">
      <p className="sp-text" dir="auto">{draft.suggestion}</p>
      <div className="sp-row">
        <Button className="sp-end" onClick={model.cancelSuggestion}>{t('cancel')}</Button>
        <Button className="sp-link" onClick={model.acceptSuggestion}>{t('accept')}</Button>
      </div>
    </div>}
    <div className="sp-row sp-gap">
      <Button className={saved ? 'sp-saved' : 'sp-muted'} title={t(saved ? 'stored' : 'starHint')}
        disabled={empty || tooLong || saved || !!draft.suggestion} onClick={() => model.submit('addFavorite')}>
        <Icon name="star" filled={saved}/>{t(saved ? 'stored' : 'favorite')}
      </Button>
      <Button className="sp-primary sp-end" disabled={empty || tooLong || !!draft.suggestion}
        onClick={() => model.submit('saveRule')}>{t(draft.id ? 'save' : 'add')}</Button>
    </div>
  </>
}

export function Panel({ sessionId, t }) {
  const [model] = useState(() => createPanelModel(sessionId))
  const { data, draft, busy, error } = useSyncExternalStore(model.subscribe, model.snapshot)
  const [pending, setPending] = useState(null)
  useEffect(() => model.mount(), [model])
  const props = { model, data, draft, t, confirm: (action, item) => setPending({ action, item }) }
  return <div className="alps-session-prompts">
    <style>{css}</style>
    {pending ? <div role="group">
      <strong>{t(pending.action === 'deleteRule' ? 'confirmRule' : 'confirmFavorite')}</strong>
      <p className="sp-text" dir="auto">{pending.item.text}</p>
      <div className="sp-row">
        <Button className="sp-end" onClick={() => setPending(null)}>{t('cancel')}</Button>
        <Button className="sp-danger" icon="trash" onClick={() => {
          setPending(null)
          void model[pending.action](pending.item.id)
        }}>{t(pending.action)}</Button>
      </div>
    </div> : data && <fieldset disabled={!!busy} aria-busy={!!busy}>
      {draft ? <Editor {...props}/> : <RuleList {...props}/>}
    </fieldset>}
    {busy && <div className="sp-row">
      <progress aria-label={t('loading')}/>
      {busy === 'suggest' && <Button onClick={model.cancelSuggestion}>{t('cancel')}</Button>}
    </div>}
    {error && <div role="alert" className="sp-danger sp-gap">
      {error.detail || t(error.key)}
      {!data && <Button onClick={model.reload}>{t('retry')}</Button>}
    </div>}
  </div>
}
