import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { normalizeHostname } from './contract.js'

const execFileAsync = promisify(execFile)
const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const LOGIN_URL_RE = /https:\/\/dash\.cloudflare\.com\/argotunnel[^\s"'<>]+/i
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export function certPemPath() {
  return join(homedir(), '.cloudflared', 'cert.pem')
}

export function detectCloudflared(configured = 'cloudflared') {
  const candidate = (configured || 'cloudflared').trim()
  if (candidate !== 'cloudflared') {
    return { installed: existsSync(candidate), path: candidate }
  }
  if (process.platform === 'win32') {
    const common = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ]
    for (const file of common) {
      if (file && existsSync(file)) return { installed: true, path: file }
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 4000,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first) return { installed: true, path: first }
  }
  return { installed: false, path: candidate }
}

export function buildTunnelArgs(settings) {
  const mode = settings.tunnelMode || (settings.tunnelEnabled ? 'named' : 'none')
  if (mode === 'quick') {
    return ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${settings.port}`]
  }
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
  let loginChild = null
  let status = 'stopped'
  let lastError = ''
  let quickUrl = ''
  let activeKey = ''
  let activeMode = 'none'
  let configuredBin = 'cloudflared'
  let loginState = 'idle'
  let loginUrl = ''
  let loginError = ''
  let installing = false

  function stopLogin() {
    if (!loginChild) return
    const current = loginChild
    loginChild = null
    try { current.kill() } catch {}
  }

  function stop() {
    activeKey = ''
    quickUrl = ''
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

  function dispose() {
    stop()
    stopLogin()
  }

  function sync(settings) {
    configuredBin = settings.tunnelBin || 'cloudflared'
    const mode = settings.tunnelMode || (settings.tunnelEnabled ? 'named' : 'none')
    activeMode = mode

    if (mode === 'none') {
      stop()
      lastError = ''
      return
    }
    if (mode === 'named' && !settings.tunnelName) {
      stop()
      lastError = ''
      return
    }

    const key = `${mode}|${configuredBin}|${mode === 'named' ? settings.tunnelName : 'quick'}|${settings.port}`
    if (child && activeKey === key) return
    stop()
    activeKey = key
    status = 'starting'
    lastError = ''
    quickUrl = ''

    const detected = detectCloudflared(configuredBin)
    const bin = detected.path
    const args = buildTunnelArgs({ ...settings, tunnelMode: mode })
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
      if (mode === 'quick') {
        const match = text.match(QUICK_URL_RE)
        if (match) {
          quickUrl = match[0]
          status = 'running'
          lastError = ''
        }
      }
      if (/Registered tunnel connection/i.test(text)) {
        if (mode !== 'quick' || quickUrl) {
          status = 'running'
          lastError = ''
        }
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
      lastError = error.code === 'ENOENT' ? '未找到 cloudflared，请先点击「一键安装 cloudflared」。' : error.message
    })
    proc.on('exit', code => {
      if (child !== proc) return
      child = null
      quickUrl = ''
      if (status !== 'stopped') {
        status = 'error'
        if (!lastError) lastError = `cloudflared 已退出（code=${code ?? 'unknown'}）。`
      }
    })
  }

  async function install(binHint = configuredBin) {
    const before = detectCloudflared(binHint)
    if (before.installed) return before
    if (installing) throw new Error('正在安装 cloudflared，请稍候。')
    installing = true
    try {
      if (process.platform === 'win32') {
        await execFileAsync('winget', [
          'install', '--id', 'Cloudflare.cloudflared', '-e',
          '--accept-package-agreements', '--accept-source-agreements', '--silent',
        ], { windowsHide: true, timeout: 180000 })
      } else if (process.platform === 'darwin') {
        await execFileAsync('brew', ['install', 'cloudflared'], { timeout: 180000 })
      } else {
        throw new Error('当前系统请使用系统包管理器安装 cloudflared。')
      }
      const after = detectCloudflared(binHint)
      if (!after.installed) {
        throw new Error('安装命令已完成，但未检测到 cloudflared，请重启 DSH 或手动填写路径。')
      }
      return after
    } catch (error) {
      const msg = error?.code === 'ENOENT'
        ? '未检测到 winget / brew，请手动安装 Cloudflare.cloudflared。'
        : (error instanceof Error ? error.message : String(error))
      throw new Error(`安装 cloudflared 失败：${msg.slice(0, 200)}`)
    } finally {
      installing = false
    }
  }

  function startLogin(binHint = configuredBin) {
    const detected = detectCloudflared(binHint)
    if (!detected.installed) throw new Error('请先点击「一键安装 cloudflared」。')
    if (loginChild && loginState === 'waiting') {
      return { loginState, loginUrl }
    }
    stopLogin()
    loginState = 'waiting'
    loginUrl = ''
    loginError = ''
    const proc = spawn(detected.path, ['tunnel', '--no-autoupdate', 'login'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    loginChild = proc
    const onLog = chunk => {
      if (loginChild !== proc) return
      const text = chunk.toString('utf8')
      const match = text.match(LOGIN_URL_RE)
      if (match) loginUrl = match[0]
    }
    proc.stdout?.on('data', onLog)
    proc.stderr?.on('data', onLog)
    proc.on('error', error => {
      if (loginChild !== proc) return
      loginChild = null
      loginState = 'error'
      loginError = error.message
    })
    proc.on('exit', code => {
      if (loginChild !== proc) return
      loginChild = null
      if (code === 0 && existsSync(certPemPath())) {
        loginState = 'done'
        loginError = ''
      } else {
        loginState = 'error'
        loginError = '登录未完成或被取消，请重试。'
      }
    })
    return { loginState, loginUrl }
  }

  async function setupNamed({ binHint = configuredBin, tunnelName, hostname }) {
    const detected = detectCloudflared(binHint)
    if (!detected.installed) throw new Error('请先点击「一键安装 cloudflared」。')
    if (!existsSync(certPemPath())) throw new Error('请先点击「1. 登录 Cloudflare」并在浏览器中授权域名。')
    const cleanName = String(tunnelName ?? '').trim() || 'dsh-mcp'
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cleanName)) {
      throw new Error('隧道名称只能包含字母、数字、点、下划线和连字符。')
    }
    const cleanHost = normalizeHostname(hostname)

    let tunnelId = ''
    try {
      const { stdout, stderr } = await execFileAsync(detected.path, [
        'tunnel', '--no-autoupdate', 'create', cleanName,
      ], { windowsHide: true, timeout: 30000 })
      const match = `${stdout}\n${stderr}`.match(UUID_RE)
      if (match) tunnelId = match[0]
    } catch (error) {
      const combined = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`
      if (!/already exists/i.test(combined)) {
        throw new Error(`创建隧道失败：${combined.trim().slice(0, 200)}`)
      }
    }

    if (!tunnelId) {
      const { stdout } = await execFileAsync(detected.path, [
        'tunnel', '--no-autoupdate', 'list', '--output', 'json',
      ], { windowsHide: true, timeout: 30000 })
      const items = JSON.parse(stdout || '[]')
      const hit = Array.isArray(items) ? items.find(t => t?.name === cleanName && !t.deleted_at) : null
      if (!hit?.id) throw new Error(`隧道 "${cleanName}" 已存在，但未能读取其 ID。`)
      tunnelId = hit.id
    }

    await execFileAsync(detected.path, [
      'tunnel', '--no-autoupdate', 'route', 'dns', '--overwrite-dns', tunnelId, cleanHost,
    ], { windowsHide: true, timeout: 30000 })

    return {
      tunnelId,
      tunnelName: cleanName,
      hostname: cleanHost,
      publicUrl: `https://${cleanHost}`,
    }
  }

  return {
    sync,
    stop,
    dispose,
    install,
    startLogin,
    setupNamed,
    snapshot: () => {
      const detected = detectCloudflared(configuredBin)
      const loggedIn = existsSync(certPemPath())
      return {
        mode: activeMode,
        status,
        error: lastError,
        quickUrl,
        installed: detected.installed,
        binPath: detected.path,
        installing,
        loggedIn,
        loginState: loggedIn && loginState === 'waiting' ? 'done' : loginState,
        loginUrl,
        loginError,
      }
    },
  }
}
