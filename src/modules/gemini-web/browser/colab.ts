import { setTimeout as wait } from 'node:timers/promises'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import type { ColabBlocker } from '../colab/types.ts'

export type ColabBrowserRuntime = {
  id: string
  name: string
  status: 'running' | 'idle' | 'completed' | 'crashed' | 'disconnected'
  gpu: string
  highRam?: boolean
  connectedMinutes?: number
  vramUsedMB?: number
  vramTotalMB?: number
  ramUsedMB?: number
  ramTotalMB?: number
  diskFreeGB?: number
  telemetry?: Record<string, unknown>
  traceback?: string
}

export type ColabBrowserSnapshot = {
  blocker?: ColabBlocker
  notebookReady?: boolean
  computeUnits?: number
  burnRatePerHour?: number
  tier?: string
  runtimes: ColabBrowserRuntime[]
  syncedAt: number
}

export type ColabLaunchInput = {
  runId: string
  name: string
  notebookUrl?: string
  gpu: 'T4' | 'L4' | 'A100' | 'H100' | 'CPU'
  highRam?: boolean
  code: string
}

export type ColabLaunchResult = {
  runId: string
  name: string
  notebookUrl: string
  gpu: string
  status: 'blocked' | 'pending'
  blocker?: ColabBlocker
  startedAt: number
}

// A Material dialog may be open even when its host has zero width. Never
// infer consent from a closed dialog left in the DOM or from notebook text.
function inspectGateDOM() {
  if (location.hostname === 'accounts.google.com') return { error: 'AUTH' }
  if (location.hostname !== 'colab.research.google.com') return { error: 'LOADING' }
  const dialogs = [...document.querySelectorAll('md-dialog, dialog[open], [role="dialog"], [role="alertdialog"]')]
  let blocker: ColabBlocker | undefined
  for (const el of dialogs) {
    if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) continue
    const open = (el as HTMLDialogElement).open || el.hasAttribute('open') || el.shadowRoot?.querySelector('dialog[open]')
    if (!open && (el.tagName === 'MD-DIALOG' || !el.getClientRects().length)) continue
    const text = [el.getAttribute('aria-label'), el.textContent, el.shadowRoot?.textContent].join(' ')
    if (/terms\s+of\s+service|服务条款|服務條款|使用条款|使用條款/i.test(text)) return { blocker: 'terms' as const }
    if (!el.closest('colab-runtime-shape-dialog') && !el.querySelector('colab-runtime-shape-dialog') &&
        !/hardware accelerator|硬件加速器|硬體加速器/i.test(text)) blocker = 'confirmation'
  }
  return { blocker }
}

async function inspectGate(page: Page, signal: AbortSignal): Promise<ColabBlocker | undefined> {
  signal.throwIfAborted()
  const gate = await page.evaluate(inspectGateDOM)
  signal.throwIfAborted()
  if (gate?.error === 'AUTH') throw new BridgeError('AUTH')
  if (gate?.error) throw new BridgeError('UNAVAILABLE')
  return gate?.blocker
}

