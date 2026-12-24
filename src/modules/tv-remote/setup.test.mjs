import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createTvRemoteRuntime } from './host.js'
import { canEnableInput, pairedInventory } from './paired.js'
import { createWin32Helper, DAEMON_PS1 } from './win32-helper.js'
import { zh, en } from './client/locales.js'

function target(state = 'enabled', address = '001122334455') {
  const prefix = 'HID\\{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&0218D1_PID&9450_REV&011B_'
  return pairedInventory(['00001812','ab5e0001'].map(service => ({
    address, name: 'Chromecast Remote', service, revision: '011B', connected: true,
    container: '22b7cf03-062b-11f1-8da5-00a0c91e6bf6', parent: `BTHLE\\DEV_${address}\\instance`,
    inputState: state, inputInstance: `${prefix}${address}&Col02\\8&580B&0&0001`,
  })))[0]
}

test('only a disabled matching individual Consumer instance can offer the user an enable action', () => {
  const t = target('disabled')
  assert.equal(canEnableInput(t), true)
  for (const inputState of ['enabled','unknown','absent','problem']) assert.equal(canEnableInput(target(inputState)), false)
  for (const patch of [{ id: '0'.repeat(64) }, { connected: false }, { revision: '0110' }, { inputInstance: '' },
    { inputInstance: t.inputInstance.replace('Col02','Col01') }, { inputInstance: t.inputInstance.replace('Col02','Col03') },
    { inputInstance: t.inputInstance.replace(t.address,'000000000000') }, { inputInstance: t.inputInstance+'" /reboot' },
    { inputInstance: t.inputInstance+'*' }, { inputInstance: 'USB\\VID_1234&PID_1234\\dummy' }]) {
    assert.equal(canEnableInput({ ...t, ...patch }), false)
  }
})

async function fixture(t, inputState) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'tvr-setup-'))
  const state = { current: target(inputState), calls: [], starts: 0, outcome: 'cancelled' }
  const runtime = createTvRemoteRuntime({ profileContext: { dir } }, {
    startHardware: true,
    discoverRemotes: async () => state.current ? [{ ...state.current }] : [],
    helperFactory: ({ onEvent, onExit }) => {
      state.emit = onEvent; state.exit = onExit
      return { start() { state.starts++; return true }, restart() { state.starts++; return true },
        send(cmd) { (state.commands ??= []).push(cmd); return true }, dispose() {} }
    },
    askToEnable: async realTarget => {
      state.calls.push(realTarget.inputInstance)
      if (state.after) state.current = state.after
      return state.outcome
    },
    senseVoiceFactory: () => ({ inspect: async () => false, getState: () => ({}), dispose() {} }),
  })
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const id = state.current.id
  await runtime.start()
  assert.equal(state.starts, 0)
  await runtime.handleAction({ action: 'selectRemote', id })
  assert.equal(state.calls.length, 0)
  return { state, runtime, request: (extra = {}) => runtime.handleAction({ action: 'enableSelectedInput', id, ...extra }) }
}

test('normal device starts without dialogs, exposes no hardware paths and never counts readiness as a press', async t => {
  const { state, runtime, request } = await fixture(t, 'enabled')
  assert.equal(runtime.buildStatus().device.initializing, true)
  state.emit({ type: 'ready' })
  const view = runtime.buildStatus()
  assert.equal(view.device.initializing, false)
  assert.equal(view.pairedRemotes[0].canEnable, false)
  assert.equal(view.pairedRemotes[0].inputState, 'enabled')
  assert.ok(!JSON.stringify(view).includes(state.current.address))
  assert.deepEqual(view.pairStatus.completed, [])
  await assert.rejects(request(), /unavailable/)
  assert.equal(state.calls.length, 0)
})

