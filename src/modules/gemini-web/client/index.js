import React from 'react'
import {
  accountPatch, colabDefaults, efforts, errorKey, imageDefaults, imageModes, imageSettings, initialStatus, modes, request, validAlias,
} from './management.js'
import { ColabSettingsSection, registerColabSidebar } from './colab.js'
import CSS from './settings.css'

export { zh, en } from './locales.js'
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']
export function apply(ctx) {
  registerColabSidebar(ctx)
}

const h = React.createElement

function button(label, onClick, disabled, kind = '', ariaLabel) {
  return h('button', { type: 'button', disabled, onClick, className: `gw-button ${kind}`, 'aria-label': ariaLabel }, label)
}

function toggle(label, checked, onClick, disabled) {
  return h('button', {
    type: 'button', role: 'switch', 'aria-label': label, 'aria-checked': checked,
    className: 'mydsh-switch', onClick, disabled,
  }, h('span', { className: 'mydsh-switch-thumb' }))
}

function field(label, control) {
  return h('label', { className: 'gw-field' }, label, control)
}

function aliasField(t, value, onChange, disabled) {
  return field(t('geminiWeb.alias'), h('input', {
    type: 'text', value, required: true, maxLength: 32, autoComplete: 'off', disabled,
    'aria-invalid': !!value && !validAlias(value), onChange: e => onChange(e.target.value),
  }))
}

function problem(t, code) {
  return code ? h('div', { role: 'alert', className: 'gw-error' }, t(errorKey(code))) : null
}

function BindAccount({ t, profiles, run, busy }) {
  const [profile, setProfile] = React.useState('')
  const [alias, setAlias] = React.useState('')
  const selected = profiles.includes(profile) ? profile : ''
  const bind = async () => {
    if (!selected || !validAlias(alias)) return
    if (await run({ action: 'bind', profile: selected, alias: alias.trim() })) {
      setProfile('')
      setAlias('')
    }
  }
  return h('div', { className: 'gw-fields' },
    field(t('geminiWeb.profile'), h('select', {
      value: selected, disabled: busy, onChange: e => {
        setProfile(e.target.value)
        setAlias('')
      },
    }, h('option', { value: '', disabled: true }, t('geminiWeb.choose')),
    profiles.map(id => h('option', { value: id, key: id }, id)))),
    aliasField(t, alias, setAlias, busy || !selected),
    button(t('geminiWeb.bind'), bind, busy || !selected || !validAlias(alias), 'gw-primary'),
  )
}

function AccountOptions({ t, account, run, busy, draft, setDraft }) {
  const mode = draft.mode ?? account.mode
  const patch = accountPatch(account, draft)
  const edit = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const save = async () => {
    if (patch && await run(patch)) setDraft({})
  }
  return h('details', { className: 'gw-options' },
    h('summary', null, t('geminiWeb.options'), ' · ', t(`geminiWeb.${account.mode}`)),
    h('div', { className: 'gw-fields' },
      field(t('geminiWeb.mode'), h('select', {
        value: mode, disabled: busy, onChange: e => edit('mode', e.target.value),
      }, modes.map(id => h('option', { key: id, value: id }, t(`geminiWeb.${id}`))))),
      aliasField(t, draft.alias ?? account.alias, value => edit('alias', value), busy),
      mode === 'stream' && field(t('geminiWeb.effort'), h('select', {
        value: draft.effort ?? account.effort, disabled: busy, onChange: e => edit('effort', e.target.value),
      }, efforts.map(id => h('option', { key: id, value: id }, t(`geminiWeb.${id}`))))),
      field(t('geminiWeb.timeout'), h('input', {
        type: 'number', min: 30, max: 600, step: 1, required: true, disabled: busy,
        value: draft.timeout ?? account.timeout, onChange: e => edit('timeout', e.target.value),
      })),
    ),
    h('div', { className: 'gw-muted' }, t(`geminiWeb.${mode}Note`)),
    mode !== account.mode && h('div', { role: 'status', className: 'gw-muted' }, t('geminiWeb.switchNote')),
    mode !== 'stream' && h('div', { className: 'gw-muted' }, t('geminiWeb.webNote')),
    h('label', { className: 'gw-check' }, h('input', {
      type: 'checkbox', checked: draft.tools ?? account.tools, disabled: busy,
      onChange: e => edit('tools', e.target.checked),
    }), t('geminiWeb.tools')),
    h('div', { className: 'gw-muted' }, t('geminiWeb.toolsNote')),
    h('div', { className: 'gw-row' },
      button(t('geminiWeb.save'), save, busy || !patch, 'gw-primary'),
      Object.keys(draft).length > 0 && button(t('geminiWeb.cancel'), () => setDraft({}), busy),
    ),
  )
}

