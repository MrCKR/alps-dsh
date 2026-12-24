#requires -Version 7.2
# Local check for the one measured Win10/Realtek/011B combination only.
# No change to drivers, user pairing, services, autostart or reboot policy.
# Default: inventory only. -Verify: filtered real-time test. -Trial: an
# explicit, local, isolated controller reload. -UseDsh hands the temporary
# window to the existing plugin instead of the probe. Never run from the plugin.
[CmdletBinding(DefaultParameterSetName='Check')]
param([Parameter(ParameterSetName='Check')][switch]$Verify,
      [Parameter(ParameterSetName='Isolated')][switch]$Trial,
      [Parameter(ParameterSetName='Use')][switch]$UseDsh)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-Decision($s, [switch]$Waiting) {
    $blocked = [Collections.Generic.List[string]]::new()
    if (!$s.Windows -or !$s.Admin) { $blocked.Add('需要 Windows 10 19045、64 位管理员 PowerShell 7。') }
    if (!$s.UsbInput) { $blocked.Add('未确认有独立的 USB 键鼠。') }
    if (!$s.Adapter) { $blocked.Add('需要唯一且状态正常的 Realtek 2B89:6275，不能处于待重启状态。') }
    if (!$s.Target -and (!$Waiting -or !$s.CanWait)) {
        if ($s.TargetHint) { $blocked.Add($s.TargetHint) }
        else { $blocked.Add('未确认唯一配对且已连接的 011B 遥控器。') }
    }
    if ($null -eq $s.Other -or $s.Other -ne 0) { $blocked.Add('仍有其他蓝牙连接或状态未知。先关闭耳机等设备，蓝牙键盘请切到 USB。') }
    if (!$s.KnownSessions -or $null -eq $s.OtherSessions) {
        $blocked.Add(('无法核实蓝牙跟踪范围（{0}），不会改动配置。' -f $s.TraceError))
    } elseif ($s.OtherSessions -ne 0) { $blocked.Add(('有 {0} 个其他会话正在跟踪蓝牙。' -f $s.OtherSessions)) }
    if ($s.Plugin -and !$Waiting) { $blocked.Add('请在「遥控器控制」里暂停接收，或完整退出 DSH NEXT，防止检测期间的实体键操作会话。') }
    if ($s.Policy -notin 'default','configured') { $blocked.Add('检测到非默认的混合诊断配置；不覆盖已有设置。') }
    return $blocked.ToArray()
}

function Get-PolicyState {
    $key = Get-Item -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\BthPort\Parameters'
    $names = @('EtwLogSensitiveData','MaxEtwBytes','EtwDropLargeEvents')
    $existing = @($names | Where-Object { $key.GetValueNames() -contains $_ })
    if (!$existing.Count) { return 'default' }
    if ($existing.Count -eq 3 -and !@($existing | Where-Object { $key.GetValueKind($_) -ne 'DWord' }).Count -and
        $key.GetValue($names[0]) -eq 1 -and $key.GetValue($names[1]) -ge 1024 -and $key.GetValue($names[2]) -eq 0) { return 'configured' }
    return 'custom'
}

