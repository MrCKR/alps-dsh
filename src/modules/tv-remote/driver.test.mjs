import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { auditReferences, measuredReportMap, report2Layout } from './driver/report-map.mjs'
import { createGestureTracker, resolveButtonId } from './hid-map.js'
import { normalizeSettings } from './contract.js'

const havePwsh = process.platform === 'win32' &&
  spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Version'], { windowsHide: true }).status === 0
const cwd = fileURLToPath(new URL('./driver/', import.meta.url))
const vswhere = join(process.env['ProgramFiles(x86)'] || '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')

test('measured 011B 2A4B declares 16-bit Consumer + 8-bit nullable Button for the unique 02 01 reference', () => {
  const { fixture, hex } = measuredReportMap()
  assert.equal(fixture.bytes, 214)
  assert.equal(fixture.pnpId2A50, '02 D1 18 50 94 1B 01')
  assert.equal(fixture.sha256, 'bcd931afca390476e92dc2ca6cd70d9130b5ba5cca726bd52741394f16b1b93d')
  assert.equal(fixture.reportReferences.length, 7)
  const layout = report2Layout(hex)
  assert.deepEqual(layout.fields, [
    { offset: 87, bit: 0, size: 16, count: 1, page: 12, constant: false, variable: false, nullState: false },
    { offset: 107, bit: 16, size: 8, count: 1, page: 9, constant: false, variable: false, nullState: true },
  ])
  assert.deepEqual([layout.inputBits, layout.payloadBytes, layout.bytesWithId, layout.differenceFromObservedTwoBytes], [24,3,4,1])
})

test('011B full Report Map and all seven references agree on Report 2, not on 05 Output and 06 Input', () => {
  const { hex, fixture } = measuredReportMap()
  const rows = auditReferences(hex, fixture.reportReferences)
  assert.deepEqual(rows.map(r => [r.reference, r.descriptors.join(','), r.payloadBytes, r.status]), [
    ['01 01','0029',8,'matched'], ['01 02','0030',1,'matched'],
    ['02 01','002D',3,'matched'], ['03 01','0034',4,'matched'],
    ['05 01','003C',20,'matched'], ['05 02','',20,'no-reference'],
    ['06 01','0040',null,'no-map-field'], ['1E 01','0038',20,'matched'],
  ])
  // A hypothetical reference change does not change the Report 2 length.
  const alternative = fixture.reportReferences.map(r => r.descriptor === '0040' ? { ...r, value: '05 02' } : r)
  const other = auditReferences(hex, alternative)
  assert.equal(other.length, 7)
  assert.ok(other.every(r => r.status === 'matched'))
  assert.equal(other.find(r => r.reference === '02 01').payloadBytes, 3)
})

test('report audit rejects bad handles and detects ambiguity separately from field widths and types', () => {
  const { hex, fixture } = measuredReportMap()
  const refs = fixture.reportReferences
  const duplicate = { declaration: '0050', descriptor: '0052', value: '02 01' }
  const item = auditReferences(hex, [...refs, duplicate]).find(r => r.reference === '02 01')
  assert.equal(item.status, 'ambiguous')
  assert.deepEqual(item.descriptors, ['002D', '0052'])
  for (const invalid of [{ value: '02 04' }, { declaration: '0053' }, { descriptor: '00zz' },
    { descriptor: '003C', declaration: '0001' }, { declaration: '0040' }]) {
    assert.throws(() => auditReferences(hex, [...refs, { ...duplicate, ...invalid }]))
  }
  const nested = 'A1 01 85 02 75 04 95 01 81 02 A4 85 03 75 18 B1 02 B4 81 03 91 00 C0'
  assert.deepEqual(auditReferences(nested, []).map(r => [r.type, r.payloadBytes]), [['Input',1],['Output',1],['Feature',3]])
})