function Account({ t, account, connected, run, busy, pending }) {
  const { profile, alias, hint, enabled, updatedAt, models } = account
  const [confirm, setConfirm] = React.useState(false)
  const [draft, setDraft] = React.useState({})
  const switching = draft.mode !== undefined && draft.mode !== account.mode
  // A transport failure can leave an earlier PASS in subsequent Host snapshots.
  const [failures, setFailures] = React.useState({})
  const testModel = async modelId => {
    const record = code => setFailures(previous => ({ ...previous, [modelId]: code }))
    const ok = await run({ action: 'test', profile, modelId, mode: account.mode }, { onFailure: record })
    if (ok) record(null)
    return ok
  }
  const remove = () => { setConfirm(false); return run({ action: 'remove', profile }) }
  const testable = connected && enabled && !['AUTH', 'STALE', 'FORBIDDEN'].includes(account.error)
  return h('section', { className: 'gw-account', 'aria-label': alias },
    h('div', { className: 'gw-row' },
      h('div', { className: 'gw-grow' },
        h('strong', null, alias),
        h('div', { className: 'gw-muted' }, [profile, hint].filter(Boolean).join(' · ')),
      ),
      button(t('geminiWeb.remove'), () => setConfirm(true), busy || confirm),
      toggle(`${t('geminiWeb.enabled')} · ${alias}`, enabled,
        () => run({ action: 'update', profile, enabled: !enabled }), busy),
    ),
    confirm && h('div', { className: 'gw-row gw-confirm', role: 'group', onKeyDown: event => {
      if (event.key === 'Escape') setConfirm(false)
    } },
      h('span', { className: 'gw-grow' }, t('geminiWeb.confirm', { alias })),
      button(t('geminiWeb.cancel'), () => setConfirm(false), busy),
      button(t('geminiWeb.removeNow'), remove, busy, 'gw-error'),
    ),
    problem(t, account.error || (!connected && 'OFFLINE')),
    h(AccountOptions, { t, account, run, busy, draft, setDraft }),
    h('div', { className: 'gw-row' },
      h('strong', null, t('geminiWeb.models')),
      h('span', { className: 'gw-muted gw-grow' }, updatedAt > 0
        ? t('geminiWeb.synced', { time: new Date(updatedAt).toLocaleString() }) : t('geminiWeb.never')),
      button(t('geminiWeb.refresh'), () => run({ action: 'refresh', profile }), busy || !enabled || !connected),
    ),
    h('div', { className: 'gw-muted' }, t(!models.length ? 'geminiWeb.noModels'
      : switching ? 'geminiWeb.saveMode' : 'geminiWeb.testNote')),
    account.mode === 'task' && !switching && models.length > 0 && h('div', { className: 'gw-muted' }, t('geminiWeb.taskTest')),
    models.map(model => {
      const { id: modelId, name } = model
      const test = Object.hasOwn(failures, modelId) ? failures[modelId] ?? model.test : model.test
      const testing = pending?.action === 'test' && pending.profile === profile && pending.modelId === modelId
      return h('div', { className: 'gw-row gw-model', key: modelId },
        h('div', { className: 'gw-grow' }, name,
          !testing && (test === 'PASS'
            ? h('div', { role: 'status', className: 'gw-pass' }, t('geminiWeb.pass')) : problem(t, test))),
        button(t(testing ? 'geminiWeb.testing' : 'geminiWeb.test'), () => testModel(modelId),
          busy || switching || !testable || !model.enabled, '', `${t('geminiWeb.test')} · ${name}`),
        toggle(`${alias} · ${name}`, model.enabled,
          () => run({ action: 'update', profile, modelId, modelEnabled: !model.enabled }), busy),
      )
    }),
  )
}