function Get-ConnectionQuery([string]$mac) {
    if ($mac -notmatch '\A[0-9A-Fa-f]{12}\z') { throw 'Invalid target' }
    # PowerShell 5.1 projects Windows.Devices.Bluetooth. Return counts only.
    $query = @'
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Enumeration.DeviceInformationCollection,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Enumeration.DeviceInformationKind,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Bluetooth.BluetoothConnectionStatus,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
$method=[System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object {$_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1}|Select-Object -First 1
$method=$method.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection]);$c=[Windows.Devices.Bluetooth.BluetoothConnectionStatus]::Connected
$target=0; $other=0; $le=$true
foreach($selector in @([Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromConnectionStatus($c),[Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromConnectionStatus($c))){
    $op=[Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector,[string[]]@('System.Devices.Aep.IsConnected'),[Windows.Devices.Enumeration.DeviceInformationKind]::AssociationEndpoint)
    $task=$method.Invoke($null,@($op)); if(!$task.Wait(4000)){throw 'Device check timed out'}
    foreach($item in $task.Result){
        if ($le -and $item.Pairing.IsPaired -and $item.Id.Replace(':','').EndsWith('ADDRESS',[StringComparison]::OrdinalIgnoreCase)) { $target++ } else { $other++ }
    }
    $le=$false
}
Write-Output ($target.ToString()+':'+$other)
'@
    return $query.Replace('ADDRESS',$mac)
}

function Get-Connections([string]$mac) {
    $cmd=Get-ConnectionQuery $mac
    $out = & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command $cmd
    if ($LASTEXITCODE) { throw '蓝牙连接检查未完成。' }
    Convert-ConnectionCounts $out
}

function Convert-ConnectionCounts([string]$out) {
    if ($out -notmatch '\A(\d+):(\d+)\z' -or [int]$Matches[1] -gt 1) { throw '无法确认蓝牙连接数量。' }
    [pscustomobject]@{ Target=([int]$Matches[1] -eq 1); Other=[int]$Matches[2] }
}

function Start-ConnectionMonitor([string]$mac) {
    # Reuse one read-only WinRT helper rather than repeatedly spawning a
    # Windows PowerShell process. It exits automatically on stdin EOF.
    $cmd="function ReadCounts {`n"+(Get-ConnectionQuery $mac)+"`n}`n"+@'
$ErrorActionPreference='Stop'
while ([Console]::ReadLine() -eq 'status') {
    [Console]::WriteLine([string](ReadCounts))
    [Console]::Out.Flush()
}
'@
    $p=[Diagnostics.ProcessStartInfo]::new()
    $p.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    foreach($arg in @('-NoProfile','-NonInteractive','-Command',$cmd)) { $p.ArgumentList.Add($arg) }
    $p.UseShellExecute=$false
    $p.RedirectStandardInput=$true
    $p.RedirectStandardOutput=$true
    $p.CreateNoWindow=$true
    return [Diagnostics.Process]::Start($p)
}

function Read-ConnectionMonitor($monitor) {
    if ($monitor.HasExited) { throw '蓝牙状态检查进程已退出。' }
    $monitor.StandardInput.WriteLine('status')
    $answer=$monitor.StandardOutput.ReadLineAsync()
    if (!$answer.Wait(10000)) { throw '蓝牙连接检查超时。' }
    Convert-ConnectionCounts $answer.Result
}

function Stop-ConnectionMonitor($monitor) {
    try {
        $monitor.StandardInput.Close()
        if (!$monitor.WaitForExit(2000)) { $monitor.Kill(); $monitor.WaitForExit() }
    } finally { $monitor.Dispose() }
}

function Initialize-TraceInventory {
    if ('TvrTraceInventory' -as [type]) { return }
    # Query enablement metadata directly. No localized logman table, no
    # per-session subprocesses, no provider activation or event collection.
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
public static class TvrTraceInventory {
    [DllImport("advapi32.dll", ExactSpelling=true)]
    private static extern uint EnumerateTraceGuidsEx(int query, ref Guid provider, uint inputSize,
        [Out] byte[] buffer, uint capacity, out uint returned);
    [DllImport("advapi32.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
    private static extern uint ControlTraceW(ulong id, string name, [In,Out] byte[] properties, uint query);

    public static int PluginId() {
        // EVENT_TRACE_PROPERTIES x64. EVENT_TRACE_CONTROL_QUERY only.
        if (IntPtr.Size != 8) throw new PlatformNotSupportedException("ETW x64 required");
        byte[] properties = new byte[16384];
        BitConverter.GetBytes(properties.Length).CopyTo(properties,0);
        BitConverter.GetBytes(120).CopyTo(properties,116);
        BitConverter.GetBytes(8200).CopyTo(properties,112);
        uint status = ControlTraceW(0,"AlpsDshTvRemoteHci",properties,0);
        if (status==4201) return -1; // ERROR_WMI_INSTANCE_NOT_FOUND
        if (status!=0) throw new IOException("ControlTraceW: Win32="+status);
        return BitConverter.ToUInt16(properties,8); // Wnode.HistoricalContext
    }

    // Windows SDK evntrace.h: TRACE_GUID_INFO (8), followed by each
    // TRACE_PROVIDER_INSTANCE_INFO (16) and its TRACE_ENABLE_INFO entries (32).
    public static int[] ReadIds(byte[] b, int n) {
        if (b==null || n<8 || n>b.Length) throw new InvalidDataException("ETW header");
        var result = new HashSet<int>();
        uint instances=BitConverter.ToUInt32(b,0);
        int p=8;
        if (instances>(n-p)/16 || (instances==0 && n!=8)) throw new InvalidDataException("ETW instances");
        for(int i=0; i<instances; i++) {
            if(n-p<16) throw new InvalidDataException("ETW instance");
            uint next=BitConverter.ToUInt32(b,p), count=BitConverter.ToUInt32(b,p+4);
            if(next>n-p || (i+1<instances && next<16) || (i+1==instances && next!=0 && next!=n-p))
                throw new InvalidDataException("ETW offset");
            int end=next==0 ? n : p+(int)next;
            if(count>(end-p-16)/32) throw new InvalidDataException("ETW enable count");
            for(int j=0; j<count; j++) {
                int entry=p+16+32*j;
                if(BitConverter.ToUInt32(b,entry)!=0) result.Add(BitConverter.ToUInt16(b,entry+6));
            }
            p=end;
        }
        var ids=new int[result.Count]; result.CopyTo(ids); return ids;
    }

    public static int[] BluetoothIds(bool radioRemoved) {
        var provider=new Guid("8a1f9517-3a8c-4a9e-a018-4f17a200f277");
        var bytes=new byte[65536];
        uint n, status=EnumerateTraceGuidsEx(1, ref provider,16,bytes,(uint)bytes.Length,out n);
        // When the only radio has physically gone away the provider may
        // unload. A still-enabled logger has an enable record even then.
        if(status==4200 && n==0 && radioRemoved) return Array.Empty<int>();
        if(status!=0) throw new IOException("TraceGuidQueryInfo: Win32="+status);
        return ReadIds(bytes,checked((int)n));
    }
}
'@
}

function Get-ActiveTraces([switch]$RadioRemoved) {
    try {
        Initialize-TraceInventory
        $pluginId=[TvrTraceInventory]::PluginId()
        $ids=[TvrTraceInventory]::BluetoothIds([bool]$RadioRemoved)
        if ($pluginId -ne [TvrTraceInventory]::PluginId()) { throw '插件跟踪状态正在变化' }
        $other=@($ids | Where-Object { $_ -ne $pluginId }).Count
        [pscustomobject]@{ Known=$true; Other=$other; Plugin=($pluginId -ge 0); ErrorCode=''
            Bound=($pluginId -ge 0 -and $ids -contains $pluginId); Logger=$pluginId }
    } catch {
        [pscustomobject]@{ Known=$false; Other=$null; Plugin=$null; ErrorCode=$_.Exception.GetBaseException().Message }
    }
}

function Resolve-RemotePresence($nodes) {
    # The BLE service can stay present while the HID child becomes a phantom.
    # A remembered address can pin a wait, but only a live child can pass.
    $model='_Dev_Vid&0218D1_PID&9450_REV&011B_'
    $service='{00001812-0000-1000-8000-00805f9b34fb}'+$model
    $voice='{ab5e0001-5a21-4f05-bc7d-af01f617b664}'+$model
    $addresses=@{}
    foreach ($n in $nodes) {
        if ($n.InstanceId -like ('HID\'+$service+'*&COL02\*') -and $n.InstanceId -match '_([0-9a-f]{12})&COL02\\') {
            $addresses[$Matches[1]]=$true
        } elseif ($n.Present -and ($n.InstanceId -like ('BTHLEDevice\'+$service+'*') -or $n.InstanceId -like ('BTHLEDevice\'+$voice+'*')) -and
                  $n.InstanceId -match '_([0-9a-f]{12})\\') { $addresses[$Matches[1]]=$true }
    }
    $targets=@(foreach ($addr in $addresses.Keys) {
        $hid=@($nodes | Where-Object { $_.Present -and $_.InstanceId -like ('BTHLEDevice\'+$service+$addr+'\*') })
        $mic=@($nodes | Where-Object { $_.Present -and $_.InstanceId -like ('BTHLEDevice\'+$voice+$addr+'\*') })
        $cols=@($nodes | Where-Object { $_.Present -and $_.InstanceId -like ('HID\'+$service+$addr+'&COL02\*') })
        if (!$hid.Count -and !$mic.Count -and !$cols.Count) { continue }
        $unique=$hid.Count -le 1 -and $mic.Count -le 1 -and $cols.Count -le 1
        $ready=$unique -and $hid.Count -eq 1 -and $mic.Count -eq 1 -and $cols.Count -eq 1 -and
            $hid[0].Status -eq 'OK' -and $mic[0].Status -eq 'OK' -and $cols[0].Status -eq 'OK'
        [pscustomobject]@{ Address=$addr; Ready=$ready; Unique=$unique; ColCount=$cols.Count }
    })
    if ($targets.Count -gt 1 -or ($targets.Count -eq 1 -and !$targets[0].Unique)) {
        return @{ Address=''; Ready=$false; CanWait=$false; Hint='发现多个候选遥控器或重复设备节点，无法确认唯一目标。' }
    }
    if (!$targets.Count) {
        if ($addresses.Count -eq 1) {
            return @{ Address=@($addresses.Keys)[0]; Ready=$false; CanWait=$true; Hint='仅有离线设备记录，请轻按方向键唤醒遥控器。' }
        }
        return @{ Address=''; Ready=$false; CanWait=$false; Hint='没有唯一的 011B 设备记录，请先核对系统配对及蓝牙适配器状态。' }
    }
    $t=$targets[0]
    $hint=if ($t.Ready) { '' } elseif (!$t.ColCount) { '已找到遥控器，COL02 暂时离线。请轻按方向键唤醒。' }
          else { '已找到遥控器，Windows 正在准备按键或语音接口。' }
    return @{ Address=$t.Address; Ready=$t.Ready; CanWait=$true; Hint=$hint }
}

function Get-TargetStatus {
    $platform=Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $radio=@(Get-PnpDevice -Class Bluetooth -PresentOnly | Where-Object InstanceId -Match '^(USB|PCI)\\')
    $ok=$radio.Count -eq 1 -and $radio[0].InstanceId -like 'USB\VID_2B89&PID_6275\*' -and $radio[0].Status -eq 'OK'
    if ($ok) {
        $reboot=Get-PnpDeviceProperty -InstanceId $radio[0].InstanceId -KeyName DEVPKEY_Device_IsRebootRequired
        $ok=$null -ne $reboot.Data -and !$reboot.Data
    }
    $devices=@(Get-PnpDevice -Class Keyboard,Mouse -Status OK -PresentOnly |Where-Object InstanceId -like 'HID\VID_*')
    $nodes=@(Get-PnpDevice -Class HIDClass,Bluetooth | Where-Object InstanceId -like '*_Dev_Vid&0218D1_PID&9450_REV&011B_*')
    $identity=Resolve-RemotePresence $nodes
    $mac=$identity.Address
    $traces=Get-ActiveTraces
    $connections=if ($mac) { Get-Connections $mac } else { @{Target=$false;Other=$null} }
    $hint=if (!$identity.Ready) { $identity.Hint } elseif (!$connections.Target) { '已找到 011B，蓝牙尚未连接。请轻按方向键唤醒。' } else { '' }
    [pscustomobject]@{
        Windows=($platform.CurrentBuild -eq '19045' -and [Environment]::Is64BitProcess)
        Admin=([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
        UsbInput=($devices.Class -contains 'Keyboard' -and $devices.Class -contains 'Mouse')
        Adapter=$ok; Target=($identity.Ready -and $connections.Target); Other=$connections.Other; Plugin=$traces.Plugin
        HidReady=$identity.Ready; Connected=$connections.Target; CanWait=$identity.CanWait; TargetHint=$hint
        KnownSessions=$traces.Known; OtherSessions=$traces.Other; TraceError=$traces.ErrorCode; Policy=(Get-PolicyState); Address=$mac
        RadioId=if ($ok) { $radio[0].InstanceId } else { '' }
    }
}

function Wait-Radio([string]$id,[bool]$present,[int]$seconds) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    do {
        $radios=@(Get-PnpDevice -PresentOnly -ErrorAction Stop | Where-Object {
            $_.InstanceId -eq $id -or ($_.Class -eq 'Bluetooth' -and $_.InstanceId -match '^(USB|PCI)\\')
        })
        if ($radios.Count -gt 1 -or ($radios.Count -eq 1 -and $radios[0].InstanceId -ne $id)) { throw '蓝牙适配器身份发生变化。' }
        if (!$present -and !$radios.Count) { return }
        if ($present -and $radios.Count -eq 1 -and $radios[0].Status -eq 'OK' -and $radios[0].Class -eq 'Bluetooth') { return }
        Start-Sleep -Milliseconds 450
    } while ($clock.Elapsed.TotalSeconds -lt $seconds)
    throw '等待 USB 蓝牙适配器超时。'
}

function Wait-TargetReady($start, [int]$seconds, [switch]$AfterReload) {
    $current=$start
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $last=''
    do {
        if (@(Get-Decision $current -Waiting).Count -or ($AfterReload -and $current.Plugin)) { break }
        if ($current.Target -and !$current.Plugin) { break }
        $hint=if ($current.Plugin) { '打开 DSH 设置 → 遥控器控制 → 暂停接收。如没有该按钮，请从托盘完整退出 DSH NEXT。本窗口会自动继续。' }
              elseif (!$current.Connected) { '遥控器尚未连接。请轻按一次方向键唤醒，先不要拔适配器。' }
              else { '蓝牙已连接，等待 Windows 恢复 011B 按键接口。' }
        if ($hint -ne $last) { Write-Host ('等待中（最多 {0} 秒）：{1}' -f $seconds,$hint); $last=$hint }
        if ($clock.Elapsed.TotalSeconds -ge $seconds) { break }
        Start-Sleep -Milliseconds 700
        $current=Get-TargetStatus
        if ($current.Address -ne $start.Address -or $current.RadioId -ne $start.RadioId -or $current.Policy -ne $start.Policy) {
            throw '等待期间目标、适配器或配置发生变化，已停止。'
        }
    } while ($true)
    return $current
}

function Test-TargetAgain($start) {
    $current=Get-TargetStatus
    if ($current.Address -eq $start.Address -and $current.RadioId -eq $start.RadioId -and $current.Policy -eq $start.Policy) {
        $current=Wait-TargetReady $current 25 -AfterReload
    }
    if (@(Get-Decision $current).Count -or $current.Address -ne $start.Address -or $current.RadioId -ne $start.RadioId -or
        $current.Policy -ne $start.Policy) { throw ('重连检查未通过。'+(@(Get-Decision $current) -join ' ')) }
}

function Invoke-Check($s,[string]$node) {
    Write-Host '只读验证：正在核实设备归属。看到就绪提示后再按键。'
    $output = @(& $node (Join-Path $PSScriptRoot '..\probe-402.mjs') $s.Address 30 filtered | ForEach-Object {
        if ($_ -eq 'Remote verified: True') { Write-Host '已就绪：请在 30 秒内依次轻按 ↑ ↓ ← → 各一次，每次按完松开。' }
        Write-Host $_
        $_
    })
    if ($LASTEXITCODE) { throw '读取未完成，不能判定收键。' }
    if ($output -contains 'result=four-directions') { Write-Host '通过：原生四方向按下和松开均已按顺序交付。其他键仍须单独验证。' }
    elseif ($output -contains 'result=other-pairs') { Write-Host '收到了完整按键，但尚未按顺序验证四方向。' }
    elseif ($output -contains 'result=incomplete') { Write-Host '收到部分按键或中途取消，不算通过。' }
    elseif ($output -contains 'result=headers-only') { Write-Host '仍只有报头，不能据此识别按键。' }
    else { Write-Host '没有取得可验证的一对按下和松开，结果不确定。' }
}

function Test-LocalConsole { return [Environment]::UserInteractive -and ![Console]::IsInputRedirected }

function Start-ResetGuard {
    # Independent, short-lived restore-only process. No startup task, file,
    # registry marker, or elevation. An anonymous pipe records values we own.
    $code=@'
$ErrorActionPreference='Stop'
$location='HKLM:\SYSTEM\CurrentControlSet\Services\BthPort\Parameters'
$expected=@{MaxEtwBytes=1024;EtwDropLargeEvents=0;EtwLogSensitiveData=1}
$owned=@()
$clock=[Diagnostics.Stopwatch]::StartNew()
$reader=[IO.StreamReader]::new([Console]::OpenStandardInput())
[Console]::WriteLine('ready')
try {
    while ($clock.Elapsed.TotalSeconds -lt 45) {
        $op=$reader.ReadLineAsync()
        if (!$op.Wait([Math]::Max(1,45000-[int]$clock.ElapsedMilliseconds))) { break }
        $line=$op.Result
        if ($line -eq 'restored') { $owned=@(); break }
        if (!$line -or !$expected.ContainsKey($line)) { break }
        $owned=@($line)+$owned
    }
} finally {
    foreach ($name in $owned) {
        try {
            $k=Get-Item -LiteralPath $location
            if ($k.GetValue($name) -eq $expected[$name] -and $k.GetValueKind($name) -eq 'DWord') {
                Remove-ItemProperty -LiteralPath $location -Name $name
            }
        } catch { Write-Warning 'Check the diagnostic defaults before reconnecting other devices.' }
    }
}
'@
    $p=[Diagnostics.ProcessStartInfo]::new()
    $p.FileName=Join-Path $PSHOME 'pwsh.exe'
    foreach($arg in @('-NoProfile','-NonInteractive','-Command',$code)) { $p.ArgumentList.Add($arg) }
    $p.UseShellExecute=$false
    $p.RedirectStandardInput=$true
    $p.RedirectStandardOutput=$true
    $p.CreateNoWindow=$true
    $watch=[Diagnostics.Process]::Start($p)
    $ready=$watch.StandardOutput.ReadLineAsync()
    if (!$ready.Wait(5000) -or $ready.Result -ne 'ready' -or $watch.HasExited) {
        $watch.StandardInput.Close()
        $watch.Dispose()
        throw '无法启动短时还原保护，未更改配置。'
    }
    return $watch
}

function Stop-ResetGuard($watch,[bool]$restored) {
    try {
        if (!$watch.HasExited -and $restored) { $watch.StandardInput.WriteLine('restored') }
        $watch.StandardInput.Close()
        if (!$watch.WaitForExit(5000) -or $watch.ExitCode -ne 0) { throw '还原保护异常，需核对默认配置。' }
    } finally { $watch.Dispose() }
}

function Test-UseWindow($traces,$connections,$policy,[int]$logger,[int]$elapsed,[int]$offline) {
    if (!$traces.Known -or $null -eq $traces.Other -or $traces.Other -ne 0) { return 'trace' }
    if ($policy -ne 'default') { return 'policy' }
    if ($null -eq $connections.Other -or $connections.Other -ne 0) { return 'other' }
    if ($elapsed -ge 1800) { return 'deadline' }
    if ($logger -ge 0 -and (!$traces.Bound -or $traces.Logger -ne $logger)) { return 'ended' }
    if (!$traces.Bound) { if ($elapsed -ge 120) { return 'startup' }; return 'waiting' }
    if (!$connections.Target) { if ($offline -ge 90) {return 'offline'}; return 'wake' }
    return 'running'
}

function Wait-DshUse($start) {
    # The plugin is the only receiver. This console checks connection/session
    # metadata only, and must never launch a GUI inheriting admin privileges.
    Write-Host '现在点「遥控器控制 → 恢复接收」；若 DSH 已退出，请从开始菜单正常打开（限 2 分钟）。先不要再次拔插。'
    Write-Host '请保留此窗口。仅连接遥控器，其他蓝牙设备继续关闭。按 Enter 结束，最长 30 分钟。'
    Write-Host '窗口退出或超时不等于驱动已恢复。结束时必须按提示再拔插一次。'
    $monitor=Start-ConnectionMonitor $start.Address
    try { Watch-DshWindow $monitor }
    finally { Stop-ConnectionMonitor $monitor }
}

function Watch-DshWindow($monitor) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $logger=-1; $last=''; $lastOnline=0
    while ($true) {
        if ([Console]::KeyAvailable -and [Console]::ReadKey($true).Key -eq 'Enter') { return }
        $connections=Read-ConnectionMonitor $monitor
        $traces=Get-ActiveTraces
        $time=[int]$clock.Elapsed.TotalSeconds
        if ($connections.Target) { $lastOnline=$time }
        $phase=Test-UseWindow $traces $connections (Get-PolicyState) $logger $time ($time-$lastOnline)
        if ($phase -in 'running','wake' -and $logger -lt 0) { $logger=$traces.Logger }
        switch ($phase) {
            'waiting' { }
            'running' {
                if ($last -ne $phase) { Write-Host 'DSH 接收器已启动。关闭设置后在前台对话使用实体键。要逐键检查，先点「开始验键」并等到显示「验键中」。' }
            }
            'wake' { if ($last -ne $phase) { Write-Host '遥控器已断开，90 秒内轻按方向键可唤醒。' } }
            'trace' { Write-Warning '发现其他跟踪或无法核实范围，请立即进入还原。'; return }
            'other' { Write-Warning '其他蓝牙设备已连接或状态不明。请关闭其他设备，立即还原。'; return }
            'policy' { throw '诊断配置已被其他程序修改。' }
            'startup' { Write-Warning '等待 DSH 接收器超时。'; return }
            'offline' { Write-Host '遥控器持续离线，本次使用结束。'; return }
            'ended' { Write-Host '原 DSH 接收会话已结束。'; return }
            'deadline' { Write-Host '已到本次使用时限。'; return }
            default { throw '无法核实当前运行状态。' }
        }
        $last=$phase
        Start-Sleep -Milliseconds 1000
    }
}

function Invoke-IsolatedTrial($s,[string]$node,[switch]$HandOff) {
    if ($s.Policy -ne 'default' -or @(Get-Decision $s).Count) { throw '增强测试只接受原始默认配置及完全隔离的遥控器。' }
    if (!(Test-LocalConsole)) { throw '只能在本机交互式控制台主动运行限时验证。' }
    Write-Host 'C 是系统级蓝牙诊断，可能使此适配器上其他连接的内容对系统跟踪可见。请保持其他蓝牙设备关机，不要在测试时使用蓝牙键盘。'
    Write-Host '不改配对、不重启电脑。将检查两次实际拔插。第一次重新插入时短暂应用配置，读取前撤回；第二次拔插使驱动重新读取默认值。'
    Write-Host '不接受以上影响请直接退出。要开始，请在 60 秒内拔下 Realtek USB 蓝牙适配器，并等到插回提示。'
    Wait-Radio $s.RadioId $false 60
    $audit=Get-ActiveTraces -RadioRemoved
    if (!$audit.Known) { throw ('无法核实蓝牙跟踪（{0}），请插回适配器。未改动设置。' -f $audit.ErrorCode) }
    if ($audit.Other -or $audit.Plugin -or (Get-PolicyState) -ne 'default') { throw '检测到配置变化或跟踪会话，请插回适配器。未改动设置。' }
    Wait-Radio $s.RadioId $false 1
    $key='HKLM:\SYSTEM\CurrentControlSet\Services\BthPort\Parameters'
    $values=[ordered]@{ MaxEtwBytes=1024; EtwDropLargeEvents=0; EtwLogSensitiveData=1 }
    $created=[Collections.Generic.List[string]]::new()
    $reloaded=$false
    $watch=Start-ResetGuard
    try {
        try {
            Wait-Radio $s.RadioId $false 1
            foreach ($name in $values.Keys) {
                # Refuse to replace any existing setting, including another
                # process's change between the initial check and this point.
                if ((Get-Item -LiteralPath $key).GetValueNames() -contains $name) { throw '系统设置已变更。' }
                New-ItemProperty -LiteralPath $key -Name $name -Value $values[$name] -PropertyType DWord -ErrorAction Stop | Out-Null
                $created.Add($name)
                $watch.StandardInput.WriteLine($name)
            }
            Write-Host '现在插回原来的 USB 蓝牙适配器（限 30 秒），不要强关窗口。'
            Wait-Radio $s.RadioId $true 30
            $reloaded=$true
        } finally {
            $created.Reverse()
            foreach ($name in $created) {
                try {
                    $item=Get-Item -LiteralPath $key
                    if ($item.GetValue($name) -eq $values[$name] -and $item.GetValueKind($name) -eq 'DWord') {
                        Remove-ItemProperty -LiteralPath $key -Name $name -ErrorAction Stop
                    }
                } catch { Write-Warning ('需要人工检查的参数：'+$name) }
            }
            $restored=$false
            try { $restored=(Get-PolicyState) -eq 'default' }
            finally { Stop-ResetGuard $watch $restored }
            if ((Get-PolicyState) -ne 'default') { throw '未能确认设置已还原。保持其他设备关闭，不要继续检测。' }
            Write-Host '系统参数已恢复默认。驱动可能保留本次加载的值。'
        }
        Write-Host '等待遥控器恢复连接。如已休眠可轻按方向键唤醒，暂时不用连按。'
        $clock=[Diagnostics.Stopwatch]::StartNew()
        do {
            $current=Get-Connections $s.Address
            if ($current.Other) { throw '其他蓝牙设备已连接，取消测试。' }
            if ($current.Target) { break }
            Start-Sleep -Milliseconds 600
        } while ($clock.Elapsed.TotalSeconds -lt 40)
        if (!$current.Target) { throw '遥控器未重连。' }
        Test-TargetAgain $s
        if ($HandOff) { Wait-DshUse $s }
        else { Invoke-Check $s $node }
    } finally {
        if ($created.Count -and !$reloaded) {
            Write-Warning '加载未完成。确认参数还原后再拔插原适配器；若未确认还原，请先保持适配器断开。'
        }
        if ($reloaded) {
            Write-Host '还原驱动状态：请再次拔下蓝牙适配器，等待提示后再插回。完成前保持其他蓝牙设备关闭。'
            if ((Get-PolicyState) -ne 'default') { throw '参数还原异常，暂勿重新插入。' }
            Wait-Radio $s.RadioId $false 60
            Write-Host '已检测到拔出。请插回原适配器。'
            Wait-Radio $s.RadioId $true 60
            if ((Get-PolicyState) -ne 'default') { throw '参数状态发生变化。' }
            Write-Host '已确认参数恢复默认且原适配器重新上线。若驱动仍缓存旧配置，请在恢复其他蓝牙输入前正常重启 Windows。'
        }
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }
$state=Get-TargetStatus
if (($Verify -or $Trial -or $UseDsh) -and (Test-LocalConsole) -and ($Verify -or $state.Policy -eq 'default')) {
    $state=Wait-TargetReady $state 90
}
$reasons=@(Get-Decision $state)
$pluginLabel=if ($state.KnownSessions) { $state.Plugin } else { '未知' }
$otherLabel=if ($state.KnownSessions) { $state.OtherSessions } else { '未知' }
Write-Output ('C · 系统诊断设置={0}，蓝牙已连接={1}，按键接口就绪={2}，其他连接={3}，插件跟踪={4}，其他跟踪={5}' -f $state.Policy,$state.Connected,$state.HidReady,($state.Other ?? '未知'),$pluginLabel,$otherLabel)
foreach ($reason in $reasons) { Write-Output ('暂不启动：'+$reason) }
if (!$Verify -and !$Trial -and !$UseDsh) { Write-Output '只读检查完成。未改变系统配置或蓝牙连接。'; return }
if ($reasons.Count) { Write-Output '未通过隔离检查，未修改任何系统设置。'; exit 2 }
if ($UseDsh) { Invoke-IsolatedTrial $state '' -HandOff; return }
$node=(Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
if ($Trial) { Invoke-IsolatedTrial $state $node } else { Invoke-Check $state $node }
