/// <reference path="./dsh-tools.d.ts" />
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { codeOf, requireValid } from '../accounts.ts'
import type { createRuntime } from '../runtime.ts'
import { formatDiagnosticReport } from './monitor.ts'
import type { ColabTemplateKind } from './types.ts'
import { mediaToolDefinitions } from '../images/tools.ts'

type Runtime = ReturnType<typeof createRuntime>

const text = { type: 'string' }
const bool = { type: 'boolean' }
const number = { type: 'number' }
const object = (properties: Record<string, unknown>, additionalProperties = true) => ({
  type: 'object',
  properties,
  additionalProperties,
})
const array = (items: Record<string, unknown>) => ({ type: 'array', items })

const validKinds = new Set<ColabTemplateKind>(['probe', 'lora', 'pytorch'])

const renderJson = (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

/**
 * Builds Colab monitoring and Gemini media tool descriptors bound to the active Google Web runtime.
 */
export function colabToolDefinitions(runtime: Runtime): ToolDefinition[] {
  return [
    {
      name: 'colab_status',
      description: 'Inspect Google Colab Compute Units balance, hourly burn rate, active runtimes, and anomaly alerts.',
      parameters: {
        refresh_browser: { ...bool, description: 'Sync latest Compute Units and active runtime from the Chrome Colab tab first.' },
        run_id: { ...text, description: 'Recheck the original notebook for this launch without submitting code or disconnecting.' },
      },
      output: {
        schema: object({
          enabled: bool,
          running: bool,
          computeUnits: number,
          unitsSource: text,
          totalBurnRate: number,
          estimatedHoursLeft: number,
          lastSyncedAt: number,
          syncError: text,
          alerts: array(object({ code: text, severity: text, runId: text, runName: text })),
          runs: array(object({ id: text, name: text, status: text })),
        }),
        render: renderJson,
      },
      async execute(args: any, exec: { signal?: AbortSignal }) {
        const colab = runtime.colab
        requireValid(colab, 'UNAVAILABLE')
        let syncError: string | undefined
        if (args?.refresh_browser === true || args?.run_id !== undefined) {
          try {
            await colab.sync(exec?.signal, args?.run_id)
          } catch (err) {
            syncError = codeOf(err)
          }
        }
        const snap = colab.snapshot()
        return {
          ...snap,
          ...(syncError ? { syncError } : {}),
        }
      },
    },
    {
      name: 'colab_logs',
      description: 'Read detailed hardware metrics, training progress, Drive checkpoint status, alerts, and traceback for a Colab run.',
      parameters: {
        run_id: { ...text, description: 'Optional run ID; defaults to the most recently updated run.' },
      },
      output: {
        schema: object({
          found: bool,
          report: text,
          run: object({ id: text, name: text, status: text }),
          alerts: array(object({ code: text, severity: text, runId: text, runName: text })),
        }),
        render: renderJson,
      },
      execute(args: any) {
        const colab = runtime.colab
        requireValid(colab, 'UNAVAILABLE')
        const snap = colab.snapshot()
        const run = typeof args?.run_id === 'string' && args.run_id.trim()
          ? snap.runs.find(r => r.id === args.run_id.trim())
          : snap.runs[0]
        if (!run) {
          return { found: false, report: 'No Colab runs recorded yet.', alerts: snap.alerts }
        }
        const alerts = snap.alerts.filter(a => a.runId === run.id)
        return {
          found: true,
          run,
          alerts,
          report: formatDiagnosticReport(run, snap.alerts),
        }
      },
    },
    {
      name: 'colab_template',
      description: 'Generate ready-to-paste Python code for Colab training monitoring probe, LoRA fine-tuning, or PyTorch AMP training.',
      parameters: {
        kind: { type: 'string', enum: ['probe', 'lora', 'pytorch'], required: true, description: 'Template kind.' },
        auto_disconnect: { ...bool, description: 'Call google.colab.runtime.unassign() when training finishes or crashes.' },
        mount_drive: { ...bool, description: 'Mount Google Drive and checkpoint into /content/drive/MyDrive/colab_checkpoints.' },
      },
      output: {
        schema: object({
          title: text,
          code: text,
          webhookURL: text,
          enabled: bool,
        }),
        render: renderJson,
      },
      execute(args: any) {
        const colab = runtime.colab
        requireValid(colab, 'UNAVAILABLE')
        requireValid(validKinds.has(args?.kind), 'INVALID')
        const snap = colab.snapshot()
        const generated = colab.template(args.kind, {
          autoDisconnect: typeof args?.auto_disconnect === 'boolean' ? args.auto_disconnect : undefined,
          mountDrive: typeof args?.mount_drive === 'boolean' ? args.mount_drive : undefined,
        })
        return {
          ...generated,
          webhookURL: snap.webhookURL,
          enabled: snap.enabled,
        }
      },
    },
    {
      name: 'colab_launch',
      description: 'Launch a Python training script or template directly on Google Colab in the bound Chrome profile with selected GPU, pip packages, telemetry probe, and auto-disconnect.',
      parameters: {
        name: { ...text, description: 'Training run display name.' },
        gpu: { type: 'string', enum: ['T4', 'L4', 'A100', 'H100', 'CPU'], description: 'Target Colab accelerator (default T4).' },
        high_ram: { ...bool, description: 'Request High-RAM runtime option when available.' },
        packages: { ...text, description: 'Space- or comma-separated pip packages to install before training.' },
        kind: { type: 'string', enum: ['probe', 'lora', 'pytorch'], description: 'Starter template when code is omitted (default lora).' },
        code: { ...text, description: 'Optional custom Python training script (wrapped with telemetry & auto-disconnect).' },
        notebook_url: { ...text, description: 'Optional existing https://colab.research.google.com/... URL; creates a new notebook if omitted.' },
        auto_disconnect: { ...bool, description: 'Disconnect Colab runtime automatically after completion or error.' },
        mount_drive: { ...bool, description: 'Mount Google Drive for /MyDrive/colab_checkpoints (default true).' },
        download_output: { ...bool, description: 'Zip checkpoints and trigger Chrome download on completion.' },
      },
      output: {
        schema: object({
          computeUnits: number,
          totalBurnRate: number,
          launched: object({ id: text, name: text, status: text }),
          runs: array(object({ id: text, name: text, status: text })),
          alerts: array(object({ code: text, severity: text, runId: text, runName: text })),
        }),
        render: renderJson,
      },
      async execute(args: any, exec: { signal?: AbortSignal }) {
        const colab = runtime.colab
        requireValid(colab, 'UNAVAILABLE')
        const snap = await colab.launch({
          ...(args?.name !== undefined ? { name: args.name } : {}),
          ...(args?.gpu !== undefined ? { gpu: args.gpu } : {}),
          ...(args?.high_ram !== undefined ? { highRam: args.high_ram } : {}),
          ...(args?.packages !== undefined ? { packages: args.packages } : {}),
          ...(args?.kind !== undefined ? { kind: args.kind } : {}),
          ...(args?.code !== undefined ? { code: args.code } : {}),
          ...(args?.notebook_url !== undefined ? { notebookUrl: args.notebook_url } : {}),
          ...(args?.auto_disconnect !== undefined ? { autoDisconnect: args.auto_disconnect } : {}),
          ...(args?.mount_drive !== undefined ? { mountDrive: args.mount_drive } : {}),
          ...(args?.download_output !== undefined ? { downloadOutput: args.download_output } : {}),
        }, exec?.signal)
        return {
          computeUnits: snap.computeUnits,
          totalBurnRate: snap.totalBurnRate,
          launched: snap.launched,
          runs: snap.runs,
          alerts: snap.alerts,
        }
      },
    },
  ]
}

/**
 * Registers Colab diagnostic and template tools on the Host `tools` service.
 */
export function registerColabTools(ctx: any, runtime: Runtime) {
  const registrations = [...colabToolDefinitions(runtime), ...mediaToolDefinitions(runtime)].map(tool =>
    ctx.tools.register(defineTool(tool)),
  )
  return () => {
    for (const dispose of registrations) dispose()
  }
}