// An explicit opt-in avoids adding Python or any radio dependencies to DSH.
// The test uses in-memory controllers and collects actions without executing them.
test('virtual BLE → measured Report 2 → 14 real binding definitions; cancellation is not a click', t => {
  const python = process.env.TVR_BUMBLE_PYTHON
  if (!python) return t.skip('Optional Bumble LocalLink test; set TVR_BUMBLE_PYTHON to an isolated interpreter')
  const run = spawnSync(python, ['-I', '-B', 'ble-lab.py'], { cwd, encoding: 'utf8', timeout: 45000, windowsHide: true })
  assert.equal(run.status, 0, String(run.error ?? run.stderr))
  const lab = JSON.parse(run.stdout)
  assert.equal(lab.mode, 'virtual-only')
  assert.notEqual(lab.valueHandle, 0x2b)
  assert.deepEqual(Object.keys(lab.rejected), ['unencrypted','wrong address','PnP ID','report map','Report 2 Input'])
  const ids = ['dpad_up','dpad_down','dpad_left','dpad_right','select','back','home','mute',
    'vol_up','vol_down','youtube','netflix','power','input']
  const settings = normalizeSettings({})
  const actions = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tracker = createGestureTracker({ getSettings: () => settings, onAction: e => actions.push([e.buttonId, e.action, e.phase]) })
  t.after(() => tracker.dispose())
  let ts = 100
  for (const [i, [edge, usage]] of lab.events.entries()) {
    if (edge === 'cancel') {
      tracker.releaseAll()
    } else {
      const key = { source: 'local-link-test', page: 12, usage, edge, ts }
      if (i < 28) {
        assert.equal(edge, i % 2 === 0 ? 'down' : 'up')
        assert.equal(resolveButtonId(key), ids[Math.floor(i / 2)])
      }
      tracker.handleKey(key)
    }
    // Hold the simulated clock inside the double-tap window for the final
    // cancelled OK, and allow normal measured pairs to settle individually.
    const delta = i < 30 && edge === 'up' ? 400 : 80
    t.mock.timers.tick(delta)
    ts += delta
  }
  t.mock.timers.tick(1000)
  assert.deepEqual(actions, [...ids,'dpad_up'].map(id => [id,settings.bindings[id].short,'short']))
})

test('offline 2A4B audit distinguishes two-byte values from an extra Button field and padding', () => {
  // Artificial descriptors, not a claim about the actual vendor Report Map.
  const start = '05 0C 09 01 A1 01 85 02 75 10 95 01 81 00 '
  const short = report2Layout(start + 'C0')
  assert.equal(short.payloadBytes, 2)
  assert.equal(short.differenceFromObservedTwoBytes, 0)
  const full = report2Layout(start + '05 09 75 04 81 00 81 03 C0')
  assert.deepEqual([full.inputBits, full.payloadBytes, full.bytesWithId, full.differenceFromObservedTwoBytes], [24,3,4,1])
  assert.deepEqual(full.fields.map(f => [f.bit, f.page, f.constant]), [[0,12,false],[16,9,false],[20,9,true]])
  assert.equal(report2Layout(start + '05-09-75-04-81-00-C0').payloadBytes, 3)
})

test('offline 2A4B audit restores global fields and ignores other IDs, outputs and features', () => {
  const audit = report2Layout('050c0901a1018502750895018100a48503752095108102b485029100b1028100c0')
  assert.equal(audit.fields.length, 2)
  assert.equal(audit.inputBits, 16)
  assert.equal(audit.fields[1].size, 8)
  assert.equal(audit.fields[1].count, 1)
})

test('offline 2A4B audit never treats an absent, truncated or unsupported descriptor as two bytes', () => {
  for (const item of ['', '0x42 0x00', '42 00', 'A1 01 85 01 75 10 95 01 81 00 C0',
    'A1 01 85 02 75 10 95 01 81 00', 'A1 01 85 02 81 00 C0', 'B4', 'FE 01', '85 00', '75',
    'A1 01 85 02 77 FF FF FF FF 97 FF FF FF FF 81 00 C0', '00'.repeat(513)]) {
    assert.throws(() => report2Layout(item), item)
  }
})

function run(command) {
  const r = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'\n" + command], { cwd, encoding: 'utf8', timeout: 45000, windowsHide: true })
  assert.equal(r.status, 0, [r.error, r.stdout, r.stderr].filter(Boolean).join('\n'))
  return r.stdout
}

