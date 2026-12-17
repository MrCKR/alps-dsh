export type ColabSettings = {
  enabled: boolean
  profile: string
  binding: string
  port: number
  budgetUnits: number
  staleMinutes: number
  idleMinutes: number
  autoDisconnect: boolean
  trackerUrl: string
}

export type ColabRuntimeStatus = 'running' | 'idle' | 'completed' | 'crashed' | 'disconnected'
export type ColabRunStatus = ColabRuntimeStatus | 'blocked' | 'pending'
export type ColabBlocker = 'terms' | 'confirmation' | 'editor'

export type ColabHardware = {
  gpu: string
  gpuUtil?: number
  vramUsedMB?: number
  vramTotalMB?: number
  ramUsedMB?: number
  ramTotalMB?: number
  diskFreeGB?: number
  burnRatePerHour: number
}

export type ColabTraining = {
  epoch?: number
  totalEpochs?: number
  step?: number
  totalSteps?: number
  loss?: number | null
  valLoss?: number | null
  lr?: number
  gradNorm?: number | null
  etaSeconds?: number
  lossHistory: number[]
}

export type ColabCheckpoint = {
  path: string
  savedAt: number
  driveMounted: boolean
}

export type ColabRun = {
  id: string
  name: string
  source: 'webhook' | 'browser'
  status: ColabRunStatus
  blocker?: ColabBlocker
  notebookUrl?: string
  checkedAt?: number
  startedAt: number
  updatedAt: number
  durationMinutes: number
  consumedUnits: number
  hardware: ColabHardware
  training?: ColabTraining
  checkpoint?: ColabCheckpoint
  traceback?: string
}

export type ColabAlertCode =
  | 'FIRST_HEARTBEAT_TIMEOUT'
  | 'HEARTBEAT_LOST'
  | 'IDLE_BURN'
  | 'RUNTIME_LIMIT'
  | 'IO_BOTTLENECK'
  | 'VRAM_HIGH'
  | 'DISK_LOW'
  | 'NAN_LOSS'
  | 'NO_DRIVE_CHECKPOINT'

export type ColabAlert = {
  code: ColabAlertCode
  severity: 'error' | 'warn'
  runId: string
  runName: string
}

export type ColabHeartbeat = {
  id?: string
  name?: string
  status?: ColabRuntimeStatus
  gpu?: string
  gpuUtil?: number
  vramUsedMB?: number
  vramTotalMB?: number
  ramUsedMB?: number
  ramTotalMB?: number
  diskFreeGB?: number
  burnRatePerHour?: number
  epoch?: number
  totalEpochs?: number
  step?: number
  totalSteps?: number
  loss?: number | null | string
  valLoss?: number | null | string
  lr?: number
  gradNorm?: number | null | string
  etaSeconds?: number
  checkpointPath?: string
  checkpointAt?: number
  driveMounted?: boolean
  traceback?: string
}

export type ColabSnapshot = Omit<ColabSettings, 'binding'> & {
  running: boolean
  error?: string
  webhookURL: string
  computeUnits: number
  unitsSource: 'browser' | 'estimated'
  totalBurnRate: number
  estimatedHoursLeft: number | null
  lastSyncedAt: number
  browserBlocker?: ColabBlocker
  runs: ColabRun[]
  alerts: ColabAlert[]
}

export type ColabTemplateKind = 'probe' | 'lora' | 'pytorch'

export type ColabGpu = 'T4' | 'L4' | 'A100' | 'H100' | 'CPU'

export type ColabLaunchRequest = {
  name?: string
  notebookUrl?: string
  gpu?: ColabGpu
  highRam?: boolean
  packages?: string
  code?: string
  kind?: ColabTemplateKind
  autoDisconnect?: boolean
  mountDrive?: boolean
  downloadOutput?: boolean
}
