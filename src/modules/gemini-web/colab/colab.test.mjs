import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { accountStore } from '../accounts.ts'
import { disconnectColab, inspectColab, launchColab } from '../browser/colab.ts'
import { createRuntime } from '../runtime.ts'
import { evaluateAlerts, formatDiagnosticReport } from './monitor.ts'
import { listenColab } from './server.ts'
import { colabKeys, colabStore, createColab } from './service.ts'
import { buildLaunchScript, generateColabTemplate } from './templates.ts'

const validKey = 'test_colab_bearer_key_0123456789_abcdef'
const identity = 'a'.repeat(64)
const headers = { 'user-agent': 'DSH-test' }

test('listenColab enforces loopback host, origin, bearer auth, json limits and ingests heartbeats', async t => {
  const received = []
  const srv = await listenColab({
    port: 0,
    key: validKey,
    async onHeartbeat(payload) {
      received.push(payload)
      return { id: String(payload.id || 'run-1'), status: String(payload.status || 'running') }
    },
  })
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${srv.port}`
  const auth = { authorization: `Bearer ${validKey}` }

  assert.equal((await fetch(`${base}/v1/colab/health`)).status, 401)
  assert.equal((await fetch(`${base}/v1/colab/health`, { headers: { ...auth, origin: 'https://evil.example' } })).status, 403)
  assert.equal((await fetch(`${base}/v1/colab/health`, { headers: auth })).status, 200)
  assert.equal((await fetch(`${base}/v1/colab/unknown`, { method: 'POST', headers: auth })).status, 404)
  assert.equal((await fetch(`${base}/v1/colab/heartbeat`, { method: 'POST', headers: auth, body: 'x' })).status, 415)
  assert.equal((await fetch(`${base}/v1/colab/heartbeat`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: '{bad',
  })).status, 400)

  const ok = await fetch(`${base}/v1/colab/heartbeat`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'lora-1', name: 'Qwen LoRA', status: 'running', gpu: 'A100', step: 12, loss: 0.42 }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, id: 'lora-1', status: 'running' })
  assert.equal(received.length, 1)
  assert.equal(received[0].gpu, 'A100')
})

test('evaluateAlerts detects all 8 anomaly conditions and formats diagnostic report', () => {
  const now = 10_000_000
  const settings = { staleMinutes: 3, idleMinutes: 10 }
  const clean = {
    id: 'clean', name: 'Healthy', source: 'webhook', status: 'running',
    startedAt: now - 5 * 60_000, updatedAt: now - 30_000, durationMinutes: 5, consumedUnits: 0.5,
    hardware: { gpu: 'A100', gpuUtil: 85, vramUsedMB: 20000, vramTotalMB: 40960, diskFreeGB: 50, burnRatePerHour: 7.5 },
    training: { step: 50, loss: 0.3, gradNorm: 1.1, lossHistory: [0.5, 0.3] },
    checkpoint: { path: '/content/drive/MyDrive/ckpt', savedAt: now - 60_000, driveMounted: true },
  }
  assert.deepEqual(evaluateAlerts([clean], settings, now), [])

  const badRuns = [
    {
      ...clean, id: 'r1', name: 'StaleIO', updatedAt: now - 4 * 60_000, durationMinutes: 16,
      hardware: { gpu: 'A100', gpuUtil: 10, vramUsedMB: 39000, vramTotalMB: 40960, diskFreeGB: 2.5, burnRatePerHour: 7.5 },
      training: { step: 15, loss: null, gradNorm: 1.0, lossHistory: [] },
      checkpoint: { path: '/content/ckpt', savedAt: now, driveMounted: false },
    },
    {
      ...clean, id: 'r2', name: 'IdleBurn', status: 'idle', durationMinutes: 22 * 60,
      hardware: { gpu: 'T4', gpuUtil: 0, burnRatePerHour: 1.35 },
      training: undefined,
      checkpoint: undefined,
      traceback: 'Traceback (most recent call last):\nRuntimeError: CUDA out of memory',
    },
  ]

  const alerts = evaluateAlerts(badRuns, settings, now)
  const codes = new Set(alerts.map(a => a.code))
  for (const expected of [
    'HEARTBEAT_LOST', 'IDLE_BURN', 'RUNTIME_LIMIT', 'IO_BOTTLENECK',
    'VRAM_HIGH', 'DISK_LOW', 'NAN_LOSS', 'NO_DRIVE_CHECKPOINT',
  ]) {
    assert.ok(codes.has(expected), `missing alert ${expected}`)
  }

  const report = formatDiagnosticReport(badRuns[1], alerts)
  assert.match(report, /IdleBurn/)
  assert.match(report, /IDLE_BURN/)
  assert.match(report, /CUDA out of memory/)
})

test('generateColabTemplate builds probe, lora and pytorch templates with telemetry, Drive and auto-disconnect', () => {
  for (const kind of ['probe', 'lora', 'pytorch']) {
    const out = generateColabTemplate({ kind, webhookURL: 'http://127.0.0.1:17869/v1/colab/heartbeat', autoDisconnect: true, mountDrive: true })
    assert.ok(out.title.length > 0)
    assert.match(out.code, /ALPS_COLAB_TELEMETRY:/)
    assert.match(out.code, /nvidia-smi/)
    assert.match(out.code, /drive\.mount\("\/content\/drive"\)/)
    assert.match(out.code, /runtime\.unassign\(\)/)
    assert.match(out.code, /AUTO_DISCONNECT = True/)
  }
  const noDrive = generateColabTemplate({ kind: 'probe', autoDisconnect: false, mountDrive: false })
  assert.doesNotMatch(noDrive.code, /drive\.mount/)
  assert.match(noDrive.code, /AUTO_DISCONNECT = False/)

  const wrapped = buildLaunchScript({
    kind: 'lora',
    code: 'msg = """hello\nworld"""\nprint(msg)',
    packages: 'transformers peft>=0.10',
    autoDisconnect: true,
    mountDrive: false,
    downloadOutput: true,
    runId: 'run-99',
    runName: 'Custom Train',
  })
  assert.match(wrapped, /"-m", "pip", "install", "-q", \*\["transformers","peft>=0\.10"\]/)
  assert.match(wrapped, /DOWNLOAD_OUTPUT = True/)
  assert.match(wrapped, /files\.download\(archive\)/)
  assert.match(wrapped, /exec\(compile\(_ALPS_USER_CODE/)
  assert.match(wrapped, /hello\\nworld/)
})

test('browser/colab extracts compute units, telemetry and traceback and disconnects runtime', async () => {
  let confirmed = false
  let dialogOpen = false
  const body = {
    innerText: 'Google AI Ultra · 1,842.5 compute units · 7.5 units/h · A100 GPU',
  }
  const outputs = [
    { innerText: 'step 10\nALPS_COLAB_TELEMETRY:{"id":"nb-1","gpu":"A100","gpuUtil":91,"loss":0.21}' },
    { innerText: 'Traceback (most recent call last):\n  File "train.py", line 1\nValueError: bad batch' },
  ]
  const manageBtn = {
    getAttribute: name => name === 'aria-label' ? 'Manage sessions' : null,
    innerText: 'Manage sessions',
    click() { dialogOpen = true },
  }
  const termBtn = {
    getAttribute: name => name === 'aria-label' ? 'Terminate session' : null,
    innerText: 'Terminate',
    click() { dialogOpen = 'confirm' },
  }
  const yesBtn = {
    getAttribute: () => null,
    innerText: 'Yes',
    click() { confirmed = true },
  }
  const sessionRow = {
    getAttribute: name => name === 'data-session-id' ? 'sess-1' : null,
    innerText: 'MyNotebook.ipynb\nA100 GPU\n12.5 / 83.5 GB\nBusy',
    querySelectorAll: () => [termBtn],
  }
  const sandbox = createContext({
    location: { hostname: 'colab.research.google.com', pathname: '/drive/nb1' },
    document: {
      readyState: 'complete',
      title: 'MyNotebook.ipynb - Colab',
      body,
      querySelector(sel) {
        if (sel === 'colab-resource-monitor') return { textContent: '12.5 / 83.5 GB' }
        if (sel === '#doc-name') return { value: 'MyNotebook.ipynb' }
        return null
      },
      querySelectorAll(sel) {
        if (sel.includes('output_text')) return outputs
        if (sel.includes('colab-sessions-dialog tr')) return dialogOpen === true ? [sessionRow] : []
        if (sel.includes('md-dialog button')) return dialogOpen === 'confirm' ? [yesBtn] : []
        if (sel.includes('button')) return [manageBtn]
        return []
      },
    },
  })
  const page = {
    async goto() {},
    async evaluate(fn, ...args) {
      const js = `(${fn.toString()})(...${JSON.stringify(args)})`
      return runInContext(js, sandbox)
    },
  }

  const snap = await inspectColab(page, new AbortController().signal)
  assert.equal(snap.computeUnits, 1842.5)
  assert.equal(snap.burnRatePerHour, 7.5)
  assert.equal(snap.tier, 'Ultra')
  assert.equal(snap.runtimes.length, 1)
  assert.equal(snap.runtimes[0].id, 'drive-nb1')
  assert.equal(snap.runtimes[0].gpu, 'A100')
  dialogOpen = true
  const snap2 = await inspectColab(page, new AbortController().signal)
  assert.equal(snap2.runtimes.length, 1)
  assert.equal(snap2.runtimes[0].id, 'sess-1')
  assert.equal(snap2.runtimes[0].gpu, 'A100')
  assert.equal(snap2.runtimes[0].telemetry.loss, 0.21)
  assert.match(snap2.runtimes[0].traceback, /ValueError: bad batch/)

  dialogOpen = false
  const ok = await disconnectColab(page, new AbortController().signal, 'sess-1')
  assert.equal(ok, true)
  assert.equal(confirmed, true)
})

test('open Colab terms block launch and inspection, including a zero-width Material dialog', async () => {
  for (const textContent of ['Review Terms of Service', '请查看 Colab 服务条款', 'Authorize Drive']) {
    const dialog = { tagName: 'MD-DIALOG', open: true, textContent, offsetWidth: 0, getAttribute: () => null, hasAttribute: () => false,
      closest: () => null, querySelector: () => null }
    const sandbox = createContext({
      location: { hostname: 'colab.research.google.com', pathname: '/drive/abc', href: 'https://colab.research.google.com/drive/abc' },
      document: { readyState: 'complete', querySelector: () => null, querySelectorAll: sel => sel.startsWith('md-dialog,') ? [dialog] : [] },
    })
    const page = { async goto() {}, async evaluate(fn, ...args) {
      assert.ok(['readColabDOM', 'inspectGateDOM', ''].includes(fn.name))
      return runInContext(`(${fn})(...${JSON.stringify(args)})`, sandbox)
    } }
    const signal = new AbortController().signal
    const result = await launchColab(page, signal, { runId: 'r-2', gpu: 'T4', name: 'Blocked', code: 'never sent' })
    assert.equal(result.status, 'blocked')
    assert.equal(result.blocker, textContent === 'Authorize Drive' ? 'confirmation' : 'terms')
    assert.equal((await inspectColab(page, signal)).blocker, result.blocker)
    dialog.open = false
    assert.equal((await inspectColab(page, signal)).blocker, undefined)
  }
})

test('browser/colab launchColab configures GPU, injects code and runs cell', async () => {
  let injectedCode = ''
  let clickedRun = false
  let selectedGpu = false
  let toggledRam = false
  let savedDialog = false
  let runtimeDialog = false
  const titleEl = { value: '', dispatchEvent() {} }
  const makeEl = (label, onClick) => ({
    getAttribute: k => k === 'aria-label' ? label : null,
    innerText: label,
    click: onClick,
  })
  const sandbox = createContext({
    Event: class { constructor(type) { this.type = type } },
    location: { hostname: 'colab.research.google.com', pathname: '/drive/new', href: 'https://colab.research.google.com/drive/new' },
    window: {
      monaco: { editor: { getModels: () => [
        { getLanguageId: () => 'notebook-python-lsp', setValue() { assert.fail('synthetic model') } },
        { getLanguageId: () => 'notebook-python', setValue(v) { injectedCode = v }, getValue: () => injectedCode },
      ] } },
    },
    document: {
      readyState: 'complete',
      title: 'Untitled - Colab',
      body: { innerText: 'Colab' },
      querySelector(sel) {
        if (sel === '#doc-name') return titleEl
        if (sel.includes('colab-run-button')) return { matches: () => false, click() { clickedRun = true } }
        if (sel.includes('md-dialog') && runtimeDialog) {
          return {
            querySelectorAll(inner) {
              if (inner.includes('radio')) return [makeEl('A100', () => { selectedGpu = true })]
              if (inner.includes('checkbox')) return [makeEl('High-RAM', () => { toggledRam = true })]
              if (inner.includes('button')) return [makeEl('Save', () => { savedDialog = true; runtimeDialog = false })]
              return []
            },
          }
        }
        return null
      },
      querySelectorAll(sel) {
        if (sel.includes('change-runtime-type')) return [makeEl('Change runtime type', () => { runtimeDialog = true })]
        if (sel.includes('colab-run-button')) return [makeEl('Run cell', () => { clickedRun = true })]
        return []
      },
    },
  })
  sandbox.window.top = sandbox.window
  const page = {
    async goto() {},
    async evaluate(fn, ...args) {
      const js = `(${fn.toString()})(...${JSON.stringify(args)})`
      return runInContext(js, sandbox)
    },
  }
  const launched = await launchColab(page, new AbortController().signal, {
    runId: 'r-1', name: 'My Train', gpu: 'A100', highRam: true, code: 'print(123)',
  })
  assert.equal(selectedGpu, true)
  assert.equal(toggledRam, true)
  assert.equal(savedDialog, true)
  assert.equal(titleEl.value, 'My Train')
  assert.equal(injectedCode, 'print(123)')
  assert.equal(clickedRun, true)
  assert.equal(launched.gpu, 'A100')
  assert.equal(launched.status, 'pending')
})

test('a consent prompt after the Run click leaves the submission unconfirmed and is never accepted or retried', async () => {
  let clicks = 0
  const page = { async goto() {}, async evaluate(fn) {
    switch (fn.name) {
      case 'readColabDOM': return { runtimes: [] }
      case 'inspectGateDOM': return clicks ? { blocker: 'terms' } : {}
      case 'configureColabRuntimeDOM': return { ok: true }
      case 'injectAndRunColabDOM': clicks++; return { ok: true }
      case '': return 'https://colab.research.google.com/drive/test'
      default: assert.fail(fn.name)
    }
  } }
  const result = await launchColab(page, new AbortController().signal, { runId: 'r-3', name: 'Late dialog', gpu: 'T4', code: 'pass' })
  assert.equal(result.status, 'pending')
  assert.equal(result.blocker, 'terms')
  assert.equal(clicks, 1)
})

test('launch blockers, overdue first signal, fresh and stale telemetry stay distinct across rechecks', async t => {
  const signal = new AbortController().signal
  const url = 'https://colab.research.google.com/drive/abc'
  const now = Date.now()
  let inspect, launches = 0, disconnects = 0
  const svc = createColab({
    binding: () => 'a'.repeat(32), ready: () => true,
    async launch(_profile, input) {
      launches++
      return { ...input, notebookUrl: url + '?authuser=0#create=true', status: launches === 1 ? 'blocked' : 'pending',
        blocker: launches === 1 ? 'terms' : undefined, startedAt: now - 240000 }
    },
    async inspect(_profile, _signal, target) { assert.equal(target, url); return inspect },
    async disconnect() { disconnects++; return true },
  }, { store: { read: () => ({ enabled: true, profile: 'a', binding: 'a'.repeat(32), staleMinutes: 3, autoDisconnect: true }) },
    key: async () => validKey, listen: async () => ({ close: async () => {} }) })
  t.after(() => svc.dispose())
  await svc.start
  const first = await svc.launch({ name: 'First' }, signal)
  assert.equal(first.launched.notebookUrl, url)
  assert.equal(first.launched.blocker, 'terms')
  assert.equal(first.totalBurnRate, 0)
  assert.deepEqual(first.alerts, [])
  assert.match(formatDiagnosticReport(first.launched, []), /Blocked by\*\*: terms/)
  const other = { id: 'unrelated', name: 'other', status: 'completed', gpu: 'T4', telemetry: { id: 'other' } }
  inspect = { notebookReady: true, runtimes: [other], syncedAt: now }
  const checked = await svc.handle({ action: 'colab-sync', runId: first.launched.id }, signal)
  assert.equal(checked.runs.length, 1)
  assert.equal(checked.runs[0].blocker, undefined)
  assert.equal(checked.runs[0].status, 'blocked')
  assert.equal(launches, 1)
  await svc.handle({ action: 'colab-clear' }, signal)
  const second = await svc.launch({ name: 'Second' }, signal)
  assert.equal(second.launched.status, 'pending')
  assert.equal(second.launched.checkpoint, undefined)
  assert.equal(second.totalBurnRate, 0)
  assert.deepEqual(second.alerts.map(a => a.code), ['FIRST_HEARTBEAT_TIMEOUT'])
  const id = second.launched.id
  inspect.runtimes = [{ ...other, status: 'running', telemetry: { id, reportedAt: now, step: 4 } }]
  await svc.sync(signal, id)
  assert.equal(svc.snapshot().runs[0].status, 'running')
  assert.equal(svc.snapshot().runs[0].training.step, 4)
  assert.equal(svc.snapshot().totalBurnRate, 1.35)
  inspect.syncedAt = now + 300000
  await svc.sync(signal, id)
  assert.equal(svc.snapshot().runs[0].updatedAt, now)
  assert.equal(svc.snapshot(now + 300000).alerts[0].code, 'HEARTBEAT_LOST')
  assert.equal(launches, 2)
  assert.equal(disconnects, 0)
})

test('createRuntime integrates Colab service, credentials isolation, browser sync, auto-disconnect and tools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alps-colab-rt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Reserve a free port >= 1024 and release it before createRuntime binds it.
  const { createServer } = await import('node:http')
  const probeSrv = createServer()
  await new Promise(resolve => probeSrv.listen(0, '127.0.0.1', resolve))
  const port = Math.max(1024, probeSrv.address().port)
  await new Promise(resolve => probeSrv.close(resolve))

  let record = { kind: 'grant', payload: { seed: '11'.repeat(32) } }
  const credentials = {
    async modifyRecord(_scope, mutate) {
      const next = await mutate(record)
      if (next) record = next
      return record
    },
  }
  const disconnectedCalls = []
  const remoteSnap = {
    computeUnits: 1450,
    burnRatePerHour: 7.5,
    runtimes: [{
      id: 'rt-1',
      name: 'Unsloth Qwen',
      status: 'running',
      gpu: 'A100',
      telemetry: { id: 'rt-1', step: 42, loss: 0.31, gpuUtil: 88, driveMounted: true, checkpointPath: '/content/drive/MyDrive/ckpt-42' },
    }],
    syncedAt: Date.now(),
  }
  const launchedCalls = []
  const bridge = {
    profiles: async () => ['chrome1'],
    inspect: async () => ({ identity, hint: 'Google', models: [{ id: 'm1', name: '4 Neon', num: 1, capacity: 4 }] }),
    async *generate() { yield { delta: 'ok' } },
    image: async () => new Uint8Array([1]),
    colabInspect: async () => remoteSnap,
    colabDisconnect: async (_profile, _id, runtimeId) => {
      disconnectedCalls.push(runtimeId)
      return true
    },
    colabLaunch: async (_profile, _id, input) => {
      launchedCalls.push(input)
      return {
        runId: input.runId,
        name: input.name,
        notebookUrl: input.notebookUrl || 'https://colab.research.google.com/drive/mock',
        gpu: input.gpu,
        status: 'pending',
        startedAt: Date.now(),
      }
    },
    close: async () => {},
  }

  const runtime = createRuntime({
    bridge,
    store: accountStore(dir),
    colab: { store: colabStore(dir), key: colabKeys(() => credentials) },
    headers: () => headers,
    changed: () => {},
  })
  t.after(() => runtime.dispose())
  const signal = new AbortController().signal

  await runtime.handle({ action: 'bind', profile: 'chrome1', alias: 'Ultra' }, signal)
  const saved = await runtime.handle({
    action: 'colab-settings',
    enabled: true,
    profile: 'chrome1',
    port,
    budgetUnits: 1000,
    staleMinutes: 3,
    idleMinutes: 10,
    autoDisconnect: true,
    trackerUrl: 'https://wandb.ai/demo/run',
  }, signal)
  assert.equal(saved.colab.enabled, true)
  assert.equal(saved.colab.running, true)
  assert.equal(saved.colab.port, port)
  assert.equal(Object.hasOwn(saved.colab, 'key'), false)

  const keyRes = await runtime.handle({ action: 'colab-key' }, signal)
  const firstKey = keyRes.colab.key
  assert.ok(firstKey && firstKey.length >= 32)
  const storedJson = readFileSync(join(dir, 'alps-dsh', 'gemini-web-colab.json'), 'utf8')
  assert.equal(storedJson.includes(firstKey), false)
  assert.equal(storedJson.includes('11'.repeat(32)), false)

  // Verify webhook endpoint accepts authenticated heartbeat with firstKey.
  const hb = await fetch(`http://127.0.0.1:${port}/v1/colab/heartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${firstKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'rt-1', name: 'Unsloth Qwen', status: 'running', gpu: 'A100', step: 10, loss: 0.55 }),
  })
  assert.equal(hb.status, 200)

  // Rotate key and confirm old key fails while new key works.
  await runtime.handle({ action: 'colab-rotate' }, signal)
  const secondKey = (await runtime.handle({ action: 'colab-key' }, signal)).colab.key
  assert.notEqual(secondKey, firstKey)
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/colab/health`, { headers: { authorization: `Bearer ${firstKey}` } })).status, 401)
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/colab/health`, { headers: { authorization: `Bearer ${secondKey}` } })).status, 200)

  // Browser sync merges compute units and telemetry.
  const synced = await runtime.handle({ action: 'colab-sync' }, signal)
  assert.equal(synced.colab.computeUnits, 1450)
  assert.equal(synced.colab.unitsSource, 'browser')
  assert.equal(synced.colab.runs[0].training.step, 42)

  // Completion heartbeat triggers auto-disconnect.
  const doneSnap = await runtime.handle({ action: 'colab-heartbeat', id: 'rt-1', status: 'completed' }, signal)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(disconnectedCalls, ['rt-1'])
  assert.equal(doneSnap.colab.runs.length, 1)

  const afterClear = await runtime.handle({ action: 'colab-clear' }, signal)
  assert.equal(afterClear.colab.runs.length, 0)

  const tmpl = await runtime.handle({ action: 'colab-template', kind: 'lora', autoDisconnect: true, mountDrive: true }, signal)
  assert.match(tmpl.colab.template.code, /AlpsTrainerCallback/)

  // Verify registerColabTools registers, runs, and disposes tools cleanly.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-tools') {
        return { url: 'data:text/javascript,export function defineTool(d){return d}', shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const { registerColabTools } = await import('./tools.ts')
  const registered = new Map()
  const disposeTools = registerColabTools({
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
  }, runtime)
  assert.deepEqual([...registered.keys()].sort(), [
    'colab_launch', 'colab_logs', 'colab_status', 'colab_template', 'gemini_image_generate', 'gemini_music_generate', 'gemini_video_generate',
  ])
  const toolStatus = await registered.get('colab_status').execute({ refresh_browser: true }, { signal })
  assert.equal(toolStatus.computeUnits, 1450)
  const toolLogs = registered.get('colab_logs').execute({ run_id: 'rt-1' })
  assert.equal(toolLogs.found, true)
  assert.match(toolLogs.report, /Unsloth Qwen/)
  const toolTmpl = registered.get('colab_template').execute({ kind: 'pytorch', auto_disconnect: true, mount_drive: false })
  assert.match(toolTmpl.code, /GradScaler/)
  const toolLaunch = await registered.get('colab_launch').execute({
    name: 'Agent Run', gpu: 'H100', high_ram: true, packages: 'trl peft', code: 'print("train")', download_output: true,
  }, { signal })
  assert.equal(toolLaunch.launched.name, 'Agent Run')
  assert.equal(launchedCalls.length, 1)
  assert.equal(launchedCalls[0].gpu, 'H100')
  assert.match(launchedCalls[0].code, /files\.download/)
  await assert.rejects(runtime.handle({ action: 'colab-launch', packages: 'bad;rm -rf /' }, signal), { code: 'INVALID' })
  disposeTools()
  assert.equal(registered.size, 0)
})
