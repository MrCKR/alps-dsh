import { readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const messages = {
  AUTH: '无法确认 Gemini 登录账号，请在对应的 Chrome 配置中检查登录状态。',
  STALE: '账号、页面或模型已变化，请重新检测后再发起请求。',
  OFFLINE: 'OpenCLI 或浏览器连接中断，请运行 opencli doctor 检查指定配置。',
  TIMEOUT: '浏览器请求超时，原请求可能已经提交。',
  PROTOCOL: 'Gemini 返回的协议数据不完整或当前版本不兼容。',
  RATE_LIMIT: 'Gemini 暂时限制了请求，请稍后再试。',
  ABORTED: '已取消浏览器请求。',
  UNAVAILABLE: '未找到可用的 Gemini 网页控件，请确认标签页可见。',
  DRAFT: '网页已存在草稿，请先在浏览器中处理。',
  NO_IMAGE: '网页没有返回本次生成的图片。',
  NO_VIDEO: '网页没有返回视频，请查看原对话。',
  NO_MUSIC: '网页没有返回音乐，请查看原对话。',
  DOWNLOAD: '无法验证本次下载的媒体文件。',
  UPLOAD: '参考图片上传未完成。',
  UNSUPPORTED: '当前网页操作不支持此输入。',
}
export type Failure = keyof typeof messages
export class BridgeError extends Error {
  code: Failure
  constructor(code: Failure, diagnostic?: string) {
    super(diagnostic ?? messages[code])
    this.code = code
  }
}
export function safeError(err: unknown) {
  if (err instanceof BridgeError) return err
  const category = `${(err as any)?.code} ${(err as any)?.name} ${(err as any)?.message}`
  if (/selector_not_found|selector_ambiguous|not_editable|stale_ref/i.test(category)) return new BridgeError('UNAVAILABLE')
  if (/timeout|timed out|deadline/i.test(category)) return new BridgeError('TIMEOUT')
  if (/tab_gone|target_navigat|stale page|page not found|command_result_unknown/i.test(category)) return new BridgeError('STALE')
  return new BridgeError('OFFLINE')
}

export type Page = {
  goto(url: string, options?: { waitUntil?: 'none'; settleMs?: number }): Promise<void>
  waitForApp?(signal:AbortSignal, web:boolean, path?:string): Promise<void>
  getActivePage(): string | undefined
  evaluate(fn: Function, ...args: any[]): Promise<any>
  closeWindow(): Promise<void>
  newTab(url: string): Promise<string | undefined>
  selectTab(target: string): Promise<void>
  setActivePage(target: string): void
  click(selector: string, opts?: { nth?: number }): Promise<{match_level: string}>
  hover(selector: string): Promise<{match_level: string}>
  waitForDownload(pattern?: string, timeoutMs?: number): Promise<{
    downloaded: boolean, filename?: string, url?: string, finalUrl?: string, mime?: string,
    totalBytes?: number, state?: string, danger?: string, error?: string, id?: number
  }>
  fillText(selector: string, text: string): Promise<{match_level: string, verified: boolean}>
  pressKey(key: string): Promise<void>
}
export type Driver = {
  profiles(): Promise<string[]>
  open(session: string, profile: string, web?: boolean): Promise<Page>
}

// OpenCLI 1.8.8: /status may report extensionConnected=false at the top level
// when multiple connected profiles require explicit selection.
export function connected(status: any): string[] {
  if (!status?.ok || !Array.isArray(status.profiles)) throw new BridgeError('OFFLINE')
  if (status.daemonVersion !== '1.8.8') throw new BridgeError('OFFLINE', 'OpenCLI 守护进程版本不兼容，需要 1.8.8。')
  const ids = new Set<string>()
  for (const p of status.profiles) {
    if (p?.extensionConnected === true && typeof p.contextId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(p.contextId)) ids.add(p.contextId)
  }
  return [...ids].sort()
}

// Never resolve from the workspace, PATH, NODE_PATH or project npm configuration.
function globalRoots() {
  const home = homedir()
  if (process.platform === 'win32') {
    const roots = [join(home, 'AppData', 'Roaming', 'npm', 'node_modules')]
    const roaming = process.env.APPDATA
    if (roaming && /^[a-z]:[\\/]/i.test(roaming)) roots.push(join(roaming, 'npm', 'node_modules'))
    return [...new Set(roots)]
  }
  return [join(home, '.npm-global/lib/node_modules'), '/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules']
}
async function globalPage() {
  for (const root of globalRoots()) {
    if (!isAbsolute(root)) continue
    try {
      const base = await realpath(root)
      const target = join('@jackwener', 'opencli')
      const checked = async (name: string) => {
        const path = await realpath(join(base, target, name))
        if (relative(base, path) !== target + sep + name) throw new BridgeError('OFFLINE', 'OpenCLI 的安装路径不受信任。')
        return path
      }
      const pkg = JSON.parse(await readFile(await checked('package.json'), 'utf8'))
      if (pkg.name !== '@jackwener/opencli' || pkg.version !== '1.8.8') {
        throw new BridgeError('OFFLINE', '需要全局安装 @jackwener/opencli 1.8.8。')
      }
      const url = pathToFileURL(await checked(join('dist', 'src', 'browser', 'page.js'))).href
      const { Page } = await import(url)
      if (typeof Page !== 'function') throw new Error()
      return Page
    } catch (err) {
      if (err instanceof BridgeError) throw err
      if ((err as any)?.code !== 'ENOENT') throw new BridgeError('OFFLINE', '无法加载 OpenCLI Page API，请检查全局安装和依赖。')
    }
  }
  throw new BridgeError('OFFLINE', '找不到受信任的全局 OpenCLI 安装，请检查 npm 全局目录和版本 1.8.8。')
}

export const opencli: Driver = {
  async profiles() {
    await globalPage()
    const response = await fetch('http://127.0.0.1:19825/status', {
      headers: { 'X-OpenCLI': '1' }, signal: AbortSignal.timeout(3000), redirect: 'error',
    })
    if (!response.ok) throw new BridgeError('OFFLINE')
    return connected(await response.json())
  },
  async open(session, profile, web = false) {
    const Page = await globalPage()
    // Third positional arg is a hard contextId. Never use preferredContextId.
    const page = new Page(session, 90, profile, web ? 'foreground' : 'background', 'browser')
    page.waitForApp = async (signal:AbortSignal, interactive:boolean, path = '/app') => {
      const until = Date.now() + 120000
      for (;;) {
        signal.throwIfAborted()
        const ready = await page.evaluate((interactive:boolean, expected:string) => {
          if (location.hostname === 'accounts.google.com') return 'AUTH'
          if (location.origin !== 'https://gemini.google.com' || location.pathname !== expected) return 'loading'
          const boot=(window as any).WIZ_global_data
          if (!boot?.SNlM0e || !(boot.oPEP7c || document.querySelector('a[href^="https://accounts.google.com/SignOutOptions"]'))) return 'loading'
          if (interactive && (document.visibilityState!=='visible' || !document.querySelector('button.input-area-switch'))) return 'loading'
          return 'ready'
        }, interactive, path)
        if (ready === 'ready') return
        if (ready === 'AUTH') throw new BridgeError('AUTH')
        if (Date.now()>=until) throw new BridgeError('UNAVAILABLE')
        await page.sleep(0.3)
      }
    }
    return page
  },
}