// Serialized by OpenCLI inside the Colab tab; keep all helpers inline.
function readColabDOM() {
  if (location.hostname === 'accounts.google.com') return { error: 'AUTH' }
  if (location.hostname !== 'colab.research.google.com') return { error: 'LOADING' }
  if (document.readyState === 'loading') return { error: 'LOADING' }

  const bodyText = document.body?.innerText || ''
  const titleText = document.title || ''
  const cleanNumber = (s: string) => Number(s.replace(/,/g, ''))

  let computeUnits: number | undefined
  for (const re of [
    /([0-9,]+(?:\.[0-9]+)?)\s*(?:compute\s*units?|个?算力单位)/i,
    /(?:compute\s*units?|剩余算力|算力余额|可用算力)[^0-9]{0,16}([0-9,]+(?:\.[0-9]+)?)/i,
  ]) {
    const m = re.exec(bodyText)
    if (m) {
      const n = cleanNumber(m[1])
      if (Number.isFinite(n) && n >= 0 && n <= 100000) {
        computeUnits = n
        break
      }
    }
  }

  let burnRatePerHour: number | undefined
  const rateMatch = /([0-9]+(?:\.[0-9]+)?)\s*(?:compute\s*units?|units?|个?算力单位|cu)\s*\/\s*(?:h|hr|hour|小时)/i.exec(bodyText)
  if (rateMatch) {
    const n = Number(rateMatch[1])
    if (Number.isFinite(n) && n >= 0 && n <= 200) burnRatePerHour = n
  }

  let tier: string | undefined
  if (/colab\s*pro\+|google\s*ai\s*ultra/i.test(bodyText)) tier = 'Ultra'
  else if (/colab\s*pro|google\s*ai\s*pro/i.test(bodyText)) tier = 'Pro'

  const parseGpu = (text: string) => {
    const m = /\b(H100|A100|L4|V100|T4|TPU(?:\s*v\d[^\s,)]*)?)\b/i.exec(text)
    if (m) return m[1].toUpperCase()
    if (/\bCPU\b/i.test(text)) return 'CPU'
    return 'Unknown'
  }

  let telemetry: Record<string, unknown> | undefined
  let traceback: string | undefined
  const outputs = [...document.querySelectorAll('pre, .output_text, .output_subarea, [role="log"]')]
  for (let i = outputs.length - 1; i >= 0; i--) {
    const text = (outputs[i] as HTMLElement).innerText || outputs[i].textContent || ''
    if (!telemetry) {
      const lines = text.split(/\r?\n/)
      for (let j = lines.length - 1; j >= 0; j--) {
        const idx = lines[j].indexOf('ALPS_COLAB_TELEMETRY:')
        if (idx === -1) continue
        const raw = lines[j].slice(idx + 'ALPS_COLAB_TELEMETRY:'.length).trim()
        try {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            telemetry = parsed
            break
          }
        } catch {}
      }
    }
    if (!traceback && /Traceback \(most recent call last\):/i.test(text)) {
      const lines = text.split(/\r?\n/)
      const start = lines.findIndex(line => /Traceback \(most recent call last\):/i.test(line))
      const slice = start >= 0 ? lines.slice(start) : lines
      traceback = slice.slice(-30).join('\n').slice(0, 4000)
    }
    if (telemetry && traceback) break
  }

  const runtimes: ColabBrowserRuntime[] = []
  const sessionRows = [...document.querySelectorAll('colab-sessions-dialog tr, colab-sessions-dialog [role="row"], .sessions-list [role="listitem"]')]
  for (let i = 0; i < sessionRows.length; i++) {
    const row = sessionRows[i] as HTMLElement
    const text = (row.innerText || row.textContent || '').trim()
    if (!text || /^(name|名称|session|会话)/i.test(text) && !/\b(T4|L4|A100|H100|V100|TPU|CPU)\b/i.test(text)) continue
    const gpu = parseGpu(text)
    const nameMatch = text.split(/\r?\n/).map(s => s.trim()).find(Boolean) || `Colab Session ${i + 1}`
    const ramMatch = /([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)\s*GB/i.exec(text)
    runtimes.push({
      id: row.getAttribute('data-session-id') || `browser-session-${i + 1}`,
      name: nameMatch.slice(0, 120),
      status: /busy|running|执行中|运行中/i.test(text) ? 'running' : 'idle',
      gpu,
      highRam: /high[- ]?ram|高\s*RAM/i.test(text),
      ...(ramMatch ? { ramUsedMB: Math.round(Number(ramMatch[1]) * 1024), ramTotalMB: Math.round(Number(ramMatch[2]) * 1024) } : {}),
    })
  }

  if (!runtimes.length) {
    const connectEl = document.querySelector('colab-connect-button, #connect, button[aria-label*="RAM"], button[aria-label*="Connect"], button[aria-label*="连接"], [aria-label*="runtime"]') as HTMLElement | null
    const connectText = [
      connectEl?.innerText || '',
      connectEl?.getAttribute('aria-label') || '',
      document.querySelector('colab-resource-monitor')?.textContent || '',
    ].join(' ').trim()
    const connected = Boolean(
      connectText && (/RAM|Disk|磁盘|GPU|TPU|Connected|已连接|Busy|正在运行/i.test(connectText) && !/^\s*(Connect|连接|Reconnect|重新连接)\s*$/i.test(connectText))
    ) || Boolean(telemetry)
    if (connected) {
      const gpuFromTelemetry = typeof telemetry?.gpu === 'string' ? telemetry.gpu : undefined
      const gpu = gpuFromTelemetry || parseGpu(`${connectText}\n${bodyText.slice(0, 2000)}`)
      const runningCell = Boolean(document.querySelector('colab-run-button[running], .running, [aria-label*="Interrupt execution"], [aria-label*="中断执行"]'))
      const status: ColabBrowserRuntime['status'] = traceback ? 'crashed'
        : telemetry?.status === 'completed' ? 'completed'
          : telemetry?.status === 'crashed' ? 'crashed'
            : runningCell || telemetry?.status === 'running' ? 'running' : 'idle'
      const nbName = (document.querySelector('#doc-name') as HTMLInputElement | null)?.value
        || titleText.replace(/\s*-\s*Colab\s*$/i, '').trim()
        || 'Colab Notebook'
      runtimes.push({
        id: location.pathname.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'browser-active',
        name: nbName.slice(0, 120),
        status,
        gpu,
        highRam: /high[- ]?ram|高\s*RAM/i.test(connectText),
        ...(telemetry ? { telemetry } : {}),
        ...(traceback ? { traceback } : {}),
      })
    }
  } else if (telemetry || traceback) {
    runtimes[0] = {
      ...runtimes[0],
      ...(traceback ? { status: 'crashed' as const, traceback } : {}),
      ...(telemetry ? { telemetry } : {}),
    }
  }

  return {
    notebookReady: !!document.querySelector('#doc-name') && !!document.querySelector('.cell, colab-cell, colab-run-button'),
    ...(computeUnits !== undefined ? { computeUnits } : {}),
    ...(burnRatePerHour !== undefined ? { burnRatePerHour } : {}),
    ...(tier ? { tier } : {}),
    runtimes,
    syncedAt: Date.now(),
  }
}

