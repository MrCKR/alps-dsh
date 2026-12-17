import { createHmac, randomBytes } from 'node:crypto'
import { codeOf, failure, isProfile, profileStore, requireValid } from '../accounts.ts'
import type { ColabBrowserSnapshot, ColabLaunchInput, ColabLaunchResult } from '../browser/colab.ts'
import { defaultBurnRate, evaluateAlerts } from './monitor.ts'
import { notebookLink } from './notebook.js'
import { listenColab } from './server.ts'
import { buildLaunchScript, generateColabTemplate, parsePackages } from './templates.ts'
import type {
  ColabGpu,
  ColabHeartbeat,
  ColabLaunchRequest,
  ColabRun,
  ColabRunStatus,
  ColabSettings,
  ColabSnapshot,
  ColabTemplateKind,
} from './types.ts'

export type ColabOwner = {
  binding(profile: string): string | undefined
  inspect(profile: string, signal: AbortSignal, notebookUrl?: string): Promise<ColabBrowserSnapshot>
  disconnect(profile: string, runtimeId?: string, signal?: AbortSignal): Promise<boolean>
  launch(profile: string, input: ColabLaunchInput, signal: AbortSignal): Promise<ColabLaunchResult>
}

const defaults: ColabSettings = {
  enabled: false,
  profile: '',
  binding: '',
  port: 17869,
  budgetUnits: 1000,
  staleMinutes: 3,
  idleMinutes: 10,
  autoDisconnect: false,
  trackerUrl: '',
}

const scope = 'alps-dsh/gemini-web-colab'
const validStatuses = new Set<ColabRunStatus>(['running', 'idle', 'completed', 'crashed', 'disconnected'])
const validTemplateKinds = new Set<ColabTemplateKind>(['probe', 'lora', 'pytorch'])
const validGpus = new Set<ColabGpu>(['T4', 'L4', 'A100', 'H100', 'CPU'])
const packageToken = /^[a-zA-Z0-9._-]+(?:\[[a-zA-Z0-9._,-]+\])?(?:(?:==|>=|<=|~=|>|<|!=)[a-zA-Z0-9._*,+-]+)?$/

function validNotebookUrl(value: unknown): value is string {
  if (value === undefined || value === '') return true
  if (typeof value !== 'string' || value.length > 512) return false
  try {
    return new URL(value).origin === 'https://colab.research.google.com'
  } catch {
    return false
  }
}

function validTrackerUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false
  if (value === '') return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname))
  } catch {
    return false
  }
}

function validate(value: any): ColabSettings {
  const { enabled, profile, binding, port, budgetUnits, staleMinutes, idleMinutes, autoDisconnect, trackerUrl } = value ?? {}
  requireValid(typeof enabled === 'boolean' && (isProfile(profile) || (!enabled && profile === '')))
  requireValid(typeof binding === 'string' && (/^[a-f0-9]{32}$/.test(binding) || (!enabled && binding === '')))
  requireValid(Number.isInteger(port) && port >= 1024 && port <= 65535)
  requireValid(Number.isInteger(budgetUnits) && budgetUnits >= 0 && budgetUnits <= 100000)
  requireValid(Number.isInteger(staleMinutes) && staleMinutes >= 1 && staleMinutes <= 60)
  requireValid(Number.isInteger(idleMinutes) && idleMinutes >= 1 && idleMinutes <= 120)
  requireValid(typeof autoDisconnect === 'boolean' && validTrackerUrl(trackerUrl))
  return { enabled, profile, binding, port, budgetUnits, staleMinutes, idleMinutes, autoDisconnect, trackerUrl }
}

/**
 * Persists non-secret Colab monitor preferences under the active DSH profile.
 */
export function colabStore(root: string) {
  return profileStore(root, 'gemini-web-colab.json', 'settings', validate, defaults)
}

/**
 * Derives and rotates per-binding local bearer keys stored exclusively in DSH Credentials.
 */
export function colabKeys(credentials: () => any) {
  return async (binding: string, rotate = false) => {
    try {
      const store = credentials()
      const record = await store.modifyRecord(scope, async (prior: unknown) => {
        if (prior && !rotate) return undefined
        return { kind: 'grant', payload: { seed: randomBytes(32).toString('hex') } }
      })
      const seed = record?.payload?.seed
      requireValid(record?.kind === 'grant' && typeof seed === 'string' && /^[0-9a-f]{64}$/.test(seed))
      return createHmac('sha256', Buffer.from(seed, 'hex')).update(`colab-webhook/v1/${binding}`).digest('base64url')
    } catch {
      throw failure('STORAGE')
    }
  }
}