test('driver preflight selects only the verified 011B Consumer child; no generic or sibling match', { skip: !havePwsh }, () => {
  const result = run(String.raw`
function Get-PnpDevice { throw 'No physical devices in fixture tests' }
. .\check.ps1
$mac='001122334455'
$base='BTHLE\Dev_'+$mac+'\fixture'
$group=[guid]::NewGuid()
function Fixture {
    $p=[pscustomobject]@{Instance=$hidId+'_'+$mac+'\parent'; Parent=$base; Container=$group; Status='OK'; Problem=0; HardwareIds=@($hidId)}
    $v=[pscustomobject]@{Instance=$micId+'_'+$mac+'\voice'; Parent=$base; Container=$group; Status='OK'; Problem=0; HardwareIds=@($micId)}
    $c=[pscustomobject]@{Instance='HID\'+$hid+$model+'_'+$mac+'&COL02\child'; Parent=$p.Instance; Container=$group; Status='OK'; Problem=0; HardwareIds=@($consumerId,'HID_DEVICE_UP:000C_U:0001')}
    return @($p,$v,$c)
}
$good=Fixture
$other=Fixture
$other[2].Instance=$other[2].Instance.Replace('COL02','COL01')
$target=Resolve-Consumer ($good+@($other[2])) $mac
if ($target.Consumer.Instance -ne $good[2].Instance -or $target.Collections -ne 2) {throw 'Wrong selection'}
function Reject($rows,$id) {
    try { $null=Resolve-Consumer $rows $id } catch { return }
    throw 'Unexpected success'
}
Reject $good '000000000000'
Reject $good '*'
Reject ($good+$good) $mac
Reject @($good[0],$good[1],$other[2]) $mac
Reject @($good[0],$good[2]) $mac
$bad=Fixture; $bad[2].Container=[guid]::NewGuid(); Reject $bad $mac
$bad=Fixture; $bad[2].Parent=$bad[1].Instance; Reject $bad $mac
$bad=Fixture; $bad[1].Parent='unrelated'; Reject $bad $mac
$bad=Fixture; $bad[0].HardwareIds=@('BTHLEDevice\'+$hid); Reject $bad $mac
$bad=Fixture; $bad[2].HardwareIds=@($consumerId,'HID_DEVICE_UP:0001_U:0006'); Reject $bad $mac
$bad=Fixture; $bad[0].Instance=$bad[0].Instance.Replace('011b','0110'); Reject $bad $mac
$bad=Fixture; $bad[2].Problem=24; Reject $bad $mac
$bad=Fixture; $bad[2].Status='Unknown'; Reject $bad $mac
$bad=Fixture; $bad[1].Problem=$null; Reject $bad $mac
Write-Output 'identity checks passed'
`)
  assert.match(result, /identity checks passed/)
  assert.doesNotMatch(result, /001122334455|offline:/)
})

test('C scope inspection is manifest-only, never enables or attaches a trace session', () => {
  const script = readFileSync(join(cwd, 'c-scope.ps1'), 'utf8')
  const imports = [...script.matchAll(/extern uint (\w+)\(/g)].map(m => m[1]).sort()
  assert.deepEqual(imports, ['TdhCreatePayloadFilter','TdhDeletePayloadFilter','TdhEnumerateManifestProviderEvents','TdhEnumerateProviderFilters'])
  assert.doesNotMatch(script, /StartTrace|OpenTrace|EnableTrace|ControlTrace|ProcessTrace|logman|Set-Item|New-Item|Remove-Item|HKLM:|Start-Process|Get-PnpDevice/i)
  assert.deepEqual(script.match(/Get-WinEvent[^\r\n]+/g), ["Get-WinEvent -ListProvider 'Microsoft-Windows-BTH-BTHPORT'"])
})

test('C scope matrix checks TDH positive and negative controls without reading events', { skip: !havePwsh || process.env.TVR_CHECK_MANIFEST !== '1' }, () => {
  const meta = JSON.parse(run('. .\\c-scope.ps1; Get-ScopeMetadata | ConvertTo-Json -Depth 6 -Compress'))
  assert.equal(meta.provider, 'Microsoft-Windows-BTH-BTHPORT')
  assert.equal(meta.filters.status, 0)
  assert.equal(meta.filters.count, 0, 'new BthPort provider filters deserve a new scope audit')
  assert.deepEqual(meta.events.map(r => r.id), [247, 263, 264, 267, 302, 402])
  for (const r of meta.events) {
    assert.deepEqual([r.version, r.positive, r.missing], [0, 0, 87], `unexpected manifest controls for ${r.id}`)
    assert.equal(r.address, r.id === 247 ? 0 : 87)
    assert.equal(r.altAddress, [267, 302].includes(r.id) ? 0 : 87)
    assert.equal(r.connection, [263, 264].includes(r.id) ? 0 : 87)
    assert.equal(r.binaryEq, r.id === 302 ? null : 87)
  }
  const inbound = meta.events.find(r => r.id === 402)
  assert.deepEqual(inbound.fields, ['CommandPacketsAllowed:win:UInt8','AclWriteCredits:win:UInt16','BIP_Type:win:UInt8','BIP_DataLen:win:UInt32','BIP_Data:win:Binary'])
})

test('C verdict requires all eight ordered edges on a single verified stream without cancellation', { skip: !havePwsh }, () => {
  const result = spawnSync(process.execPath, ['../probe-402.mjs', '000000000001', '2', 'selftest'],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000 })
  assert.equal(result.status, 0, String(result.error ?? result.stderr))
  assert.match(result.stdout, /Ordered directions and cancellation passed/)
  assert.match(result.stdout, /Channel isolation passed/)
  assert.doesNotMatch(result.stdout, /Remote verified:|result=four-directions|Consumer 0x/)
})