function disconnectColabDOM(runtimeId?: string) {
  if (location.hostname === 'accounts.google.com') return { error: 'AUTH' }
  if (location.hostname !== 'colab.research.google.com') return { error: 'UNAVAILABLE' }

  const matchLabel = (el: Element, re: RegExp) => [
    el.getAttribute('aria-label') || '',
    el.getAttribute('title') || '',
    (el as HTMLElement).innerText || el.textContent || '',
  ].some(s => {
    const trimmed = s.trim()
    return trimmed.length > 0 && re.test(trimmed)
  })

  // 1. If a confirmation dialog is already open, confirm termination.
  const confirmButtons = [...document.querySelectorAll('md-dialog button, [role="dialog"] button, mwc-button, button')]
  const confirm = confirmButtons.find(b => matchLabel(b, /^(Yes|Confirm|Disconnect|Terminate|确定|确认|断开连接|终止)$/i)) as HTMLElement | undefined
  if (confirm) {
    confirm.click()
    return { ok: true, step: 'confirmed' }
  }

  // 2. If sessions table is visible, target the matching row or first active row.
  const rows = [...document.querySelectorAll('colab-sessions-dialog tr, colab-sessions-dialog [role="row"], .sessions-list [role="listitem"]')]
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const id = row.getAttribute('data-session-id') || `browser-session-${i + 1}`
    if (runtimeId && id !== runtimeId && !runtimeId.startsWith('drive-')) continue
    const btn = [...row.querySelectorAll('button, [role="button"]')].find(b => matchLabel(b, /(Terminate|Disconnect|Delete|终止|断开|删除)/i)) as HTMLElement | undefined
    if (btn) {
      btn.click()
      return { ok: true, step: 'clicked-row' }
    }
  }

  // 3. Look for direct menu / toolbar disconnect button.
  const direct = [...document.querySelectorAll('button, [role="menuitem"], mwc-menu-item')].find(el =>
    matchLabel(el, /(Disconnect and delete runtime|断开连接并删除运行时|Terminate session|终止会话)/i),
  ) as HTMLElement | undefined
  if (direct) {
    direct.click()
    return { ok: true, step: 'clicked-menu' }
  }

  // 4. Open runtime menu or manage sessions to reveal disconnect controls on next poll.
  const trigger = [...document.querySelectorAll('button, [role="button"], colab-connect-button')].find(el =>
    matchLabel(el, /(Manage sessions|管理会话|Runtime|代码执行程序|Additional connection options|更多连接选项)/i),
  ) as HTMLElement | undefined
  if (trigger) {
    trigger.click()
    return { ok: false, step: 'opened-menu' }
  }

  return { ok: false, step: 'none' }
}

