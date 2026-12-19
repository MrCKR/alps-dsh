import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function resolveCloudflaredBin(configured) {
  const candidate = (configured || 'cloudflared').trim()
  if (candidate !== 'cloudflared') {
    return existsSync(candidate) ? candidate : candidate
  }
  if (process.platform === 'win32') {
    const common = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ]
    for (const file of common) {
      if (file && existsSync(file)) return file
    }
  }
  return 'cloudflared'
}

export function buildTunnelArgs(settings) {
  const credFile = join(homedir(), '.cloudflared', `${settings.tunnelName}.json`)
  const args = ['tunnel', '--no-autoupdate']
  if (existsSync(credFile)) {
    args.push('--credentials-file', credFile)
  }
  args.push('run', '--url', `http://127.0.0.1:${settings.port}`, settings.tunnelName)
  return args
}

export function createTunnelManager() {
  let child = null
  let status = 'stopped'
  let lastError = ''
  let activeKey = ''

  function stop() {
    activeKey = ''
    if (!child) {
      status = 'stopped'
      return
    }
    const current = child
    child = null
    status = 'stopped'
    try {
      current.kill()
    } catch {
      // Ignore already exited child.
    }
  }

  function sync(settings) {
    if (!settings.tunnelEnabled || !settings.tunnelName) {
      stop()
      lastError = ''
      return
    }
    const key = `${settings.tunnelBin}|${settings.tunnelName}|${settings.port}`
    if (child && activeKey === key) return
    stop()
    activeKey = key
    status = 'starting'
    lastError = ''

    const bin = resolveCloudflaredBin(settings.tunnelBin)
    const args = buildTunnelArgs(settings)
    let proc
    try {
      proc = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      status = 'error'
      lastError = error instanceof Error ? error.message : String(error)
      return
    }
    child = proc
    const onLog = chunk => {
      if (child !== proc) return
      const text = chunk.toString('utf8')
      if (/Registered tunnel connection/i.test(text)) {
        status = 'running'
        lastError = ''
      } else if (/\bERR\b/i.test(text) && status !== 'running') {
        lastError = text.trim().split(/\r?\n/).slice(-1)[0].slice(0, 200)
      }
    }
    proc.stdout?.on('data', onLog)
    proc.stderr?.on('data', onLog)
    proc.on('error', error => {
      if (child !== proc) return
      child = null
      status = 'error'
      lastError = error.code === 'ENOENT' ? '未找到 cloudflared 可执行文件。' : error.message
    })
    proc.on('exit', code => {
      if (child !== proc) return
      child = null
      if (status !== 'stopped') {
        status = 'error'
        if (!lastError) lastError = `cloudflared 已退出（code=${code ?? 'unknown'}）。`
      }
    })
  }

  return {
    sync,
    stop,
    snapshot: () => ({ status, error: lastError }),
  }
}