test('C provider inventory separates absent, duplicate, disabled and malformed ETW records without opening a session', { skip: !havePwsh }, () => {
  const result = run(String.raw`
. .\check-c.ps1
Initialize-TraceInventory
function U32([byte[]]$b,[int]$at,[int]$v){[BitConverter]::GetBytes($v).CopyTo($b,$at)}
function Enable([byte[]]$b,[int]$at,[int]$id){U32 $b $at 1;[BitConverter]::GetBytes([uint16]$id).CopyTo($b,$at+6)}
function Reject([byte[]]$b,[int]$length) {
  try { $null=[TvrTraceInventory]::ReadIds($b,$length) } catch {
    if ($_.Exception.GetBaseException() -is [IO.InvalidDataException]) {return}
    throw
  }
  throw 'unexpected partial ETW inventory accepted'
}
$empty=[byte[]]::new(8)
if ([TvrTraceInventory]::ReadIds($empty,8).Length) { throw 'empty list has a session' }
$b=[byte[]]::new(168); U32 $b 0 2; U32 $b 8 80; U32 $b 12 2; U32 $b 92 2
Enable $b 24 27; Enable $b 56 36; Enable $b 104 27
U32 $b 142 45 # last record has a logger ID, but IsEnabled=0
$ids=[TvrTraceInventory]::ReadIds($b,$b.Length)
if (($ids | Sort-Object) -join ',' -ne '27,36') { throw 'wrong logger grouping' }
Reject $b 7; Reject $b 167; Reject $b 169; U32 $b 8 8; Reject $b 168
U32 $b 8 80; U32 $b 92 5; Reject $b 168
Write-Output 'metadata parser passed'
`)
  assert.match(result, /metadata parser passed/)
})

test('C recognizes a sleeping remote without authorizing phantom, wrong-revision or duplicate collections', { skip: !havePwsh }, () => {
  const result = run(String.raw`
. .\check-c.ps1
function Node($path,$present=$true) {
  [pscustomobject]@{InstanceId=$path; Present=$present; Status=if($present){'OK'}else{'Unknown'}}
}
$hidId='{00001812-0000-1000-8000-00805f9b34fb}_Dev_Vid&0218D1_PID&9450_REV&011B_001122334455'
$micId='{ab5e0001-5a21-4f05-bc7d-af01f617b664}_Dev_Vid&0218D1_PID&9450_REV&011B_001122334455'
$parent=Node ('BTHLEDevice\'+$hidId+'\parent')
$voice=Node ('BTHLEDevice\'+$micId+'\voice')
$child=Node ('HID\'+$hidId+'&COL02\active')
$ghost=Node ('HID\'+$hidId+'&COL02\ghost') $false
$sleeping=Resolve-RemotePresence @($parent,$voice,$ghost)
if ($sleeping.Ready -or !$sleeping.CanWait -or $sleeping.Address -ne '001122334455') {throw 'offline misclassified'}
$onlyGhost=Resolve-RemotePresence @($ghost)
if ($onlyGhost.Ready -or !$onlyGhost.CanWait) {throw 'phantom passed'}
$awake=Resolve-RemotePresence @($parent,$voice,$ghost,$child)
if (!$awake.Ready -or $awake.Address -ne $sleeping.Address) {throw 'enumeration did not recover'}
$bad=Node $child.InstanceId.Replace('011B','0110')
if ((Resolve-RemotePresence @($parent,$voice,$bad)).Ready) {throw 'wrong revision passed'}
$other=Node $child.InstanceId.Replace('001122334455','001122334456')
if ((Resolve-RemotePresence @($parent,$voice,$child,$other)).CanWait) {throw 'second address accepted'}
if ((Resolve-RemotePresence @($parent,$voice,$child,$child)).CanWait) {throw 'duplicate child accepted'}
if ((Resolve-RemotePresence @()).CanWait) {throw 'missing target accepted'}
Write-Output 'sleeping device verified'
`)
  assert.match(result, /sleeping device verified/)
})