async function waitForColabPage(page: Page, signal: AbortSignal) {
  const until = Date.now() + 30000
  while (true) {
    signal.throwIfAborted()
    const snapshot = await page.evaluate(readColabDOM)
    if (snapshot?.error === 'AUTH') throw new BridgeError('AUTH')
    if (snapshot && !snapshot.error) return snapshot as ColabBrowserSnapshot
    if (Date.now() >= until) throw new BridgeError('UNAVAILABLE')
    await wait(350, undefined, { signal })
  }
}

/**
 * Inspects Google Colab compute units, active runtimes, telemetry markers, and error tracebacks.
 */
export async function inspectColab(page: Page, signal: AbortSignal, targetUrl = 'https://colab.research.google.com/'): Promise<ColabBrowserSnapshot> {
  await page.goto(targetUrl, { waitUntil: 'none' })
  const end = Date.now() + 12000
  const notebook = new URL(targetUrl).pathname !== '/'
  for (;;) {
    const snap = await waitForColabPage(page, signal)
    const blocker = await inspectGate(page, signal)
    if (blocker) return { blocker, runtimes: [], syncedAt: Date.now() }
    if (!notebook || snap.runtimes.some(r => r.telemetry) || Date.now() >= end) return snap
    await wait(500, undefined, { signal })
  }
}

/**
 * Triggers Colab runtime disconnection/termination from the active Colab page and confirms any modal.
 */
export async function disconnectColab(page: Page, signal: AbortSignal, runtimeId?: string, targetUrl = 'https://colab.research.google.com/'): Promise<boolean> {
  await page.goto(targetUrl, { waitUntil: 'none' })
  await waitForColabPage(page, signal)
  for (let attempt = 0; attempt < 4; attempt++) {
    signal.throwIfAborted()
    if (attempt === 0 && await inspectGate(page, signal)) throw new BridgeError('UNAVAILABLE')
    const reply = await page.evaluate(disconnectColabDOM, runtimeId)
    if (reply?.error === 'AUTH') throw new BridgeError('AUTH')
    if (reply?.error) throw new BridgeError('UNAVAILABLE')
    if (reply?.ok) {
      // Allow a brief window to confirm a secondary modal if one opens.
      await wait(350, undefined, { signal })
      const confirm = await page.evaluate(disconnectColabDOM, runtimeId)
      if (confirm?.step === 'confirmed' || reply.step === 'confirmed') return true
      return true
    }
    if (reply?.step === 'none') return false
    await wait(350, undefined, { signal })
  }
  return false
}

function configureColabRuntimeDOM(gpu: string, highRam: boolean) {
  if (location.hostname === 'accounts.google.com') return { error: 'AUTH' }
  if (location.hostname !== 'colab.research.google.com') return { error: 'UNAVAILABLE' }

  const matchLabel = (el: Element, re: RegExp) => [
    el.getAttribute('aria-label') || '',
    el.getAttribute('title') || '',
    (el as HTMLElement).innerText || el.textContent || '',
  ].some(s => {
    const trimmed = s.trim()
    return trimmed.length > 0 && re.test(trimmed)
  })

  const dialog = document.querySelector('colab-runtime-shape-dialog, md-dialog[open], [role="dialog"]')
  if (dialog) {
    const choices = [...dialog.querySelectorAll('label, [role="radio"], [role="option"], md-radio, button')]
    const target = choices.find(el => matchLabel(el, new RegExp(`\\b${gpu}\\b`, 'i'))) as HTMLElement | undefined
    if (!target) return { ok: false, step: 'dialog-open' }
    target.click()
    if (highRam) {
      const ramToggle = [...dialog.querySelectorAll('input[type="checkbox"], [role="switch"], [role="checkbox"], md-checkbox, md-switch')]
        .find(el => matchLabel(el, /(High[- ]?RAM|高\s*RAM|高内存)/i)) as HTMLElement | undefined
      if (ramToggle && ramToggle.getAttribute('aria-checked') !== 'true' && !(ramToggle as HTMLInputElement).checked) {
        ramToggle.click()
      }
    }
    const save = [...dialog.querySelectorAll('button, mwc-button')]
      .find(el => matchLabel(el, /^(Save|Apply|保存|确定)$/i)) as HTMLElement | undefined
    if (save) {
      save.click()
      return { ok: true, step: 'saved' }
    }
    return { ok: false, step: 'dialog-open' }
  }

  const changeItem = [...document.querySelectorAll('[command="change-runtime-type"], [role="menuitem"], mwc-menu-item, button')]
    .find(el => matchLabel(el, /^(Change runtime type|更改运行时类型)$/i)) as HTMLElement | undefined
  if (changeItem) {
    changeItem.click()
    return { ok: false, step: 'opened-dialog' }
  }

  const runtimeMenu = [...document.querySelectorAll('button, [role="menuitem"], [role="button"]')]
    .find(el => matchLabel(el, /^(Runtime|代码执行程序)$/i)) as HTMLElement | undefined
  if (runtimeMenu) {
    runtimeMenu.click()
    return { ok: false, step: 'opened-menu' }
  }

  return { ok: false, step: 'skipped' }
}

