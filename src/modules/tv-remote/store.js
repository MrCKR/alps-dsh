/** Atomic JSON settings store for tvRemote under <profileDir>/alps-dsh/tv-remote/settings.json. */
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_SETTINGS, MODULE_DIR_NAME, migrateSettings, normalizeSettings } from './contract.js'

export function openTvRemoteStore(profileDir) {
  const dir = path.join(profileDir, 'alps-dsh', MODULE_DIR_NAME)
  const filePath = path.join(dir, 'settings.json')
  let settings = normalizeSettings(DEFAULT_SETTINGS)
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    settings = migrateSettings(raw)
  } catch {
    settings = normalizeSettings(DEFAULT_SETTINGS)
  }

  let tail = Promise.resolve()

  function save(nextRaw) {
    const next = normalizeSettings(nextRaw)
    const op = tail.then(async () => {
      await mkdir(dir, { recursive: true })
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
      await rename(tmp, filePath)
      settings = next
      return settings
    })
    tail = op.catch(() => {})
    return op
  }

  return {
    filePath,
    getSettings: () => settings,
    save,
    update(patch) {
      const current = settings
      const next = {
        ...current,
        ...patch,
        bindings: patch?.bindings ? { ...current.bindings, ...patch.bindings } : current.bindings,
        learnedKeys: patch?.learnedKeys ?? current.learnedKeys,
      }
      if (patch?.openaiAsrApiKey === '********') {
        next.openaiAsrApiKey = current.openaiAsrApiKey
      }
      if (patch?.aiCorrectionApiKey === '********') {
        next.aiCorrectionApiKey = current.aiCorrectionApiKey
      }
      return save(next)
    },
    settled: () => tail,
  }
}