test('C wait pins the device through DSH exit and wake, then rechecks every isolation gate', { skip: !havePwsh }, () => {
  const result = run(String.raw`
. .\check-c.ps1
function New-ItemProperty {throw 'no writes in wait'}
function Remove-ItemProperty {throw 'no removal in wait'}
function Start-Sleep {}
$base=@{Windows=$true;Admin=$true;UsbInput=$true;Adapter=$true;KnownSessions=$true;OtherSessions=0;Other=0;
    Target=$false;CanWait=$true;Connected=$false;Plugin=$true;Policy='default';RadioId='fixture';Address='001122334455'}
function Get-TargetStatus {
  $script:count++
  if($script:count -gt 3){throw 'wait never stopped'}
  $next=$base.Clone();$next.Plugin=$false;$next.Connected=$script:count -ge 2;$next.Target=$script:count -ge 3
  if ($script:fault -eq 'other') { $next.Other=1 }
  if ($script:fault -eq 'change') { $next.Address='001122334466' }
  return $next
}
$script:count=0;$script:fault='none'
$out=Wait-TargetReady $base 5
if (@(Get-Decision $out).Count -or $script:count -ne 3) {throw 'not ready'}
$script:count=0;$script:fault='other'
$out=Wait-TargetReady $base 5
if (!@(Get-Decision $out).Count -or $script:count -ne 1) {throw 'isolation failed'}
$script:count=0;$script:fault='change'
try { $out=Wait-TargetReady $base 5; throw 'accepted changed device' } catch { if($_.Exception.Message -notlike '*等待期间*'){throw} }
$script:count=0
if ((Wait-TargetReady $base 0).Target -or $script:count) {throw 'timeout failed'}
if ((Wait-TargetReady $base 5 -AfterReload).Target -or $script:count) {throw 'plugin reentry allowed'}
Write-Output 'wake and isolation checks passed'
`)
  assert.match(result, /wake and isolation checks passed/)
})

test('C preflight is read-only and rejects concurrent sessions, other devices, stale state and overrides', { skip: !havePwsh }, () => {
  const result = run(String.raw`
function Get-PnpDevice { throw 'unexpected device access' }
function New-ItemProperty { throw 'unexpected write' }
function Remove-ItemProperty { throw 'unexpected removal' }
. .\check-c.ps1
$ok=@{Windows=$true; Admin=$true; UsbInput=$true; Adapter=$true; Target=$true; Other=0; KnownSessions=$true; OtherSessions=0; Plugin=$false; Policy='default'}
if (@(Get-Decision $ok).Count) { throw 'clean fixture rejected' }
$unknown=$ok.Clone();$unknown.KnownSessions=$false;$unknown.OtherSessions=$null;$unknown.TraceError='Win32=5'
if ((Get-Decision $unknown) -notmatch 'Win32=5') { throw 'unknown incorrectly shown as zero' }
$busy=$ok.Clone();$busy.OtherSessions=2
if ((Get-Decision $busy) -notmatch '2 个其他会话') { throw 'active trace count missing' }
foreach ($field in 'Windows','Admin','UsbInput','Adapter','Target','KnownSessions','Other','OtherSessions','Plugin','Policy') {
  $test=$ok.Clone()
  $test[$field]=if ($field -in 'Other','OtherSessions'){1}elseif($field -eq 'Policy'){'custom'}else{!$test[$field]}
  if (!@(Get-Decision $test).Count) { throw ('accepted '+$field) }
}
$test=$ok.Clone();$test.Policy='configured'
try { Invoke-IsolatedTrial $test 'unused'; throw 'overwrote existing policy' } catch {
  if ($_.Exception.Message -notlike '*默认配置*') { throw }
}
Write-Output 'isolation checks passed'
`)
  assert.match(result, /isolation checks passed/)
})