function injectAndRunColabDOM(input: ColabLaunchInput) {
  if (location.hostname === 'accounts.google.com') return { error: 'AUTH' }
  if (location.hostname !== 'colab.research.google.com') return { error: 'UNAVAILABLE' }

  const runBtn = document.querySelector<HTMLElement>('colab-run-button, button[aria-label*="Run cell"], button[aria-label*="运行单元格"]')
  if (!runBtn || runBtn.matches(':disabled,[aria-disabled=true],[running]')) return { error: 'LOADING' }
  const titleInput = document.querySelector('#doc-name') as HTMLInputElement | null
  if (titleInput && input.name) {
    titleInput.value = input.name
    titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    titleInput.dispatchEvent(new Event('change', { bubbles: true }))
  }

  let injected = false
  const monacoModels = (window as any).monaco?.editor?.getModels?.()
  if (Array.isArray(monacoModels) && monacoModels.length > 0) {
    // Colab's first model can be the synthetic notebook-python-lsp document.
    const models = monacoModels.filter((m: any) => ['notebook-python', 'python'].includes(m?.getLanguageId?.()))
    if (models.length !== 1) return { error: 'LOADING' }
    const model = models[0]
    model.setValue(input.code)
    injected = model.getValue().replace(/\r\n/g, '\n') === input.code.replace(/\r\n/g, '\n')
  }

  if (!injected) {
    const cmHost = document.querySelector('.CodeMirror') as any
    if (cmHost?.CodeMirror && typeof cmHost.CodeMirror.setValue === 'function') {
      cmHost.CodeMirror.setValue(input.code)
      injected = cmHost.CodeMirror.getValue?.() === input.code
    }
  }

  if (!injected) return { error: 'LOADING' }
  runBtn.click()
  return { ok: true, notebookUrl: location.href }
}

/**
 * Configures runtime hardware, injects a training script into a Colab cell, and triggers execution.
 */
export async function launchColab(page: Page, signal: AbortSignal, input: ColabLaunchInput): Promise<ColabLaunchResult> {
  const targetUrl = input.notebookUrl || 'https://colab.research.google.com/#create=true'
  await page.goto(targetUrl, { waitUntil: 'none' })
  await waitForColabPage(page, signal)
  const result = async (status: ColabLaunchResult['status'], blocker?: ColabBlocker): Promise<ColabLaunchResult> => ({
    runId: input.runId, name: input.name, gpu: input.gpu, status, blocker, startedAt: Date.now(),
    notebookUrl: await page.evaluate(() => location.href),
  })

  for (let step = 0; step < 3; step++) {
    const blocker = await inspectGate(page, signal)
    if (blocker) return result('blocked', blocker)
    const cfg = await page.evaluate(configureColabRuntimeDOM, input.gpu, !!input.highRam)
    if (cfg?.error === 'AUTH') throw new BridgeError('AUTH')
    if (cfg?.ok || cfg?.step === 'skipped') break
    await wait(250, undefined, { signal })
  }

  const until = Date.now() + 20000
  while (true) {
    const blocker = await inspectGate(page, signal)
    if (blocker) return result('blocked', blocker)
    const reply = await page.evaluate(injectAndRunColabDOM, input)
    if (reply?.error === 'AUTH') throw new BridgeError('AUTH')
    if (reply?.ok) {
      // A run click can itself open a consent dialog. Never click Run again.
      await wait(800, undefined, { signal })
      return result('pending', await inspectGate(page, signal))
    }
    if (reply?.error && reply.error !== 'LOADING') throw new BridgeError('UNAVAILABLE')
    if (Date.now() >= until) return result('blocked', 'editor')
    await wait(350, undefined, { signal })
  }
}