function ImageSettings({ t, image = imageDefaults, accounts, run, busy, disabled }) {
  const [draft, setDraft] = React.useState({})
  const [error, setError] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [confirm, setConfirm] = React.useState(false)
  const copying = React.useRef(false)
  const enabledAccounts = accounts.filter(account => account.enabled)
  const values = { ...image, ...draft }
  // Older snapshots can report chat for edits. Only Spark supports reference images.
  if (values.editing === 'chat') values.editing = 'auto'
  const selected = enabledAccounts.some(a => a.profile === values.profile)
  const settings = imageSettings(image, values, accounts)
  const text = name => t(`geminiWeb.image.${name}`)
  const [saveResult, setSaveResult] = React.useState(null)
  const pendingChannel = values.profile !== image.profile || Number(values.port) !== image.port
  const keyAvailable = image.running && !pendingChannel && !disabled
  const paused = image.enabled && !image.running
  const reset = () => {
    copying.current = false
    setNotice(null)
    setConfirm(false)
    setError(null)
    setSaveResult(null)
  }
  React.useEffect(() => {
    if (!keyAvailable) {
      setNotice(null)
      setConfirm(false)
    }
    return () => { copying.current = false }
  }, [keyAvailable])
  const revealing = notice?.message === 'manual'
  React.useEffect(() => {
    if (!revealing) return
    const timer = setTimeout(() => setNotice(null), 15000)
    return () => clearTimeout(timer)
  }, [revealing])

  const edit = (key, value) => {
    reset()
    setDraft(previous => ({ ...previous, [key]: value }))
  }
  const save = async () => {
    reset()
    const onFailure = code => { setError(code); setSaveResult('saveFailed') }
    if (settings && await run(settings, { onFailure })) {
      setDraft({})
      setSaveResult(values.profile !== image.profile || paused ? 'savedBinding' : 'saved')
    }
  }
  const copyValue = async value => {
    reset()
    try {
      await navigator.clipboard.writeText(value)
      setNotice({ message: 'valueCopied' })
    } catch {
      setNotice({ message: 'copyFailed' })
    }
  }
  const readKey = async reveal => {
    if (!keyAvailable || copying.current) return
    reset()
    copying.current = true
    const onImageKey = async (key, signal) => {
      const current = () => !signal.aborted && copying.current
      if (!current()) return
      if (reveal) return setNotice({ message: 'manual', key })
      try {
        await navigator.clipboard.writeText(key)
        if (current()) setNotice({ message: 'copied' })
      } catch {
        // Discard this response. Only a separate, explicit reveal fetches the key again.
        if (current()) setNotice({ message: 'blocked' })
      }
    }
    await run({ action: 'image-key' }, { onFailure: setError, onImageKey })
    copying.current = false
  }
  const rotate = async () => {
    reset()
    if (await run({ action: 'image-rotate' }, { onFailure: setError })) setNotice({ message: 'rotated' })
  }
  const number = (key, min, max) => field(text(key), h('input', {
    type: 'number', min, max, step: 1, required: true, disabled: busy,
    value: values[key], onChange: e => edit(key, e.target.value),
  }))
  const mode = key => field(text(key), h('select', {
    disabled: busy, value: values[key], onChange: e => edit(key, e.target.value),
  }, imageModes[key].map(id => h('option', { key: id, value: id }, text(id)))))
  const stage = ['opening', 'uploading', 'submitting', 'generating', 'downloading', 'verifying'].includes(image.stage)
    ? text(image.stage) : ''
  const onToggle = event => { if (!event.currentTarget.open) reset() }
  const check = () => { reset(); return run({ action: 'image-check' }, { onFailure: setError }) }
  const status = image.running ? text('running') : image.enabled ? text('stopped') : t('geminiWeb.off')
  return h('details', { className: 'gw-account gw-options', onToggle },
    h('summary', null, text('title'), ' · ', status),
    h('div', { className: 'gw-row' },
      h('span', { className: 'gw-grow', role: 'status' }, t('geminiWeb.image.queue', { count: image.queue }), stage && ` · ${stage}`),
      button(text('check'), check, busy),
    ),
    problem(t, error || accounts.find(a => a.profile === image.profile)?.error || image.error),
    image.enabled && image.generationReady === false && h('div', { className: 'gw-error' },
      t('geminiWeb.image.generationPaused', { model: image.generation === 'task' ? '4 Neon' : '4 Hydrogen' })),
    image.enabled && image.editingReady === false && h('div', { className: 'gw-error' }, text('editingPaused')),
    paused && h('div', { className: 'gw-muted' }, text('retryNote')),
    h('div', { className: 'gw-row' },
      h('strong', { className: 'gw-grow' }, text('enabled')),
      toggle(text('enabled'), values.enabled, () => edit('enabled', !values.enabled),
        busy || (!values.enabled && !enabledAccounts.length)),
    ),
    h('div', { className: 'gw-fields' },
      field(text('profile'), h('select', {
        disabled: busy || !enabledAccounts.length, value: selected ? values.profile : '',
        onChange: e => edit('profile', e.target.value),
      }, h('option', { value: '', disabled: true }, text('choose')),
      enabledAccounts.map(a => h('option', { key: a.profile, value: a.profile }, `${a.alias} · ${a.profile}`)))),
      number('port', 1024, 65535), number('timeout', 60, 1200),
    ),
    !selected && h('div', { className: 'gw-muted' }, text('accountNote')),
    h('div', { className: 'gw-fields' }, mode('generation'), mode('editing')),
    h('div', { className: 'gw-muted' }, text('modeNote')),
    h('div', { className: 'gw-muted' }, text('restartNote')),
    pendingChannel && h('div', { className: 'gw-muted', role: 'status' }, text('pendingChannel')),
    h('div', { className: 'gw-row' },
      button(text('save'), save, busy || !settings, 'gw-primary'),
      Object.keys(draft).length > 0 && button(t('geminiWeb.cancel'), () => { reset(); setDraft({}) }, busy),
    ),
    saveResult && h('div', { role: 'status', className: saveResult === 'saveFailed' || paused ? 'gw-error' : 'gw-pass' },
      text(saveResult === 'saveFailed' || !paused ? saveResult : 'savedPaused')),
    h('strong', null, text('channel')),
    h('div', { className: 'gw-muted' }, text('guide')),
    h('div', { className: 'gw-muted' }, text('timeoutNote')),
    h('div', { className: 'gw-row' }, text('baseURL'), h('code', { className: 'gw-grow' }, image.baseURL),
      button(text('copyURL'), () => copyValue(image.baseURL), busy || pendingChannel)),
    (image.models.length ? image.models : imageDefaults.models).map(model => h('div', { className: 'gw-row', key: model },
      h('code', { className: 'gw-grow' }, model),
      button(text('copyModel'), () => copyValue(model), busy, '', `${text('copyModel')} · ${model}`),
    )),
    h('div', { className: 'gw-muted' }, text('modelNote')),
    h('div', { className: 'gw-row' },
      button(text('copy'), () => readKey(false), busy || !keyAvailable || confirm),
      button(text('rotate'), () => { reset(); setConfirm(true) }, busy || !keyAvailable || confirm),
    ),
    keyAvailable && confirm && h('div', { className: 'gw-row gw-confirm', role: 'group', onKeyDown: event => {
      if (event.key === 'Escape') setConfirm(false)
    } },
      h('span', { className: 'gw-grow' }, text('confirm')),
      button(t('geminiWeb.cancel'), () => setConfirm(false), busy),
      button(text('rotateNow'), rotate, busy, 'gw-error'),
    ),
    notice && h('div', { className: 'gw-row' },
      h('span', { role: 'status' }, text(notice.message)),
      keyAvailable && notice.message === 'blocked' && button(text('show'), () => readKey(true), busy),
      keyAvailable && notice.key && h('code', { className: 'gw-grow' }, notice.key),
      keyAvailable && notice.key && button(text('hide'), reset, false),
    ),
    h('div', { className: 'gw-muted' }, text('privacy')),
    h('div', { className: 'gw-muted' }, text('downloads'), image.outputDir && ` · ${image.outputDir}`),
  )
}