test('C use window accepts only the original plugin and stops for other sessions, connections or timeout', { skip: !havePwsh }, () => {
  const result = run(String.raw`
. .\check-c.ps1
$trace=@{Known=$true;Other=0;Plugin=$true;Bound=$true;Logger=27}
$links=@{Target=$true;Other=0}
$good=Convert-ConnectionCounts '1:0'
if(!$good.Target -or $good.Other -ne 0){throw 'active target lost'}
foreach($bad in '2:0','1:0x',':','') {
  try { $null=Convert-ConnectionCounts $bad; throw 'accepted invalid monitor reply' } catch {
    if ($_.Exception.Message -notlike '*无法确认蓝牙连接数量*'){throw}
  }
}
function Expect($want,$traceState=$trace,$linksState=$links,$id=27,$elapsed=50,$offline=0,$policy='default') {
  $got=Test-UseWindow $traceState $linksState $policy $id $elapsed $offline
  if ($got -ne $want) {throw ('expected '+$want+', got '+$got)}
}
Expect 'running'
Expect 'waiting' -traceState @{Known=$true;Other=0;Bound=$false} -id -1
Expect 'startup' -traceState @{Known=$true;Other=0;Bound=$false} -id -1 -elapsed 120
Expect 'ended' -traceState @{Known=$true;Other=0;Bound=$false}
Expect 'ended' -id 31
Expect 'trace' -traceState @{Known=$false;Other=0}
Expect 'trace' -traceState @{Known=$true;Other=1;Bound=$true;Logger=27}
Expect 'other' -linksState @{Target=$true;Other=1}
Expect 'other' -linksState @{}
Expect 'wake' -linksState @{Target=$false;Other=0} -offline 30
Expect 'offline' -linksState @{Target=$false;Other=0} -offline 90
Expect 'deadline' -elapsed 1800
Expect 'policy' -policy 'custom'
function Start-ConnectionMonitor {return 'mock'}
function Watch-DshWindow {throw 'monitor interrupted'}
function Stop-ConnectionMonitor($monitor) {if ($monitor -eq 'mock') {$script:stopped=$true}}
$script:stopped=$false
try {Wait-DshUse @{Address='000000000001'}} catch {if ($_.Exception.Message -ne 'monitor interrupted') {throw}}
if (!$script:stopped) {throw 'monitor leaked'}
Write-Output 'handoff checks passed'
`)
  assert.match(result, /handoff checks passed/)
})

