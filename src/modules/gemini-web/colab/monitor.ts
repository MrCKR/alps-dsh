import type { ColabAlert, ColabRun, ColabSettings } from './types.ts'

const burnRates: Array<[RegExp, number]> = [
  [/H100/i, 17.5],
  [/A100/i, 7.5],
  [/V100/i, 4.5],
  [/TPU/i, 3.5],
  [/L4/i, 2.2],
  [/T4/i, 1.35],
]

/**
 * Returns an estimated hourly Colab Compute Units rate for a detected accelerator.
 */
export function defaultBurnRate(gpu: string): number {
  for (const [pattern, rate] of burnRates) {
    if (pattern.test(gpu)) return rate
  }
  return 0.1
}

function isNonFiniteLoss(value: number | null | undefined): boolean {
  return value === null || (typeof value === 'number' && !Number.isFinite(value))
}

/**
 * Evaluates active and recent Colab runs against timeout, idle-burn, hardware, and training checks.
 */
export function evaluateAlerts(
  runs: ColabRun[],
  settings: Pick<ColabSettings, 'staleMinutes' | 'idleMinutes'>,
  now = Date.now(),
): ColabAlert[] {
  const alerts: ColabAlert[] = []
  const push = (run: ColabRun, code: ColabAlert['code'], severity: ColabAlert['severity']) => {
    alerts.push({ code, severity, runId: run.id, runName: run.name })
  }

  for (const run of runs) {
    if (run.status === 'blocked' || run.status === 'pending') {
      if (run.status === 'pending' && !run.blocker && now - run.startedAt > settings.staleMinutes * 60_000) {
        push(run, 'FIRST_HEARTBEAT_TIMEOUT', 'warn')
      }
      continue
    }
    if (run.status === 'running' && now - run.updatedAt > settings.staleMinutes * 60_000) {
      push(run, 'HEARTBEAT_LOST', 'error')
    }

    const activeRuntime = run.status !== 'disconnected'
    const burningGpu = run.hardware.burnRatePerHour > 0.5
    const endedUnfreed = run.status === 'completed' || run.status === 'crashed'
    const idleGpu = (run.status === 'idle' || (run.hardware.gpuUtil ?? 100) < 5) && run.durationMinutes >= settings.idleMinutes
    if (activeRuntime && burningGpu && (endedUnfreed || idleGpu)) {
      push(run, 'IDLE_BURN', 'error')
    }

    if (activeRuntime && run.durationMinutes >= 22 * 60) {
      push(run, 'RUNTIME_LIMIT', 'warn')
    }

    if (
      run.status === 'running' &&
      /(A100|H100|L4)/i.test(run.hardware.gpu) &&
      (run.hardware.gpuUtil ?? 100) < 25 &&
      (run.training?.step ?? 0) >= 10
    ) {
      push(run, 'IO_BOTTLENECK', 'warn')
    }

    if (
      run.status === 'running' &&
      run.hardware.vramTotalMB &&
      run.hardware.vramUsedMB !== undefined &&
      run.hardware.vramUsedMB / run.hardware.vramTotalMB >= 0.92
    ) {
      push(run, 'VRAM_HIGH', 'warn')
    }

    if (activeRuntime && run.hardware.diskFreeGB !== undefined && run.hardware.diskFreeGB < 5) {
      push(run, 'DISK_LOW', 'error')
    }

    if (run.training && (isNonFiniteLoss(run.training.loss) || isNonFiniteLoss(run.training.gradNorm))) {
      push(run, 'NAN_LOSS', 'error')
    }

    if (run.status === 'running' && run.durationMinutes >= 15 && !run.checkpoint?.driveMounted) {
      push(run, 'NO_DRIVE_CHECKPOINT', 'warn')
    }
  }

  return alerts
}

/**
 * Formats a concise Markdown diagnostic report for a Colab run so it can be inserted into chat or returned by tools.
 */
export function formatDiagnosticReport(run: ColabRun, alerts: ColabAlert[]): string {
  const hw = run.hardware
  const unconfirmed = run.status === 'blocked' || run.status === 'pending'
  const stale = alerts.some(a => a.runId === run.id && a.code === 'HEARTBEAT_LOST')
  const lines = [
    `### Colab Run: ${run.name} (\`${run.id}\`)`,
    unconfirmed ? `- **Status**: ${run.status} | **Submitted**: ${run.status === 'pending'} | **First heartbeat**: not received | **Requested**: ${hw.gpu}`
      : `- **Status**: ${stale ? 'unknown (last reported running)' : run.status} | **Source**: ${run.source} | **Duration**: ${run.durationMinutes.toFixed(1)} min | **Consumed**: ${run.consumedUnits.toFixed(2)} CU`,
    `- **${unconfirmed ? 'Launch attempt' : 'Last update'}**: ${new Date(run.updatedAt).toISOString()}`,
    ...(run.blocker ? [`- **Blocked by**: ${run.blocker}`] : []),
    ...(run.notebookUrl ? [`- **Notebook**: ${run.notebookUrl}`] : []),
    ...(unconfirmed ? [] : [`- **Accelerator**: ${hw.gpu} (~${hw.burnRatePerHour.toFixed(2)} CU/h)`
      + (hw.gpuUtil !== undefined ? ` | **GPU Util**: ${hw.gpuUtil}%` : '')
      + (hw.vramUsedMB !== undefined && hw.vramTotalMB ? ` | **VRAM**: ${hw.vramUsedMB}/${hw.vramTotalMB} MB` : '')
      + (hw.diskFreeGB !== undefined ? ` | **Disk Free**: ${hw.diskFreeGB.toFixed(1)} GB` : '')]),
  ]

  if (run.training) {
    const t = run.training
    const metrics = [
      t.epoch !== undefined ? `epoch ${t.epoch}${t.totalEpochs ? `/${t.totalEpochs}` : ''}` : undefined,
      t.step !== undefined ? `step ${t.step}${t.totalSteps ? `/${t.totalSteps}` : ''}` : undefined,
      t.loss !== undefined ? `loss=${t.loss === null ? 'NaN' : t.loss}` : undefined,
      t.valLoss !== undefined ? `val_loss=${t.valLoss === null ? 'NaN' : t.valLoss}` : undefined,
      t.lr !== undefined ? `lr=${t.lr}` : undefined,
      t.gradNorm !== undefined ? `grad_norm=${t.gradNorm === null ? 'NaN' : t.gradNorm}` : undefined,
    ].filter(Boolean)
    if (metrics.length) lines.push(`- **Training**: ${metrics.join(', ')}`)
  }

  if (run.checkpoint) {
    lines.push(
      `- **Checkpoint**: \`${run.checkpoint.path || 'none'}\` (Drive ${run.checkpoint.driveMounted ? 'mounted' : 'not mounted'}, updated ${new Date(run.checkpoint.savedAt).toISOString()})`,
    )
  }

  const runAlerts = alerts.filter(a => a.runId === run.id)
  if (runAlerts.length) {
    lines.push(`- **Alerts**: ${runAlerts.map(a => `${a.code} (${a.severity})`).join(', ')}`)
  }

  if (run.traceback) {
    lines.push('', '**Traceback**:', '```python', run.traceback, '```')
  }

  return lines.join('\n')
}