export function GeminiSettings({ t, disabled }) {
  const [data, setData] = React.useState(null)
  const [pending, setPending] = React.useState(null)
  const [error, setError] = React.useState(null)
  const active = React.useRef(null)

  // The Host returns full snapshots. Serialize commands even before React commits disabled buttons.
  const run = async (body, { initial, onFailure = setError, onImageKey } = {}) => {
    if (disabled || active.current) return false
    const controller = new AbortController()
    active.current = controller
    setPending(body)
    setError(null)
    try {
      const result = initial && body.action === 'status'
        ? await initialStatus(controller.signal) : await request(body, controller.signal, onImageKey)
      if (controller.signal.aborted) return false
      setData(result)
      return true
    } catch (failure) {
      if (!controller.signal.aborted) onFailure(failure?.code === 'PASS' ? 'FAILED' : failure?.code || 'FAILED')
      return false
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(null)
      }
    }
  }
  React.useEffect(() => {
    if (!disabled) void run({ action: 'status' }, { initial: true })
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [disabled])

  const available = data?.profiles.filter(id => !data.accounts.some(account => account.profile === id)) ?? []
  const busy = disabled || !!pending
  return h('section', { className: 'alps-gemini', 'aria-label': t('module.geminiWeb.title'), 'aria-busy': !!pending && !disabled },
    h('style', null, CSS),
    h('div', { className: 'gw-muted' }, t('geminiWeb.privacy')),
    h('div', { className: 'gw-row' },
      h('span', { className: 'gw-grow', role: 'status' }, pending && !disabled ? t('geminiWeb.pending')
        : data && t('geminiWeb.profiles', { count: data.profiles.length })),
      button(t('geminiWeb.status'), () => run({ action: 'status' }), busy),
    ),
    problem(t, error || data?.error),
    data && !data.profiles.length && h('div', { className: 'gw-muted' }, t('geminiWeb.noProfiles')),
    available.length > 0 && h(BindAccount, { key: `bind:${available.join('|')}`, t, profiles: available, run, busy }),
    data?.accounts.map(account => h(Account, {
      key: `account:${account.profile}:${account.hint}:${account.mode}`, t, account, connected: data.profiles.includes(account.profile), run,
      busy, pending: disabled ? null : pending,
    })),
    data && h(ImageSettings, { t, image: data.image, accounts: data.accounts, run, busy, disabled }),
    data && h(ColabSettingsSection, { t, colab: data.colab ?? colabDefaults, accounts: data.accounts, run, busy, disabled }),
  )
}