test('C isolation fixture restores owned values before validating, even after partial failure; no device I/O', { skip: !havePwsh }, () => {
  const result = run(String.raw`
. .\check-c.ps1
$s=@{Windows=$true; Admin=$true; UsbInput=$true; Adapter=$true; Target=$true; Other=0; KnownSessions=$true; OtherSessions=0; Plugin=$false; Policy='default'; RadioId='FIXTURE';Address='000000000001'}
function Test-LocalConsole {return $true}
function Start-ResetGuard {return @{StandardInput=[IO.StringWriter]::new()}}
function Stop-ResetGuard($watch,$restored) {
  if(!$restored -or $watch.StandardInput.ToString().Trim().Length -eq 0){throw 'rollback state mismatch'}
  $watch.StandardInput.Dispose()
}
function Get-ActiveTraces([switch]$RadioRemoved) {
  if (!$RadioRemoved) {throw 'wrong audit stage'}
  return @{Known=($script:stage -ne 'inventory');Other=0;Plugin=$false;ErrorCode='mock inventory'}
}
function Wait-Radio($id,$present,$seconds) {
  if($id -ne 'FIXTURE'){throw 'not a mock'}
  $script:waits++
  if($script:stage -eq 'timeout' -and $script:waits -eq 4){throw 'mock timeout'}
}
function Get-Connections {return @{Other=0;Target=$true}}
function Get-PolicyState {if ($script:table.Count){return 'custom'};return 'default'}
function Get-Item {
  $item=[pscustomobject]@{}
  $item|Add-Member ScriptMethod GetValueNames {return @($script:table.Keys)}
  $item|Add-Member ScriptMethod GetValue {param($name) return $script:table[$name]}
  $item|Add-Member ScriptMethod GetValueKind {return 'DWord'}
  return $item
}
function New-ItemProperty($LiteralPath,$Name,$Value,$PropertyType) {
  if ($script:stage -eq 'write' -and $script:table.Count -eq 2){throw 'mock write'}
  $script:table[$Name]=$Value
}
function Remove-ItemProperty($LiteralPath,$Name){$script:table.Remove($Name)}
function Test-TargetAgain {if($script:table.Count){throw 'values still active'}}
function Invoke-Check {
  if ($script:stage -like 'use*') {throw 'handoff must not start a second receiver'}
  $script:checked=$true; if($script:stage -eq 'receiver'){throw 'mock receiver'}
}
function Wait-DshUse {
  if ($script:table.Count -or $script:waits -ne 4) { throw 'handoff before rollback or after second cycle' }
  $script:checked=$true
  if ($script:stage -eq 'useError') {throw 'mock useError'}
}
foreach ($script:stage in 'inventory','write','timeout','receiver','success','use','useError') {
  $script:table=@{}; $script:waits=0; $script:checked=$false
  try {Invoke-IsolatedTrial $s 'unused' -HandOff:($script:stage -like 'use*');if ($script:stage -notin 'success','use'){throw 'missed failure'}} catch {
    if (!$_.Exception.Message.Contains('mock '+$script:stage)) {throw}
  }
  if ($script:table.Count -or ($script:checked -ne ($script:stage -in 'success','receiver','use','useError'))){throw 'rollback failed'}
  if ($script:checked -and $script:waits -ne 6){throw 'missing restoration cycle'}
}
Write-Output 'rollback fixture passed'
`)
  assert.match(result, /rollback fixture passed/)
})

test('address path fails closed before device access when not uniquely requested and never enables the broad HCI stream', { skip: !havePwsh }, () => {
  const cpp = readFileSync(join(cwd, 'address-check.cpp'), 'utf8')
  assert.match(cpp, /ids\[\]=\{247,267\}/)
  assert.match(cpp, /EVENT_FILTER_TYPE_EVENT_ID\},conditions.payload/)
  assert.match(cpp, /address!=self.target/)
  assert.equal(cpp.match(/EnableTraceEx2\(/g)?.length,1)
  assert.doesNotMatch(cpp, /RegSet|RegCreate|RegDelete|WriteValueAsync|\.PairAsync|SendInput|\b402\b|->UserData\b/)
  const result = run(String.raw`
function Get-PnpDevice {throw 'unexpected device enumeration'}
foreach($bad in @(@{},@{Address='001122334455';ReportInventory=$true},@{Address='001122334455';DirectInputShared=$true},@{Address='001122334455';ListenSeconds=1},@{Address='001122334455';InventoryOnly=$true},@{Address='001122334455';StopListening=$true})) {
  try { & .\check.ps1 -CheckAddressPath @bad } catch {
    if ($_.Exception.Message -notlike '-CheckAddressPath requires*') {throw};continue
  };throw 'unexpected opt-in'
}
'address path isolated'
`)
  assert.match(result,/address path isolated/)
})

