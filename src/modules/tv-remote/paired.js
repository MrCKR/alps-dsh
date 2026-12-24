/** Enumerate paired remotes using Windows' own device metadata. No discovery,
 * pairing, GATT opens, audio, Raw Input or ETW sessions during enumeration. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import path from 'node:path'

const execute = promisify(execFile)
const systemPowerShell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const psArgs = source => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')]
const inventory = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Devices.Bluetooth.BluetoothLEDevice, Windows.Devices.Bluetooth, ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.BluetoothConnectionStatus, Windows.Devices.Bluetooth, ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Enumeration.DeviceInformationCollection, Windows.Devices.Enumeration, ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Enumeration.DeviceInformationKind, Windows.Devices.Enumeration, ContentType=WindowsRuntime] | Out-Null
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1
} | Select-Object -First 1
$await=$asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection])
function Endpoints($query) {
  $op=[Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($query,[string[]]@('System.Devices.Aep.IsConnected'),[Windows.Devices.Enumeration.DeviceInformationKind]::AssociationEndpoint)
  $task=$await.Invoke($null,@($op))
  if (!$task.Wait(4500)) {try {$op.Cancel()} catch {}; throw 'Bluetooth inventory timeout'}
  foreach ($entry in $task.Result) { if ($entry.Pairing.IsPaired) { $entry } }
}
$paired=@(Endpoints ([Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromPairingState($true)))
$online=@(Endpoints ([Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromConnectionStatus([Windows.Devices.Bluetooth.BluetoothConnectionStatus]::Connected)))
$present=@(Get-PnpDevice -PresentOnly -Class Bluetooth,HIDClass)
$nodes=@($present | Where-Object {
  $_.InstanceId -match '^BTHLEDevice\\\{(00001812-0000-1000-8000-00805f9b34fb|ab5e0001-5a21-4f05-bc7d-af01f617b664)\}_Dev_VID&0218D1_PID&9450_REV&[0-9a-f]{4}_[0-9a-f]{12}\\'
})
$rows=@(foreach ($endpoint in $paired) {
  if ($endpoint.Id.Replace(':','') -notmatch '-([0-9a-f]{12})$') {continue}
  $address=$Matches[1].ToUpperInvariant()
  foreach ($n in $nodes) {
    if ($n.InstanceId -notmatch ('^BTHLEDevice\\\{(00001812|ab5e0001)-.+_REV&([0-9a-f]{4})_'+$address+'\\')) { continue }
    $service=$Matches[1]; $revision=$Matches[2]
    $props=@{}
    foreach ($p in Get-PnpDeviceProperty -InstanceId $n.InstanceId) {$props[$p.KeyName]=$p.Data}
    if ($props.DEVPKEY_Device_Parent -notlike ('BTHLE\Dev_'+$address+'\*')) {continue}
    $inputState='unknown'; $inputInstance=''
    if ($service -eq '00001812' -and $revision -eq '011B') {
      $base='HID\{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&0218D1_PID&9450_REV&011B'
      $prefix=$base+'_'+$address+'&Col02\'
      $children=@($present | Where-Object { $_.InstanceId.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) })
      if (!$children.Count) { $inputState='absent' }
      elseif ($children.Count -eq 1 -and $children[0].Class -eq 'HIDClass') {
        $child=$children[0]; $cp=@{}
        foreach ($p in Get-PnpDeviceProperty -InstanceId $child.InstanceId -ErrorAction SilentlyContinue) { $cp[$p.KeyName]=$p.Data }
        if ($cp.DEVPKEY_Device_Parent -eq $n.InstanceId -and $cp.DEVPKEY_Device_ContainerId -eq $props.DEVPKEY_Device_ContainerId -and
            $cp.DEVPKEY_Device_HardwareIds -contains ($base+'&Col02') -and $cp.DEVPKEY_Device_HardwareIds -contains 'HID_DEVICE_UP:000C_U:0001' -and
            $null -ne $cp.DEVPKEY_Device_ProblemCode -and $child.InstanceId.Substring($prefix.Length) -match '\A[a-z0-9&_\-]{1,120}\z') {
          $inputInstance=$child.InstanceId
          $inputState=if ($cp.DEVPKEY_Device_ProblemCode -eq 22) { 'disabled' } elseif ($cp.DEVPKEY_Device_ProblemCode -eq 0 -and $child.Status -eq 'OK') { 'enabled' } else { 'problem' }
        }
      }
    }
    [pscustomobject]@{name=$endpoint.Name;address=$address;revision=$revision;service=$service;inputState=$inputState;inputInstance=$inputInstance;
      parent=$props.DEVPKEY_Device_Parent;container=([Guid]$props.DEVPKEY_Device_ContainerId).ToString('D');
      connected=($online.Id -contains $endpoint.Id)}
  }
})
`

// The host alone keeps addresses. The client receives an opaque selector and a
// short label, never a hardware path or an address it can submit for opening.
export function pairedInventory(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid Windows inventory')
  const groups = new Map()
  for (const row of rows) {
    const address = String(row?.address ?? '').toUpperCase()
    if (!/^[0-9A-F]{12}$/.test(address) || /^0{12}$/.test(address)) continue
    if (!groups.has(address)) groups.set(address, [])
    groups.get(address).push(row)
  }
  const devices = []
  for (const [address, group] of groups) {
    if (group.length !== 2) continue
    const hid = group.find(r => r.service?.toLowerCase() === '00001812')
    const voice = group.find(r => r.service?.toLowerCase() === 'ab5e0001')
    if (!hid || !voice || !hid.parent || hid.parent !== voice.parent ||
        !hid.parent.toUpperCase().startsWith(`BTHLE\\DEV_${address}\\`) ||
        !hid.container || hid.container !== voice.container || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(hid.container) ||
        /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(hid.container) ||
        hid.revision !== voice.revision || !/^[a-f0-9]{4}$/i.test(hid.revision)) continue
    const revision = hid.revision.toUpperCase()
    const id = createHash('sha256').update(`chromecast:18d1:9450:${revision}:${address}`).digest('hex')
    const name = String(hid.name ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 70)
    const inputState = ['enabled','disabled','absent','problem'].includes(hid.inputState) ? hid.inputState : 'unknown'
    devices.push({ id, address, revision, name: name || 'Chromecast Remote', suffix: address.slice(-4), connected: hid.connected === true,
      inputState, inputInstance: hid.inputInstance || '' })
  }
  return devices.sort((a,b) => a.id.localeCompare(b.id))
}

export async function listPairedRemotes(signal) {
  if (process.platform !== 'win32') return []
  const { stdout } = await execute(systemPowerShell, psArgs(inventory + 'ConvertTo-Json -InputObject $rows -Compress'),
    { encoding: 'utf8', windowsHide: true, timeout: 16000, maxBuffer: 128 * 1024, signal })
  return pairedInventory(JSON.parse(stdout))
}

// This branch is not a general elevation broker. Only the OS-supplied PnP
// utility can elevate, and only with /enable-device on one verified COL02.
// An already elevated host still gets an explicit, default-No native prompt.
export function canEnableInput(target) {
  if (target?.revision !== '011B' || target.connected !== true || target.inputState !== 'disabled' ||
      !/^[0-9A-F]{12}$/.test(target.address) || typeof target.inputInstance !== 'string') return false
  const prefix = `HID\\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0218D1_PID&9450_REV&011B_${target.address}&COL02\\`
  return target.inputInstance.toUpperCase().startsWith(prefix) && /^[A-Z0-9&_\-]{1,120}$/i.test(target.inputInstance.slice(prefix.length)) &&
    target.id === createHash('sha256').update(`chromecast:18d1:9450:011B:${target.address}`).digest('hex')
}

const askAndEnable = String.raw`
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$expected=$env:TVR_ENABLE_ID
$address=$env:TVR_ENABLE_ADDRESS
if ($address -notmatch '\A[0-9A-F]{12}\z') {throw 'Invalid target'}
Add-Type -AssemblyName System.Windows.Forms
$label='Chromecast Remote · '+$address.Substring(8)
if ([Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'zh') {
  $title='DSH · 启用遥控器按键'
  $detail='允许 Windows 启用 '+$label+' 的普通按键接口吗？'+[Environment]::NewLine+'此更改会保留在 Windows 中，不会重启蓝牙适配器或电脑。Windows 可能再询问是否允许 PnPUtil 执行操作，可取消。'
} else {
  $title='DSH · Enable remote buttons'
  $detail='Enable the button interface for '+$label+'?'+[Environment]::NewLine+'This change persists in Windows. Bluetooth and the computer will not restart. Windows may also ask you to authorize PnPUtil. You can cancel.'
}
$answer=[System.Windows.Forms.MessageBox]::Show($detail,$title,'YesNo','Question','Button2')
if ($answer -ne 'Yes') { 'cancelled';return }
` + inventory + String.raw`
$group=@($rows | Where-Object { $_.address -eq $env:TVR_ENABLE_ADDRESS })
$h=@($group | Where-Object { $_.service -eq '00001812' })
$v=@($group | Where-Object { $_.service -eq 'ab5e0001' })
if ($group.Count -ne 2 -or $h.Count -ne 1 -or $v.Count -ne 1 -or $h[0].revision -ne '011B' -or $v[0].revision -ne '011B' -or
    !$h[0].connected -or $h[0].inputState -ne 'disabled' -or $h[0].inputInstance -ne $expected -or
    $h[0].container -ne $v[0].container -or $h[0].parent -ne $v[0].parent -or [guid]$h[0].container -eq [guid]::Empty) { 'stale';return }
$exe=Join-Path ([Environment]::SystemDirectory) 'pnputil.exe'
$sig=Get-AuthenticodeSignature -LiteralPath $exe
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notlike '*Microsoft Windows*') { 'failed';return }
try {
  $p=Start-Process -FilePath $exe -ArgumentList @('/enable-device',('"'+$h[0].inputInstance+'"')) -Verb RunAs -WindowStyle Hidden -PassThru
  if (!$p.WaitForExit(20000)) { 'unknown';return }
  switch ($p.ExitCode) { 0 {'requested'} 3010 {'restart-required'} default {'failed'} }
} catch {
  if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { 'cancelled' } else { 'failed' }
}
`

export async function enableSelectedInput(target, signal) {
  if (process.platform !== 'win32' || !canEnableInput(target) || signal?.aborted) return 'stale'
  try {
    const { stdout } = await execute(systemPowerShell, psArgs(askAndEnable), {
      env: { ...process.env, TVR_ENABLE_ID: target.inputInstance, TVR_ENABLE_ADDRESS: target.address },
      windowsHide: true, timeout: 120000, signal, encoding: 'utf8', maxBuffer: 16384,
    })
    const result = stdout.trim()
    return ['requested','cancelled','restart-required','failed','stale'].includes(result) ? result : 'unknown'
  } catch { return 'unknown' }
}