test('user-only action rechecks the selection, serializes prompts, ignores supplied commands and verifies code 22 actually cleared', async t => {
  const { state, runtime, request } = await fixture(t, 'disabled')
  const expected = state.current.inputInstance
  state.emit({ type: 'ready' })
  await assert.rejects(request({ id: 'f'.repeat(64) }), /unavailable/)
  assert.equal(state.calls.length, 0)
  const pending = request({ instance: 'USB\\foreign', flags: '/reboot', confirmed: true })
  await assert.rejects(request(), /busy/)
  assert.equal((await pending).repair, 'cancelled')
  assert.deepEqual(state.calls, [expected])
  assert.equal(state.starts, 1)
  state.outcome = 'requested'
  assert.equal((await request()).repair, 'unknown')
  state.after = target('enabled')
  const enabled = await request()
  assert.equal(enabled.repair, 'enabled')
  assert.equal(enabled.pairedRemotes[0].canEnable, false)
  assert.deepEqual(enabled.pairStatus.completed, [])
  assert.equal(state.starts, 1)
  await assert.rejects(request(), /unavailable/)
})

test('stale choice never prompts, including another paired remote of the same model', async t => {
  const { state, request } = await fixture(t, 'disabled')
  state.current = target('disabled','001122330000')
  assert.equal((await request()).repair, 'stale')
  assert.equal(state.calls.length, 0)
})

test('reconnect rechecks an interface transition and does not start an authorization itself', async t => {
  const { state, runtime } = await fixture(t, 'problem')
  state.emit({ type: 'ready' })
  state.current = target('disabled')
  const after = await runtime.handleAction({ action: 'reconnect' })
  assert.equal(after.pairedRemotes[0].canEnable, true)
  assert.equal(state.calls.length, 0)
  assert.equal(state.starts, 1)
})

test('bounded initialization retries stop after three early exits, explicit reconnect recovers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { state, runtime } = await fixture(t, 'enabled')
  for (let i = 0; i < 3; i++) { state.exit(1); t.mock.timers.tick(3001) }
  assert.equal(state.starts, 3)
  assert.equal(runtime.buildStatus().device.lastError, 'Receiver unavailable')
  t.mock.timers.tick(60000)
  assert.equal(state.starts, 3)
  await runtime.handleAction({ action: 'reconnect' })
  assert.equal(state.starts, 4)
  state.emit({ type: 'ready' })
  assert.equal(runtime.buildStatus().device.lastError, '')
  assert.equal(state.calls.length, 0)
})

test('authorization code is restricted to Windows PnPUtil, parses without showing a dialog or invoking a tool', { skip: process.platform !== 'win32' }, async () => {
  const source = await readFile(new URL('./paired.js', import.meta.url), 'utf8')
  const parts = source.split('const askAndEnable = String.raw`')[1].split('` + inventory + String.raw`')
  const code = parts[0] + source.split('const inventory = String.raw`')[1].split('`')[0] + parts[1].split('`')[0]
  assert.ok(Buffer.byteLength(code,'utf16le') * 4/3 < 31500)
  assert.doesNotMatch(code, /\/restart-device|\/disable-device|\/reboot|Set-ItemProperty|BthPort|ExecutionPolicy/i)
  assert.match(code, /MessageBox\]::Show[\s\S]+Button2[\s\S]+Get-AuthenticodeSignature[\s\S]+\/enable-device[\s\S]+-Verb RunAs/)
  const syntax = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '[Console]::InputEncoding=[Text.Encoding]::UTF8;$t=$null;$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$t,[ref]$e);if($e.Count){throw $e[0]}'],
  { input: code, timeout: 8000, windowsHide: true, encoding: 'utf8' })
  assert.equal(syntax.status, 0, syntax.stderr)
})