test('report inventory verifies all five collections before opening any metadata handle', { skip: !havePwsh }, () => {
  const result = run(String.raw`
function Get-PnpDevice { throw 'Unexpected hardware access' }
. .\check.ps1
$mac='001122334455';$parent='BTHLE\Dev_'+$mac+'\test';$group=[guid]::NewGuid()
function Node($id,$up,$ids){[pscustomobject]@{Instance=$id;Parent=$up;Status='OK';Problem=0;Container=$group;HardwareIds=$ids}}
$hidNode=Node ($hidId+'_'+$mac+'\hid') $parent @($hidId)
$mic=Node ($micId+'_'+$mac+'\voice') $parent @($micId)
$ids=@(foreach ($i in 1..5) {
  Node ('HID\'+$hid+$model+'_'+$mac+('&Col0{0}\test' -f $i)) $hidNode.Instance @($consumerId,'HID_DEVICE_UP:000C_U:0001')
})
$all=@($hidNode,$mic)+$ids
if(@(Resolve-ReportInventory $all $mac).Count -ne 5){throw 'incomplete identity'}
function Reject($rows) {try { $null=Resolve-ReportInventory $rows $mac } catch {return};throw 'foreign collection accepted'}
Reject ($all+@($ids[4])); Reject $all[0..5]
$ids[3].Parent='foreign'; Reject $all
$ids[3].Parent=$hidNode.Instance;$ids[3].Container=[guid]::NewGuid();Reject $all
foreach($mode in 'DirectInputShared','DirectInputInventory','GameInputInventory','InventoryOnly','StopListening','ListenSeconds'){
  $bad=if($mode -eq 'ListenSeconds') { @{ListenSeconds=1} } else { @{$mode=$true} }
  try { & .\check.ps1 -Address $mac -ReportInventory @bad } catch {
    if ($_.Exception.Message -notlike '-ReportInventory requires*') {throw};continue
  };throw 'combined modes'
}
'only five verified collections'
`)
  assert.match(result, /only five verified collections/)
})

test('GameInput and DirectInput capability checks require one target, exclude live reads and cannot be combined', { skip: !havePwsh }, () => {
  const result = run(String.raw`
function Get-PnpDevice { throw 'Unexpected enumeration' }
foreach ($bad in @(@{}, @{Address='001122334455';InventoryOnly=$true}, @{Address='001122334455';ListenSeconds=1}, @{StopListening=$true})) {
  foreach ($mode in 'GameInputInventory','DirectInputInventory','DirectInputShared') {
    $opt=@{$mode=$true}
    try { & .\check.ps1 @opt @bad } catch {
      if ($_.Exception.Message -notlike ('-'+$mode+' requires*')) {throw}
      continue
    }
    throw 'Unexpected inventory admission'
  }
}
try { & .\check.ps1 -Address '001122334455' -GameInputInventory -DirectInputInventory; throw 'mixed mode' } catch {
  if ($_.Exception.Message -notlike '-DirectInputInventory requires*') {throw}
}
Write-Output 'GameInput opt-in verified'
`)
  assert.match(result, /GameInput opt-in verified/)
})

test('native live read requires a bounded duration and an explicit single device', { skip: !havePwsh }, () => {
  const result = run(String.raw`
function Get-PnpDevice { throw 'Unexpected enumeration' }
foreach ($bad in @(@{ListenSeconds=5}, @{ListenSeconds=5;Address='001122334455';InventoryOnly=$true},
  @{ListenSeconds=5;StopListening=$true}, @{ListenSeconds=901}, @{ListenSeconds=0}, @{Address='*';ListenSeconds=1})) {
  try { & .\check.ps1 @bad } catch {
    if ($_.Exception.Message -eq 'Unexpected enumeration') {throw}
    if ($_.Exception.Message -notlike '-ListenSeconds*' -and $_.Exception.Message -notlike 'Use -StopListening*' -and
        $_.Exception -isnot [System.Management.Automation.ParameterBindingException]) {throw}
    continue
  }
  throw 'Unexpected live probe admission'
}
Write-Output 'live opt-in guarded'
`)
  assert.match(result, /live opt-in guarded/)
})

test('native Report 2 conversion exhausts both lengths offline without opening the remote', { skip: !havePwsh }, t => {
  if (!existsSync(vswhere)) return t.skip('MSVC is optional')
  const vs = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true })
  if (!vs.stdout?.trim()) return t.skip('No MSVC x64 toolset')
  const result = run(String.raw`
$root=(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -ErrorAction SilentlyContinue).KitsRoot10
if (!$root -or !(Test-Path (Join-Path $root 'Include\*\shared\hidsdi.h')) -or !(Test-Path (Join-Path $root 'Lib\*\um\x64\hid.lib'))) {
    Write-Output 'no Windows SDK'; exit 0
}
function Get-PnpDevice { throw 'Offline replay must not request a device' }
& .\check.ps1
`)
  if (result.includes('no Windows SDK')) return t.skip('No Windows HID SDK')
  assert.match(result, /65536 values x 2 lengths; accepted 14 target usages \+ explicit release/)
  assert.doesNotMatch(result, /identity:|descriptor replay/)
})
