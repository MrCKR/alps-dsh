import React from 'react'
import { SETTINGS_NS } from '../../../shared/modules.js'
import { notebookLink } from '../colab/notebook.js'
import {
  colabDefaults, colabSettings, errorKey, formatColabDiagnostic, initialStatus, request,
} from './management.js'
import CSS from './settings.css'

const h = React.createElement
const SLOT = 'sidebar.right.pane.tab'
const TAB_ID = '@local/alps-dsh/google-colab'
const KIND = 'alps-google-colab'
const plainPhase = () => 'plain'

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

function problem(t, code) {
  return code ? h('div', { role: 'alert', className: 'gw-error' }, t(errorKey(code))) : null
}

function safeTrackerUrl(value) {
  if (typeof value !== 'string' || !value) return ''
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname))
      ? parsed.href : ''
  } catch {
    return ''
  }
}

function insertIntoChat(inputActions, phase, text) {
  if (phase !== 'plain' || typeof inputActions?.captureInsertion !== 'function'
    || typeof inputActions.insertText !== 'function') return false
  const span = inputActions.captureInsertion()
  if (!span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) return false
  return inputActions.insertText(`\n${text}\n`, { ...span, start: span.end })
}

export function ColabSettingsSection({ t, colab = colabDefaults, accounts, run, busy, disabled }) {
  const [draft, setDraft] = React.useState({})
  const [error, setError] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [confirm, setConfirm] = React.useState(false)
  const [saveResult, setSaveResult] = React.useState(null)
  const copying = React.useRef(false)
  const enabledAccounts = accounts.filter(account => account.enabled)
  const values = { ...colab, ...draft }
  const selected = enabledAccounts.some(a => a.profile === values.profile)
  const settings = colabSettings(colab, values, accounts)
  const text = name => t(`geminiWeb.colab.${name}`)
  const pendingChannel = values.profile !== colab.profile || Number(values.port) !== colab.port
  const keyAvailable = colab.running && !pendingChannel && !disabled
  const paused = colab.enabled && !colab.running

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
      setSaveResult(values.profile !== colab.profile || paused ? 'savedBinding' : 'saved')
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
    const onColabKey = async (key, signal) => {
      const current = () => !signal.aborted && copying.current
      if (!current()) return
      if (reveal) return setNotice({ message: 'manual', key })
      try {
        await navigator.clipboard.writeText(key)
        if (current()) setNotice({ message: 'copied' })
      } catch {
        if (current()) setNotice({ message: 'blocked' })
      }
    }
    await run({ action: 'colab-key' }, { onFailure: setError, onImageKey: onColabKey })
    copying.current = false
  }

  const rotate = async () => {
    reset()
    if (await run({ action: 'colab-rotate' }, { onFailure: setError })) setNotice({ message: 'rotated' })
  }

  const number = (key, min, max) => field(text(key), h('input', {
    type: 'number', min, max, step: 1, required: true, disabled: busy,
    value: values[key], onChange: e => edit(key, e.target.value),
  }))

  const onToggle = event => { if (!event.currentTarget.open) reset() }
  const status = colab.running ? text('running') : colab.enabled ? text('stopped') : t('geminiWeb.off')

  return h('details', { className: 'gw-account gw-options', onToggle },
    h('summary', null, text('title'), ' · ', status),
    h('div', { className: 'gw-row' },
      h('span', { className: 'gw-grow', role: 'status' },
        t('geminiWeb.colab.summaryLine', { units: colab.computeUnits, runs: colab.runs.length, alerts: colab.alerts.length })),
      button(text('sync'), () => { reset(); return run({ action: 'colab-sync' }, { onFailure: setError }) }, busy || !colab.enabled || !selected),
      button(text('check'), () => { reset(); return run({ action: 'status' }, { onFailure: setError }) }, busy),
    ),
    problem(t, error || colab.error),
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
      number('port', 1024, 65535),
      number('budgetUnits', 0, 100000),
    ),
    !selected && h('div', { className: 'gw-muted' }, text('accountNote')),
    h('div', { className: 'gw-fields' },
      number('staleMinutes', 1, 60),
      number('idleMinutes', 1, 120),
      field(text('trackerUrl'), h('input', {
        type: 'url', maxLength: 512, placeholder: 'https://wandb.ai/...', disabled: busy,
        value: values.trackerUrl, onChange: e => edit('trackerUrl', e.target.value),
      })),
    ),
    h('label', { className: 'gw-check' }, h('input', {
      type: 'checkbox', checked: values.autoDisconnect, disabled: busy,
      onChange: e => edit('autoDisconnect', e.target.checked),
    }), text('autoDisconnect')),
    h('div', { className: 'gw-muted' }, text('autoDisconnectNote')),
    h('div', { className: 'gw-muted' }, text('restartNote')),
    pendingChannel && h('div', { className: 'gw-muted', role: 'status' }, text('pendingChannel')),
    h('div', { className: 'gw-row' },
      button(text('save'), save, busy || !settings, 'gw-primary'),
      Object.keys(draft).length > 0 && button(t('geminiWeb.cancel'), () => { reset(); setDraft({}) }, busy),
    ),
    saveResult && h('div', { role: 'status', className: saveResult === 'saveFailed' || paused ? 'gw-error' : 'gw-pass' },
      text(saveResult === 'saveFailed' || !paused ? saveResult : 'savedPaused')),
    h('div', { className: 'gw-row' }, text('webhookURL'), h('code', { className: 'gw-grow' }, colab.webhookURL),
      button(text('copyURL'), () => copyValue(colab.webhookURL), busy || pendingChannel)),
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
  )
}