test('actual Windows bootstrap consumes the shipped frame, preserves the command stream and creates no script file', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  let resolve, reject
  const done = new Promise((ok, err) => { resolve = ok; reject = err })
  const helper = createWin32Helper({ target: target(), onExit: () => reject(new Error('unexpected exit')),
    onEvent: msg => { if (msg.type === 'ready') helper.send({ cmd: 'echo' }); if (msg.cmd === 'echo') resolve() },
    launch: (exe,args,opts) => {
      assert.doesNotMatch(args.join(' '), /Bypass|\.ps1|RunAs|ExecutionPolicy/i)
      const proc = spawn(exe,args,opts)
      const write = proc.stdin.write.bind(proc.stdin)
      let first = true
      proc.stdin.write = (data, ...rest) => {
        if (first) {
          first = false
          const body = Buffer.from(data.trim(),'base64').toString('utf8')
          assert.equal(body, DAEMON_PS1)
          // Use the actual command reader, ready/quit and teardown. Exclude
          // device initialization and make hardware rescan a hard failure.
          const main = body.indexOf('$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()')
          const start = body.indexOf('[TvRemoteNative]::TargetVid = $Vid')
          assert.ok(main > start && start > 0)
          const safe = body.slice(0, start) + 'if ($ParentPid -lt 1) {exit 2}\n' + body.slice(main)
            .replace('switch ($cmd.cmd) {', `switch ($cmd.cmd) {\n        'echo' { Emit-Json $cmdLine }`)
            .replace('if (($now - $lastRescanAt).TotalSeconds -ge 4', 'if ($false')
          assert.ok(!safe.includes('[TvRemoteNative]::Start($ParentPid'))
          return write(Buffer.from(safe).toString('base64')+'\n')
        }
        return write(data,...rest)
      }
      return proc
    },
  })
  const timer = setTimeout(() => reject(new Error('receiver did not acknowledge commands')), 8000)
  t.after(async () => { clearTimeout(timer); await helper.dispose() })
  assert.equal(await helper.start(), true)
  await done
})

test('Mode C is device-scoped, opt-in, survives a helper restart and immediately stops routing when disabled', async t => {
  const { state, runtime } = await fixture(t, 'enabled')
  const id = state.current.id
  const toggle = enabled => runtime.handleAction({ action: 'setReceiverC', id, enabled })
  const send = state.emit
  const edge = (action, usage=66) => send({ type: 'key', receiver: 'selected-c', source: 'bth-402', stream: 402,
    page: 12, usage, edge: action, dshForeground: true })
  send({ type: 'ready' });send({ type: 'device', connected: true })
  await runtime.handleAction({ action: 'saveSettings', settings: { receiverCId: id } })
  assert.equal(runtime.buildStatus().settings.receiverCId, '')
  assert.equal(state.commands, undefined)
  await assert.rejects(runtime.handleAction({action: 'setReceiverC',id:'a'.repeat(64),enabled:true}),/unavailable/)
  await toggle(true)
  assert.equal(runtime.buildStatus().settings.receiverCId, id)
  assert.deepEqual(state.commands, [{cmd:'receiver_c',enabled:true}])
  edge('down');assert.equal(runtime.buildStatus().pairStatus.held,null)
  send({ type:'receiver-c',state:'bound' })
  edge('down',137);edge('up',137);assert.equal(runtime.buildStatus().pairStatus.last,null)
  edge('down');edge('up');assert.equal(runtime.buildStatus().pairStatus.last,'dpad_up')
  send({type:'device',connected:false});send({type:'device',connected:true})
  edge('down');assert.equal(runtime.buildStatus().pairStatus.held,null)
  send({type:'ready'});assert.equal(state.commands.length,2)
  send({type:'receiver-c',state:'headers'});assert.equal(runtime.buildStatus().pairStatus.headersOnly,true)
  await toggle(false)
  assert.deepEqual(state.commands.at(-1),{cmd:'receiver_c',enabled:false})
  send({type:'receiver-c',state:'bound'});edge('down');edge('up')
  assert.equal(runtime.buildStatus().device.receiverC,'off')
  assert.deepEqual(runtime.buildStatus().pairStatus.completed,[])
  await toggle(true); await runtime.handleAction({action:'selectRemote',id:''})
  assert.equal(runtime.buildStatus().settings.receiverCId,'')
})

test('setup translations match in both languages', () => {
  for (const key of Object.keys(zh).filter(k => /^tvRemote\.(setup|physical|interface|c)\./.test(k))) {
    assert.ok(en[key],key)
    assert.deepEqual(en[key].match(/\{\w+\}/g),zh[key].match(/\{\w+\}/g))
  }
})