function parseFinite(value: unknown, min = -Infinity, max = Infinity): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

function parseLossField(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') {
    if (/^(nan|[-+]?inf(?:inity)?)$/i.test(value.trim())) return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return undefined
}

function safeId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, 80)
  return /^[a-zA-Z0-9._:-]+$/.test(trimmed) ? trimmed : fallback
}

function safeName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const clean = value.replace(/[\p{C}]/gu, ' ').trim().slice(0, 120)
  return clean || fallback
}

type Dependencies = {
  store: ReturnType<typeof colabStore>
  key: ReturnType<typeof colabKeys>
  listen?: typeof listenColab
}

/**
 * Creates the Colab monitoring service, coordinating local webhook telemetry, browser sync, alerts, and runtimes.
 */
export function createColab(owner: ColabOwner, { store, key, listen = listenColab }: Dependencies) {
  let settings = defaults
  let error: string | undefined
  let failedRead = false
  let listener: Awaited<ReturnType<typeof listenColab>> | undefined
  let stopped = false
  let currentKey = ''
  let serial = Promise.resolve()
  let browserUnits: number | undefined
  let browserBurnRate: number | undefined
  let lastSyncedAt = 0
  let browserBlocker: ColabBrowserSnapshot['blocker']
  let retiredUnits = 0
  const runs = new Map<string, ColabRun>()

  try {
    settings = store.read()
  } catch {
    error = 'STORAGE'
    failedRead = true
  }

  const bound = (s: ColabSettings) => s.enabled && s.binding === owner.binding(s.profile)

  function snapshot(now = Date.now()): ColabSnapshot {
    const { binding, ...publicSettings } = settings
    const running = !!listener && !stopped && bound(settings)
    const list = [...runs.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    const activeRuns = list.filter(r => !['blocked', 'pending', 'disconnected'].includes(r.status))
    const totalBurnRate = Number(activeRuns.reduce((sum, r) => sum + r.hardware.burnRatePerHour, 0).toFixed(2))
    const consumedTotal = retiredUnits + list.reduce((sum, r) => sum + r.consumedUnits, 0)
    const computeUnits = browserUnits !== undefined
      ? browserUnits
      : Math.max(0, Number((settings.budgetUnits - consumedTotal).toFixed(2)))
    const estimatedHoursLeft = totalBurnRate > 0 ? Number((computeUnits / totalBurnRate).toFixed(1)) : null
    const alerts = evaluateAlerts(list, settings, now)
    return {
      ...publicSettings,
      running,
      ...(error ? { error } : {}),
      webhookURL: `http://127.0.0.1:${settings.port}/v1/colab/heartbeat`,
      computeUnits,
      unitsSource: browserUnits !== undefined ? 'browser' : 'estimated',
      totalBurnRate,
      estimatedHoursLeft,
      lastSyncedAt,
      browserBlocker,
      runs: list,
      alerts,
    }
  }

  function mergeRun(source: 'webhook' | 'browser', raw: ColabHeartbeat, now = Date.now()): { run: ColabRun; becameCompleted: boolean } {
    const id = safeId(raw.id, `${source}-default`)
    const existing = runs.get(id)
    const prev = existing?.status === 'blocked' || existing?.status === 'pending' ? undefined : existing
    if (!prev && runs.size >= 32) {
      const oldest = [...runs.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0]
      if (oldest) runs.delete(oldest.id)
    }

    const gpu = safeName(raw.gpu, prev?.hardware.gpu || 'Unknown').slice(0, 64)
    const burnRatePerHour = parseFinite(raw.burnRatePerHour, 0, 200)
      ?? (source === 'browser' ? browserBurnRate : undefined)
      ?? (gpu !== 'Unknown' ? defaultBurnRate(gpu) : prev?.hardware.burnRatePerHour ?? 0.1)

    const status: ColabRunStatus = raw.status && validStatuses.has(raw.status) ? raw.status : prev?.status ?? 'running'
    const startedAt = prev?.startedAt ?? now
    const elapsedHours = prev && prev.status !== 'disconnected' ? Math.max(0, (now - prev.updatedAt) / 3_600_000) : 0
    const consumedUnits = Number(((prev?.consumedUnits ?? 0) + elapsedHours * burnRatePerHour).toFixed(4))
    const durationMinutes = Number(((now - startedAt) / 60_000).toFixed(1))

    const gpuUtil = parseFinite(raw.gpuUtil, 0, 100) ?? prev?.hardware.gpuUtil
    const vramUsedMB = parseFinite(raw.vramUsedMB, 0, 1_000_000) ?? prev?.hardware.vramUsedMB
    const vramTotalMB = parseFinite(raw.vramTotalMB, 1, 1_000_000) ?? prev?.hardware.vramTotalMB
    const ramUsedMB = parseFinite(raw.ramUsedMB, 0, 2_000_000) ?? prev?.hardware.ramUsedMB
    const ramTotalMB = parseFinite(raw.ramTotalMB, 1, 2_000_000) ?? prev?.hardware.ramTotalMB
    const diskFreeGB = parseFinite(raw.diskFreeGB, 0, 100_000) ?? prev?.hardware.diskFreeGB

    const loss = parseLossField(raw.loss)
    const valLoss = parseLossField(raw.valLoss)
    const gradNorm = parseLossField(raw.gradNorm)
    const epoch = parseFinite(raw.epoch, 0, 1_000_000)
    const totalEpochs = parseFinite(raw.totalEpochs, 1, 1_000_000)
    const step = parseFinite(raw.step, 0, 100_000_000)
    const totalSteps = parseFinite(raw.totalSteps, 1, 100_000_000)
    const lr = parseFinite(raw.lr, 0, 100)
    const etaSeconds = parseFinite(raw.etaSeconds, 0, 10_000_000)

    const hasTraining = prev?.training !== undefined || [loss, valLoss, gradNorm, epoch, step, lr].some(v => v !== undefined)
    let training = prev?.training
    if (hasTraining) {
      const nextHistory = [...(prev?.training?.lossHistory ?? [])]
      if (typeof loss === 'number' && Number.isFinite(loss)) {
        nextHistory.push(Number(loss.toFixed(6)))
        if (nextHistory.length > 40) nextHistory.splice(0, nextHistory.length - 40)
      }
      training = {
        ...(prev?.training ?? { lossHistory: [] }),
        ...(epoch !== undefined ? { epoch } : {}),
        ...(totalEpochs !== undefined ? { totalEpochs } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(totalSteps !== undefined ? { totalSteps } : {}),
        ...(loss !== undefined ? { loss } : {}),
        ...(valLoss !== undefined ? { valLoss } : {}),
        ...(lr !== undefined ? { lr } : {}),
        ...(gradNorm !== undefined ? { gradNorm } : {}),
        ...(etaSeconds !== undefined ? { etaSeconds } : {}),
        lossHistory: nextHistory,
      }
    }

    const checkpointPath = typeof raw.checkpointPath === 'string' ? raw.checkpointPath.slice(0, 260) : prev?.checkpoint?.path
    const driveMounted = typeof raw.driveMounted === 'boolean' ? raw.driveMounted : prev?.checkpoint?.driveMounted ?? false
    const checkpoint = (checkpointPath !== undefined || typeof raw.driveMounted === 'boolean')
      ? {
          path: checkpointPath ?? '',
          driveMounted,
          savedAt: parseFinite(raw.checkpointAt, 0) ?? (raw.checkpointPath ? now : prev?.checkpoint?.savedAt ?? now),
        }
      : prev?.checkpoint

    const traceback = typeof raw.traceback === 'string' && raw.traceback.trim()
      ? raw.traceback.trim().slice(-4000)
      : prev?.traceback

    const run: ColabRun = {
      id,
      ...(existing?.notebookUrl ? { notebookUrl: existing.notebookUrl } : {}),
      name: safeName(raw.name, existing?.name || 'Colab Training Run'),
      source: prev?.source === 'webhook' && source === 'browser' ? 'webhook' : source,
      status,
      startedAt,
      updatedAt: now,
      durationMinutes,
      consumedUnits,
      hardware: {
        gpu,
        burnRatePerHour,
        ...(gpuUtil !== undefined ? { gpuUtil } : {}),
        ...(vramUsedMB !== undefined ? { vramUsedMB } : {}),
        ...(vramTotalMB !== undefined ? { vramTotalMB } : {}),
        ...(ramUsedMB !== undefined ? { ramUsedMB } : {}),
        ...(ramTotalMB !== undefined ? { ramTotalMB } : {}),
        ...(diskFreeGB !== undefined ? { diskFreeGB } : {}),
      },
      ...(training ? { training } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(traceback ? { traceback } : {}),
    }

    const becameCompleted = status === 'completed' && prev?.status !== 'completed' && prev?.status !== 'disconnected'
    runs.set(id, run)
    return { run, becameCompleted }
  }

  async function tryAutoDisconnect(run: ColabRun) {
    if (!settings.autoDisconnect || !bound(settings)) return
    try {
      const ok = await owner.disconnect(settings.profile, run.id, AbortSignal.timeout(30000))
      if (ok) {
        const current = runs.get(run.id)
        if (current) runs.set(run.id, { ...current, status: 'disconnected', updatedAt: Date.now() })
      }
    } catch {}
  }

  async function ingestHeartbeat(payload: Record<string, unknown>) {
    requireValid(!stopped && bound(settings), 'UNAVAILABLE')
    const { run, becameCompleted } = mergeRun('webhook', payload as ColabHeartbeat)
    if (becameCompleted) void tryAutoDisconnect(run)
    return { id: run.id, status: run.status }
  }

  async function syncFromBrowser(signal: AbortSignal, runId?: string) {
    requireValid(bound(settings), 'UNAVAILABLE')
    const target = runId === undefined ? undefined : runs.get(runId)
    if (runId !== undefined) requireValid(target && target.notebookUrl)
    const remote = await owner.inspect(settings.profile, signal, target?.notebookUrl)
    signal.throwIfAborted()
    if (target) {
      // A webhook can arrive during inspection. Never replace newer evidence.
      if (runs.get(target.id) !== target) return
      if (!remote.blocker && !remote.notebookReady && !remote.runtimes.some(rt => rt.telemetry?.id === target.id)) {
        throw failure('UNAVAILABLE')
      }
      runs.set(target.id, { ...target, checkedAt: Date.now(), blocker: remote.blocker })
    } else {
      browserBlocker = remote.blocker
    }
    if (remote.blocker) return
    if (remote.computeUnits !== undefined) browserUnits = remote.computeUnits
    if (remote.burnRatePerHour !== undefined) browserBurnRate = remote.burnRatePerHour
    lastSyncedAt = remote.syncedAt || Date.now()
    for (const rt of remote.runtimes) {
      if (target && rt.telemetry?.id !== target.id) continue
      const reported = parseFinite(rt.telemetry?.reportedAt, 1, Date.now() + 60000)
      const prior = runs.get(String(rt.telemetry?.id ?? rt.id))
      if (prior && (prior.status === 'blocked' || prior.status === 'disconnected')) continue
      if (prior && prior.status === 'pending' && rt.telemetry?.id !== prior.id) continue
      // Reloading a notebook may replay the same saved cell output.
      if (reported && prior && prior.status !== 'pending' && reported <= prior.updatedAt) continue
      const payload: ColabHeartbeat = {
        ...(rt.telemetry as ColabHeartbeat | undefined),
        id: safeId((rt.telemetry as any)?.id ?? rt.id, rt.id),
        name: safeName((rt.telemetry as any)?.name ?? rt.name, rt.name),
        status: (rt.telemetry as any)?.status ?? rt.status,
        gpu: (rt.telemetry as any)?.gpu ?? rt.gpu,
        ...(rt.vramUsedMB !== undefined ? { vramUsedMB: rt.vramUsedMB } : {}),
        ...(rt.vramTotalMB !== undefined ? { vramTotalMB: rt.vramTotalMB } : {}),
        ...(rt.ramUsedMB !== undefined ? { ramUsedMB: rt.ramUsedMB } : {}),
        ...(rt.ramTotalMB !== undefined ? { ramTotalMB: rt.ramTotalMB } : {}),
        ...(rt.diskFreeGB !== undefined ? { diskFreeGB: rt.diskFreeGB } : {}),
        ...(rt.traceback ? { traceback: rt.traceback } : {}),
      }
      const { run, becameCompleted } = mergeRun('browser', payload, reported ?? lastSyncedAt)
      if (becameCompleted && !target) await tryAutoDisconnect(run)
    }
    error = undefined
  }

  async function stop() {
    const prev = listener
    listener = undefined
    currentKey = ''
    await prev?.close()
  }

  async function launch(rotate = false) {
    await stop()
    error = undefined
    if (!settings.enabled || stopped) return
    if (!bound(settings)) {
      error = 'UNAVAILABLE'
      return
    }
    try {
      const secret = await key(settings.binding, rotate)
      if (stopped || !bound(settings)) return
      const opened = await listen({
        port: settings.port,
        key: secret,
        onHeartbeat: ingestHeartbeat,
      })
      if (stopped || !bound(settings)) {
        await opened.close()
        return
      }
      listener = opened
      currentKey = secret
    } catch (e) {
      error = codeOf(e) === 'STORAGE' ? 'STORAGE' : 'PORT'
    }
  }

  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = serial.then(fn)
    serial = result.then(() => {}, () => {})
    return result
  }

  const start = exclusive(async () => {
    if (!failedRead) await launch()
  })

  async function handle(input: any, signal: AbortSignal) {
    return exclusive(async () => {
      signal.throwIfAborted()
      requireValid(!stopped, 'ABORTED')
      requireValid(!failedRead, 'STORAGE')
      const { action, ...fields } = input ?? {}

      if (action === 'colab-settings') {
        requireValid(Object.keys(fields).every(k => [
          'enabled', 'profile', 'port', 'budgetUnits', 'staleMinutes', 'idleMinutes', 'autoDisconnect', 'trackerUrl',
        ].includes(k)))
        const binding = owner.binding(fields.profile)
        if (fields.enabled) requireValid(binding, 'UNAVAILABLE')
        const next = validate({ ...fields, binding: binding ?? '' })
        store.save(next)
        if (next.binding !== settings.binding || next.profile !== settings.profile) {
          runs.clear()
          lastSyncedAt = retiredUnits = 0
          browserUnits = browserBurnRate = browserBlocker = undefined
        }
        settings = next
        await launch()
        return snapshot()
      }

      if (action === 'colab-key' || action === 'colab-rotate') {
        requireValid(!Object.keys(fields).length)
        requireValid(listener && bound(settings) && !!currentKey, 'UNAVAILABLE')
        if (action === 'colab-key') return { ...snapshot(), key: currentKey }
        await launch(true)
        return snapshot()
      }

      if (action === 'colab-sync') {
        requireValid(Object.keys(fields).every(k => k === 'runId'))
        await syncFromBrowser(signal, fields.runId)
        return snapshot()
      }

      if (action === 'colab-disconnect') {
        requireValid(Object.keys(fields).every(k => k === 'runId'))
        requireValid(fields.runId === undefined || typeof fields.runId === 'string')
        requireValid(bound(settings), 'UNAVAILABLE')
        const ok = await owner.disconnect(settings.profile, fields.runId, signal)
        if (ok) {
          const targets = fields.runId ? [runs.get(fields.runId)].filter(Boolean) : [...runs.values()]
          for (const run of targets) {
            if (run) runs.set(run.id, { ...run, status: 'disconnected', updatedAt: Date.now() })
          }
        }
        return snapshot()
      }

      if (action === 'colab-heartbeat') {
        await ingestHeartbeat(fields)
        return snapshot()
      }

      if (action === 'colab-clear') {
        requireValid(!Object.keys(fields).length)
        for (const [id, run] of runs) {
          if (['completed', 'crashed', 'disconnected', 'blocked'].includes(run.status)) {
            retiredUnits += run.consumedUnits
            runs.delete(id)
          }
        }
        return snapshot()
      }

      if (action === 'colab-template') {
        requireValid(Object.keys(fields).every(k => ['kind', 'autoDisconnect', 'mountDrive', 'downloadOutput', 'packages'].includes(k)))
        requireValid(validTemplateKinds.has(fields.kind))
        const packages = typeof fields.packages === 'string' ? fields.packages.trim() : ''
        requireValid(packages.length <= 512 && parsePackages(packages).every(p => packageToken.test(p)))
        const template = generateColabTemplate({
          kind: fields.kind,
          webhookURL: `http://127.0.0.1:${settings.port}/v1/colab/heartbeat`,
          autoDisconnect: typeof fields.autoDisconnect === 'boolean' ? fields.autoDisconnect : settings.autoDisconnect,
          mountDrive: typeof fields.mountDrive === 'boolean' ? fields.mountDrive : true,
          downloadOutput: typeof fields.downloadOutput === 'boolean' ? fields.downloadOutput : false,
          packages,
        })
        return { ...snapshot(), template }
      }

      if (action === 'colab-launch') {
        return launchRun(fields as ColabLaunchRequest, signal)
      }

      throw failure('INVALID')
    })
  }

  async function launchRun(fields: ColabLaunchRequest, signal: AbortSignal) {
    requireValid(Object.keys(fields).every(k => [
      'name', 'notebookUrl', 'gpu', 'highRam', 'packages', 'code', 'kind', 'autoDisconnect', 'mountDrive', 'downloadOutput',
    ].includes(k)))
    requireValid(bound(settings), 'UNAVAILABLE')
    const gpu: ColabGpu = fields.gpu ?? 'T4'
    requireValid(validGpus.has(gpu))
    requireValid(validNotebookUrl(fields.notebookUrl))
    const notebookUrl = fields.notebookUrl?.trim() || undefined
    const highRam = fields.highRam === true
    const packages = typeof fields.packages === 'string' ? fields.packages.trim() : ''
    requireValid(packages.length <= 512 && parsePackages(packages).every(p => packageToken.test(p)))
    const rawCode = typeof fields.code === 'string' ? fields.code : ''
    requireValid(rawCode.length <= 64000)
    const kind: ColabTemplateKind = fields.kind ?? 'lora'
    requireValid(validTemplateKinds.has(kind))
    const autoDisconnect = typeof fields.autoDisconnect === 'boolean' ? fields.autoDisconnect : settings.autoDisconnect
    const mountDrive = typeof fields.mountDrive === 'boolean' ? fields.mountDrive : true
    const downloadOutput = typeof fields.downloadOutput === 'boolean' ? fields.downloadOutput : false
    const runId = `colab-${Date.now()}`
    const name = safeName(fields.name, `Colab ${gpu} Run`)
    const fullCode = buildLaunchScript({
      kind,
      code: rawCode,
      packages,
      webhookURL: `http://127.0.0.1:${settings.port}/v1/colab/heartbeat`,
      autoDisconnect,
      mountDrive,
      downloadOutput,
      runId,
      runName: name,
    })
    const launched = await owner.launch(settings.profile, {
      runId,
      name,
      ...(notebookUrl ? { notebookUrl } : {}),
      gpu,
      highRam,
      code: fullCode,
    }, signal)
    const link = notebookLink(launched.notebookUrl) ?? notebookLink(notebookUrl)
    const earlyHeartbeat = runs.get(runId)
    if (earlyHeartbeat) {
      runs.set(runId, { ...earlyHeartbeat, notebookUrl: link })
    } else {
      const { run } = mergeRun('browser', { id: runId, name, gpu, burnRatePerHour: 0 }, launched.startedAt)
      runs.set(runId, { ...run, status: launched.status, blocker: launched.blocker, notebookUrl: link })
    }
    error = undefined
    return { ...snapshot(), launched: runs.get(runId) }
  }

  return {
    handle,
    snapshot,
    start,
    ingest: ingestHeartbeat,
    launch: (req: ColabLaunchRequest, signal = AbortSignal.timeout(60000)) => exclusive(() => launchRun(req, signal)),
    sync: (signal = AbortSignal.timeout(45000), runId?: string) => exclusive(() => syncFromBrowser(signal, runId)),
    template: (kind: ColabTemplateKind, opts?: { autoDisconnect?: boolean; mountDrive?: boolean }) =>
      generateColabTemplate({
        kind,
        webhookURL: `http://127.0.0.1:${settings.port}/v1/colab/heartbeat`,
        autoDisconnect: opts?.autoDisconnect ?? settings.autoDisconnect,
        mountDrive: opts?.mountDrive ?? true,
      }),
    reconcile: () => exclusive(async () => {
      if (!stopped && settings.enabled && !!listener !== bound(settings)) await launch()
    }),
    dispose() {
      stopped = true
      return exclusive(stop)
    },
  }
}