function MeterBar({ label, value, max, unit, warnAt = 0.9 }) {
  if (value === undefined || !max) return null
  const pct = Math.max(0, Math.min(100, Math.round((value / max) * 100)))
  const warn = value / max >= warnAt
  return h('div', { className: 'gw-meter' },
    h('div', { className: 'gw-row' },
      h('span', { className: 'gw-muted gw-grow' }, label),
      h('span', { className: warn ? 'gw-error' : 'gw-muted' }, `${value}/${max}${unit} (${pct}%)`),
    ),
    h('div', { className: 'gw-bar' }, h('div', { className: `gw-bar-fill${warn ? ' gw-bar-warn' : ''}`, style: { width: `${pct}%` } })),
  )
}

export function ColabWorkbenchTab({ useTabInfo, t, useInput, inputActions }) {
  const { tab } = useTabInfo()
  const phase = (useInput ?? plainPhase)(state => state.phase)
  const [data, setData] = React.useState(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [confirmDisconnect, setConfirmDisconnect] = React.useState(null)
  const [templateKind, setTemplateKind] = React.useState('lora')
  const [runName, setRunName] = React.useState('')
  const [gpu, setGpu] = React.useState('T4')
  const [highRam, setHighRam] = React.useState(false)
  const [packages, setPackages] = React.useState('')
  const [notebookUrl, setNotebookUrl] = React.useState('')
  const [autoDisconnect, setAutoDisconnect] = React.useState(true)
  const [mountDrive, setMountDrive] = React.useState(true)
  const [downloadOutput, setDownloadOutput] = React.useState(false)
  const [scriptCode, setScriptCode] = React.useState('')
  const [templateTitle, setTemplateTitle] = React.useState('')
  const [lastLaunchId, setLastLaunchId] = React.useState(null)
  const launchCard = React.useRef(null)
  React.useEffect(() => {
    if (lastLaunchId) launchCard.current?.scrollIntoView({ block: 'nearest' })
  }, [lastLaunchId])
  const active = React.useRef(null)
  const text = name => t(`geminiWeb.colab.${name}`)

  const run = async (body, { initial = false } = {}) => {
    if (active.current || tab.signal.aborted) return null
    const controller = AbortController ? new AbortController() : undefined
    const signal = controller ? AbortSignal.any([controller.signal, tab.signal]) : tab.signal
    active.current = controller || true
    setPending(true)
    setError(null)
    try {
      const result = initial && body.action === 'status'
        ? await initialStatus(signal) : await request(body, signal)
      if (!signal.aborted) {
        setData(result)
        if (result.colab?.template) {
          setScriptCode(result.colab.template.code)
          setTemplateTitle(result.colab.template.title)
        }
        return result
      }
      return null
    } catch (failure) {
      if (!signal.aborted) setError(failure?.code || 'FAILED')
      return null
    } finally {
      if (active.current === (controller || true)) {
        active.current = null
        setPending(false)
      }
    }
  }

  React.useEffect(() => {
    if (!tab.visible) return
    void run({ action: 'status' }, { initial: true })
    const timer = setInterval(() => {
      if (tab.visible && !active.current) void run({ action: 'status' })
    }, 15000)
    return () => {
      clearInterval(timer)
      if (active.current && typeof active.current.abort === 'function') active.current.abort()
      active.current = null
    }
  }, [tab.visible])

  const colab = data?.colab ?? colabDefaults
  const busy = pending || tab.signal.aborted

  const sendText = async (content, insertedKey, copiedKey) => {
    if (insertIntoChat(inputActions, phase, content)) {
      setNotice(text(insertedKey))
      return
    }
    try {
      await navigator.clipboard.writeText(content)
      setNotice(text(copiedKey))
    } catch {
      setNotice(text('copyFailed'))
    }
  }

  const loadTemplate = async () => {
    const result = await run({
      action: 'colab-template',
      kind: templateKind,
      autoDisconnect,
      mountDrive,
      downloadOutput,
      ...(packages.trim() ? { packages: packages.trim() } : {}),
    })
    if (result?.colab?.template) {
      setScriptCode(result.colab.template.code)
      setTemplateTitle(result.colab.template.title)
    }
  }

  const launchTraining = async () => {
    setNotice(null)
    const result = await run({
      action: 'colab-launch',
      ...(runName.trim() ? { name: runName.trim() } : {}),
      ...(notebookUrl.trim() ? { notebookUrl: notebookUrl.trim() } : {}),
      gpu,
      highRam,
      ...(packages.trim() ? { packages: packages.trim() } : {}),
      ...(scriptCode.trim() ? { code: scriptCode } : {}),
      kind: templateKind,
      autoDisconnect,
      mountDrive,
      downloadOutput,
    })
    if (result?.colab?.launched) setLastLaunchId(result.colab.launched.id)
    else if (result) setNotice(text('launchedNotice'))
  }

  const openColab = url => h('a', {
    className: 'gw-link', href: url || 'https://colab.research.google.com/', target: '_blank', rel: 'noopener noreferrer',
  }, text(url ? 'openNotebook' : 'openColab'))
  const unconfirmed = colab.browserBlocker || colab.runs.some(r => r.status === 'pending' || r.blocker)
    || colab.alerts.some(a => a.code === 'HEARTBEAT_LOST')

  const budgetPct = colab.budgetUnits > 0
    ? Math.max(0, Math.min(100, Math.round((colab.computeUnits / colab.budgetUnits) * 100)))
    : null
  const trackerHref = safeTrackerUrl(colab.trackerUrl)

  return h('section', { className: 'alps-gemini alps-colab', 'aria-label': text('tabTitle') },
    h('style', null, CSS),
    h('div', { className: 'gw-colab-header' },
      h('div', { className: 'gw-row' },
        h('strong', { className: 'gw-grow' }, text('tabTitle')),
        h('span', { className: `gw-badge ${colab.running ? 'gw-badge-ok' : ''}` },
          colab.running ? text('running') : colab.enabled ? text('stopped') : t('geminiWeb.off')),
      ),
      h('div', { className: 'gw-row' },
        button(text('sync'), () => run({ action: 'colab-sync' }), busy || !colab.enabled, 'gw-primary'),
        button(text('refresh'), () => run({ action: 'status' }), busy),
        colab.runs.some(r => ['completed', 'crashed', 'disconnected', 'blocked'].includes(r.status))
          && button(text('clear'), () => run({ action: 'colab-clear' }), busy),
        trackerHref && h('a', { href: trackerHref, target: '_blank', rel: 'noopener noreferrer', className: 'gw-link' }, text('openTracker')),
      ),
      colab.lastSyncedAt > 0 && h('div', { className: 'gw-muted' },
        t('geminiWeb.colab.lastSynced', { time: new Date(colab.lastSyncedAt).toLocaleString() })),
    ),
    !colab.enabled && h('div', { className: 'gw-callout' }, text('enableHint')),
    colab.enabled && colab.browserBlocker && h('div', { className: 'gw-alert gw-alert-warn', role: 'alert' },
      h('strong', null, text(`block.${colab.browserBlocker}`)),
      h('div', null, text('reviewBrowser')), openColab()),
    h('div', { className: 'gw-colab-grid' },
      h('div', { className: 'gw-stat' },
        h('div', { className: 'gw-muted' }, text('remainingUnits')),
        h('strong', null, `${colab.computeUnits} CU`),
        h('div', { className: 'gw-muted' }, text(colab.unitsSource !== 'browser' ? 'sourceEstimated' : colab.browserBlocker ? 'lastBalance' : 'sourceBrowser')),
        budgetPct !== null && h('div', { className: 'gw-bar' },
          h('div', { className: `gw-bar-fill${budgetPct <= 10 ? ' gw-bar-warn' : ''}`, style: { width: `${budgetPct}%` } })),
      ),
      h('div', { className: 'gw-stat' },
        h('div', { className: 'gw-muted' }, text('burnRate')),
        h('strong', null, unconfirmed ? '—' : `${colab.totalBurnRate} CU/h`),
        h('div', { className: 'gw-muted' }, unconfirmed ? text('unknownBurn') : colab.estimatedHoursLeft !== null
          ? t('geminiWeb.colab.hoursLeft', { hours: colab.estimatedHoursLeft }) : text('idleNoBurn')),
      ),
    ),
    problem(t, error || colab.error),
    notice && h('div', { role: 'status', className: 'gw-pass' }, notice),
    colab.alerts.length > 0 && h('div', { className: 'gw-alerts', role: 'region', 'aria-label': text('alertsTitle') },
      colab.alerts.map((alert, index) => h('div', {
        key: `${alert.runId}:${alert.code}:${index}`,
        className: `gw-alert ${alert.severity === 'error' ? 'gw-alert-err' : 'gw-alert-warn'}`,
      }, h('strong', null, `${alert.runName} · ${text(`alert.${alert.code}`)}`),
      h('div', { className: 'gw-muted' }, text(`alertHint.${alert.code}`)))),
    ),
    !colab.runs.length
      ? h('div', { className: 'gw-muted gw-empty' }, text('emptyRuns'))
      : colab.runs.map(item => {
          const hw = item.hardware || {}
          const tr = item.training
          const confirming = confirmDisconnect === item.id
          const link = notebookLink(item.notebookUrl)
          const waiting = item.status === 'pending'
          const blocked = item.status === 'blocked'
          const stale = colab.alerts.some(a => a.runId === item.id && a.code === 'HEARTBEAT_LOST')
          const timedOut = colab.alerts.some(a => a.runId === item.id && a.code === 'FIRST_HEARTBEAT_TIMEOUT')
          const badge = stale ? 'stale' : timedOut ? 'unconfirmed' : item.status
          const pills = [
            hw.diskFreeGB !== undefined && {
              key: 'disk',
              label: t('geminiWeb.colab.diskFree', { gb: Number(hw.diskFreeGB).toFixed(1) }),
              warn: hw.diskFreeGB < 5,
            },
            tr?.epoch !== undefined && { key: 'epoch', label: `Epoch ${tr.epoch}${tr.totalEpochs ? `/${tr.totalEpochs}` : ''}` },
            tr?.step !== undefined && { key: 'step', label: `Step ${tr.step}${tr.totalSteps ? `/${tr.totalSteps}` : ''}` },
            tr?.loss !== undefined && { key: 'loss', label: `Loss ${tr.loss === null ? 'NaN' : tr.loss}`, warn: tr.loss === null },
            tr?.valLoss !== undefined && { key: 'val', label: `Val ${tr.valLoss === null ? 'NaN' : tr.valLoss}`, warn: tr.valLoss === null },
            tr?.lr !== undefined && { key: 'lr', label: `LR ${tr.lr}` },
          ].filter(Boolean)
          return h('article', { key: item.id, className: 'gw-account gw-run-card', ref: item.id === lastLaunchId ? launchCard : undefined },
            h('div', { className: 'gw-row' },
              h('div', { className: 'gw-grow' },
                h('strong', null, item.name),
                h('div', { className: 'gw-muted' }, blocked || waiting ? t('geminiWeb.colab.requested', { gpu: hw.gpu }) : `${hw.gpu || 'Unknown'} · ~${Number(hw.burnRatePerHour ?? 0).toFixed(2)} CU/h · ${t('geminiWeb.colab.runMeta', {
                  minutes: Number(item.durationMinutes ?? 0).toFixed(1),
                  units: Number(item.consumedUnits ?? 0).toFixed(2),
                })}`),
              ),
              h('span', { className: `gw-badge gw-status-${badge}` }, text(`runStatus.${badge}`)),
            ),
            (blocked || waiting || item.blocker || stale) && h('div', { className: 'gw-colab-action', role: 'status' },
              item.blocker && h('strong', null, text(`block.${item.blocker}`)),
              blocked && h('div', null, text(!link ? 'noNotebook' : item.blocker ? 'notSubmitted' : 'blockCleared')),
              waiting && h('div', null, text(item.blocker ? 'checkBeforeRetry' : 'waitingHint')),
              h('div', { className: 'gw-muted' }, t(`geminiWeb.colab.${blocked || waiting ? 'attemptAt' : 'updatedAt'}`, { time: new Date(item.updatedAt).toLocaleString() })),
              !!item.checkedAt && h('div', { className: 'gw-muted' }, t('geminiWeb.colab.checkedAt', { time: new Date(item.checkedAt).toLocaleTimeString() })),
              h('div', { className: 'gw-row' }, openColab(link),
                link && button(text('recheck'), () => run({ action: 'colab-sync', runId: item.id }), busy || !colab.enabled)),
            ),
            h(MeterBar, { label: text('gpuUtil'), value: hw.gpuUtil, max: 100, unit: '%', warnAt: 1.1 }),
            h(MeterBar, { label: text('vram'), value: hw.vramUsedMB, max: hw.vramTotalMB, unit: ' MB', warnAt: 0.92 }),
            h(MeterBar, { label: text('ram'), value: hw.ramUsedMB, max: hw.ramTotalMB, unit: ' MB', warnAt: 0.92 }),
            pills.length > 0 && h('div', { className: 'gw-pills' },
              pills.map(pill => h('span', { key: pill.key, className: `gw-pill${pill.warn ? ' gw-pill-warn' : ''}` }, pill.label)),
            ),
            tr?.lossHistory?.length > 1 && h('div', { className: 'gw-muted' },
              `${text('lossTrend')}: ${tr.lossHistory.slice(-6).join(' → ')}`),
            item.checkpoint && h('div', { className: item.checkpoint.driveMounted ? 'gw-muted' : 'gw-error' },
              `${text('checkpoint')}: ${item.checkpoint.path || '-'} (${item.checkpoint.driveMounted ? text('driveOk') : text('driveMissing')})`),
            item.traceback && h('pre', { className: 'gw-code' }, item.traceback),
            h('div', { className: 'gw-row' },
              button(text('sendDiagnostic'), () => sendText(formatColabDiagnostic(item, colab.alerts), 'diagInserted', 'diagCopied'), busy),
              !blocked && !waiting && item.status !== 'disconnected' && button(text('disconnect'), () => setConfirmDisconnect(item.id), busy || confirming, 'gw-error'),
            ),
            confirming && h('div', { className: 'gw-row gw-confirm', role: 'group' },
              h('span', { className: 'gw-grow' }, text('disconnectConfirm')),
              button(t('geminiWeb.cancel'), () => setConfirmDisconnect(null), busy),
              button(text('disconnectNow'), async () => {
                setConfirmDisconnect(null)
                await run({ action: 'colab-disconnect', runId: item.id })
              }, busy, 'gw-error'),
            ),
          )
        }),
    h('details', { className: 'gw-account gw-options', open: true },
      h('summary', null, text('templatesTitle')),
      h('div', { className: 'gw-grid-2' },
        field(text('runName'), h('input', {
          type: 'text', maxLength: 120, placeholder: 'Qwen-LoRA-Run', disabled: busy,
          value: runName, onChange: e => setRunName(e.target.value),
        })),
        field(text('gpu'), h('select', {
          value: gpu, disabled: busy, onChange: e => setGpu(e.target.value),
        }, ['T4', 'L4', 'A100', 'H100', 'CPU'].map(item => h('option', { key: item, value: item }, item)))),
      ),
      h('div', { className: 'gw-fields' },
        field(text('templateKind'), h('select', {
          value: templateKind, disabled: busy, onChange: e => setTemplateKind(e.target.value),
        }, ['probe', 'lora', 'pytorch'].map(kind => h('option', { key: kind, value: kind }, text(`template.${kind}`))))),
      ),
      h('div', { className: 'gw-check-grid' },
        h('label', { className: 'gw-check gw-check-chip' }, h('input', {
          type: 'checkbox', checked: highRam, disabled: busy, onChange: e => setHighRam(e.target.checked),
        }), text('highRam')),
        h('label', { className: 'gw-check gw-check-chip' }, h('input', {
          type: 'checkbox', checked: autoDisconnect, disabled: busy, onChange: e => setAutoDisconnect(e.target.checked),
        }), text('templateAutoDisconnect')),
        h('label', { className: 'gw-check gw-check-chip' }, h('input', {
          type: 'checkbox', checked: mountDrive, disabled: busy, onChange: e => setMountDrive(e.target.checked),
        }), text('templateMountDrive')),
        h('label', { className: 'gw-check gw-check-chip' }, h('input', {
          type: 'checkbox', checked: downloadOutput, disabled: busy, onChange: e => setDownloadOutput(e.target.checked),
        }), text('templateDownloadOutput')),
      ),
      h('div', { className: 'gw-fields' },
        field(text('packages'), h('input', {
          type: 'text', maxLength: 512, placeholder: 'transformers peft accelerate datasets', disabled: busy,
          value: packages, onChange: e => setPackages(e.target.value),
        })),
        field(text('notebookUrl'), h('input', {
          type: 'url', maxLength: 512, placeholder: 'https://colab.research.google.com/...', disabled: busy,
          value: notebookUrl, onChange: e => setNotebookUrl(e.target.value),
        })),
      ),
      h('div', { className: 'gw-row' },
        button(text('generateTemplate'), loadTemplate, busy),
        scriptCode && button(text('copyTemplate'), () => copyValue(scriptCode, 'templateCopied'), busy),
        scriptCode && button(text('insertTemplate'), () => sendText(`\`\`\`python\n${scriptCode}\n\`\`\``, 'templateInserted', 'templateCopied'), busy),
      ),
      templateTitle && h('div', { className: 'gw-muted' }, templateTitle),
      field(text('scriptCode'), h('textarea', {
        className: 'gw-code-editor',
        rows: 8,
        disabled: busy,
        placeholder: text('scriptPlaceholder'),
        value: scriptCode,
        onChange: e => setScriptCode(e.target.value),
      })),
      h('div', { className: 'gw-row' },
        button(text('launchButton'), launchTraining, busy || !colab.enabled, 'gw-primary gw-launch-cta'),
      ),
    ),
  )

  async function copyValue(value, okKey) {
    try {
      await navigator.clipboard.writeText(value)
      setNotice(text(okKey))
    } catch {
      setNotice(text('copyFailed'))
    }
  }
}

export function registerColabSidebar(ctx) {
  const t = ctx.locale.bind(SETTINGS_NS)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: KIND,
    title: () => t('geminiWeb.colab.tabTitle'),
    keepMounted: true,
    guide: [{
      id: 'google-colab',
      order: 40,
      title: () => t('geminiWeb.colab.tabTitle'),
      description: () => t('geminiWeb.colab.tabDescription'),
    }],
  }), 'gemini-web: colab sidebar tab')
  ctx.effect(() => ctx.slots.inject(SLOT, () => ctx.slots.register({
    name: SLOT,
    key: TAB_ID,
    locale: SETTINGS_NS,
  }, ColabWorkbenchTab)), 'gemini-web: colab sidebar body')
}
