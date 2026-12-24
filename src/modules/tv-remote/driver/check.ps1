# Windows SDK only. No device writes or elevation. Live reads require explicit opt-in.
[CmdletBinding()]
param(
    [ValidatePattern('^[A-Fa-f0-9]{12}$')][string]$Address,
    [switch]$InventoryOnly,
    [switch]$ReportInventory,
    [switch]$CheckAddressPath,
    [switch]$ObserveSelected,
    [switch]$GameInputInventory,
    [switch]$DirectInputInventory,
    [switch]$DirectInputShared,
    [ValidateRange(1,900)][int]$ListenSeconds,
    [switch]$StopListening
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$hid = '{00001812-0000-1000-8000-00805f9b34fb}'
$atvv = '{ab5e0001-5a21-4f05-bc7d-af01f617b664}'
$model = '_Dev_VID&0218d1_PID&9450_REV&011b'
$hidId = 'BTHLEDevice\' + $hid + $model
$micId = 'BTHLEDevice\' + $atvv + $model
$consumerId = 'HID\' + $hid + $model + '&Col02'

function Get-NodeInfo($node) {
    $props = @{}
    foreach ($p in Get-PnpDeviceProperty -InstanceId $node.InstanceId) {
        $props[$p.KeyName] = $p.Data
    }
    [pscustomobject]@{
        Instance = $node.InstanceId; Status = $node.Status
        Parent = $props.DEVPKEY_Device_Parent; Container = $props.DEVPKEY_Device_ContainerId
        HardwareIds = @($props.DEVPKEY_Device_HardwareIds)
        Inf = $props.DEVPKEY_Device_DriverInfPath; Stack = @($props.DEVPKEY_Device_Stack)
        Problem = $props.DEVPKEY_Device_ProblemCode
    }
}

function Resolve-Consumer($nodes, $mac) {
    if ($mac -notmatch '\A[0-9a-fA-F]{12}\z') { throw 'Expected a single non-wildcard address.' }
    $suffix = '_' + $mac
    $parents = @($nodes | Where-Object { $_.Instance -like ($hidId + $suffix + '\*') })
    $voice = @($nodes | Where-Object { $_.Instance -like ($micId + $suffix + '\*') })
    $collections = @($nodes | Where-Object { $_.Instance -like ('HID\' + $hid + $model + $suffix + '&Col*\*') })
    $consumers = @($collections | Where-Object { $_.Instance -like ('HID\' + $hid + $model + $suffix + '&Col02\*') })
    if ($parents.Count -ne 1 -or $voice.Count -ne 1 -or $consumers.Count -ne 1) {
        throw 'Expected exactly one present 011B HID service, ATVV sibling and COL02 for this address.'
    }
    $p = $parents[0]; $v = $voice[0]; $c = $consumers[0]
    if (!$p.Container -or [guid]$p.Container -eq [guid]::Empty -or $p.Parent -notlike ('BTHLE\Dev_' + $mac + '\*') -or
        $p.Parent -ne $v.Parent -or $p.Container -ne $v.Container -or $c.Parent -ne $p.Instance -or $c.Container -ne $p.Container) {
        throw 'The parent chain or physical device container does not match.'
    }
    foreach ($n in @($p,$v,$c)) {
        if ($n.Status -ne 'OK' -or $null -eq $n.Problem -or $n.Problem -ne 0) { throw 'Target device is not ready.' }
    }
    if ($p.HardwareIds -notcontains $hidId -or $v.HardwareIds -notcontains $micId -or
        $c.HardwareIds -notcontains $consumerId -or $c.HardwareIds -notcontains 'HID_DEVICE_UP:000C_U:0001') {
        throw 'Exact hardware or Consumer usage ID missing. No generic match allowed.'
    }
    [pscustomobject]@{ Hid=$p; Consumer=$c; Voice=$v; Collections=@($collections | Where-Object Parent -eq $p.Instance).Count }
}

function Resolve-ReportInventory($nodes,$mac) {
    $verified=Resolve-Consumer $nodes $mac
    $result=@()
    foreach ($col in 1..5) {
        $prefix='HID\'+$hid+$model+'_'+$mac+('&Col{0:D2}\' -f $col)
        $match=@($nodes | Where-Object { $_.Instance.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) })
        if ($match.Count -ne 1 -or $match[0].Parent -ne $verified.Hid.Instance -or
            $match[0].Container -ne $verified.Hid.Container -or $match[0].Status -ne 'OK' -or
            $null -eq $match[0].Problem -or $match[0].Problem -ne 0) { throw 'Missing, ambiguous or mismatched HID collection.' }
        $result+=$match[0].Instance
    }
    return $result
}

# Dot-sourced tests never inventory devices or invoke the compiler.
if ($MyInvocation.InvocationName -eq '.') { return }
if ($ObserveSelected -and !$CheckAddressPath) { throw '-ObserveSelected requires -CheckAddressPath.' }
if ($CheckAddressPath -and (!$Address -or $StopListening -or $InventoryOnly -or $ReportInventory -or $ListenSeconds -or $GameInputInventory -or $DirectInputInventory -or $DirectInputShared)) {
    throw '-CheckAddressPath requires -Address without other modes.'
}
if ($ReportInventory -and (!$Address -or $StopListening -or $InventoryOnly -or $ListenSeconds -or $GameInputInventory -or $DirectInputInventory -or $DirectInputShared)) {
    throw '-ReportInventory requires -Address without other modes.'
}
if ($DirectInputShared -and (!$Address -or $StopListening -or $InventoryOnly -or $ListenSeconds -or $GameInputInventory -or $DirectInputInventory)) {
    throw '-DirectInputShared requires -Address without other modes.'
}
if ($DirectInputInventory -and (!$Address -or $StopListening -or $InventoryOnly -or $ListenSeconds -or $GameInputInventory)) {
    throw '-DirectInputInventory requires -Address without other modes.'
}
if ($GameInputInventory -and (!$Address -or $StopListening -or $InventoryOnly -or $ListenSeconds)) {
    throw '-GameInputInventory requires -Address without other modes.'
}
if ($StopListening) {
    if ($Address -or $ListenSeconds -or $InventoryOnly) { throw 'Use -StopListening alone.' }
    $stop = $null
    if ([Threading.EventWaitHandle]::TryOpenExisting('Local\AlpsTvRemote011bStop', [ref]$stop)) {
        try { $null = $stop.Set() } finally { $stop.Dispose() }
        Write-Output 'Requested COL02 test stop.'
    } else { Write-Output 'No COL02 test pending.' }
    return
}
if ($ListenSeconds -and (!$Address -or $InventoryOnly)) { throw '-ListenSeconds requires -Address without -InventoryOnly.' }
if (!$Address -and $InventoryOnly) { throw '-InventoryOnly requires -Address.' }
$target = $null
if ($Address) {
    $nodes = @(Get-PnpDevice -PresentOnly | Where-Object {
        $_.InstanceId -like ('*' + $model + '_' + $Address + '*') -and
        ($_.InstanceId -like ('*' + $hid + '*') -or $_.InstanceId -like ('*' + $atvv + '*'))
    } | ForEach-Object { Get-NodeInfo $_ })
    $target = Resolve-Consumer $nodes $Address
    if ($ReportInventory) { $instances=@(Resolve-ReportInventory $nodes $Address) }
    Write-Output ('identity: 18D1:9450/011B; matched parents and container; HID collections=' + $target.Collections)
    foreach ($role in 'Hid','Consumer','Voice') {
        $n = $target.$role
        Write-Output ('{0}: {1}; PnP stack: {2}' -f $role, $n.Inf, ($n.Stack -join ', '))
    }
    if ($InventoryOnly) { return }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (!(Test-Path -LiteralPath $vswhere)) { throw 'MSVC Build Tools not found. Nothing will be installed.' }
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'MSVC x64 toolset not found.' }
$tools = Join-Path $vs 'Common7\Tools\VsDevCmd.bat'
if (!(Test-Path -LiteralPath $tools)) { throw 'VsDevCmd.bat is not available.' }
$parent = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
$leaf = 'alps-tvr-replay-' + [guid]::NewGuid().ToString('N')
$dir = Join-Path $parent $leaf
$null = New-Item -ItemType Directory -Path $dir
$savedInstance = $env:TVR_CONSUMER_INSTANCE
try {
    $build = New-Object Diagnostics.ProcessStartInfo
    $build.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $build.WorkingDirectory = $dir
    $build.UseShellExecute = $false
    $build.EnvironmentVariables['TVR_VS_TOOLS'] = $tools
    $build.EnvironmentVariables['TVR_CHECK_SRC'] = Join-Path $PSScriptRoot 'check-report.c'
    $build.EnvironmentVariables['VSCMD_SKIP_SENDTELEMETRY'] = '1'
    $build.EnvironmentVariables['VSCMD_START_DIR'] = $dir
    $build.Arguments = '/d /v:off /s /c "call "%TVR_VS_TOOLS%" -no_logo -arch=x64 -host_arch=x64 && cl.exe /nologo /W4 /WX /std:c11 /TC /Fe:check.exe "%TVR_CHECK_SRC%" /link hid.lib cfgmgr32.lib"'
    if ($CheckAddressPath) {
        $build.EnvironmentVariables['TVR_CHECK_SRC'] = Join-Path $PSScriptRoot 'address-check.cpp'
        $build.Arguments=$build.Arguments.Replace('/std:c11 /TC','/std:c++17 /EHsc /TP /bigobj').Replace('hid.lib cfgmgr32.lib','advapi32.lib tdh.lib windowsapp.lib')
    } elseif ($GameInputInventory -or $DirectInputInventory -or $DirectInputShared) {
        $build.EnvironmentVariables['TVR_CHECK_SRC'] = Join-Path $PSScriptRoot 'gameinput-inventory.cpp'
        $build.Arguments=$build.Arguments.Replace('/std:c11 /TC','/std:c++17 /EHsc /TP').Replace('cfgmgr32.lib','cfgmgr32.lib dxguid.lib')
    }
    $proc = [Diagnostics.Process]::Start($build)
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) { throw 'SDK replay build failed.' }
    $exe = Join-Path $dir 'check.exe'
    if ($target) {
        if ($ReportInventory) {
            foreach ($instance in $instances) {
                $env:TVR_CONSUMER_INSTANCE=$instance
                & $exe --report-ids
                if ($LASTEXITCODE -ne 0) { throw "Report inventory failed at gate $LASTEXITCODE." }
            }
            return
        }
        $env:TVR_CONSUMER_INSTANCE = $target.Consumer.Instance
        if ($CheckAddressPath) {
            if ($ObserveSelected) { & $exe --observe-selected } else { & $exe }
            if ($LASTEXITCODE -ne 0) { throw "Address-only check stopped at gate $LASTEXITCODE." }
            return
        }
        if ($GameInputInventory -or $DirectInputInventory -or $DirectInputShared) {
            $mode=if ($DirectInputShared) { '--shared' } elseif ($DirectInputInventory) { '--direct' } else { '--game' }
            $probe=Start-Process -FilePath $exe -ArgumentList $mode -WorkingDirectory $dir -PassThru -NoNewWindow
            if (!$probe.WaitForExit(10000)) { $probe.Kill(); $probe.WaitForExit(); throw 'Input inventory timeout.' }
            if ($probe.ExitCode -ne 0) { throw "Input inventory $mode stopped at gate $($probe.ExitCode)." }
            return
        } elseif ($ListenSeconds) { & $exe --listen $ListenSeconds }
        else { & $exe --descriptor }
    } else { & $exe }
    if ($LASTEXITCODE -ne 0) { throw "Report check failed at gate $LASTEXITCODE." }
} finally {
    $env:TVR_CONSUMER_INSTANCE = $savedInstance
    $actual = Get-Item -LiteralPath $dir -Force
    if ($actual.Parent.FullName.TrimEnd('\') -ne $parent.TrimEnd('\') -or $actual.Name -ne $leaf -or
        $actual.FullName -ne $dir -or $actual.LinkType) { throw 'Unexpected temporary directory; refusing cleanup.' }
    foreach ($file in Get-ChildItem -LiteralPath $dir -Force) {
        if ($file.DirectoryName -ne $dir -or $file.Name -notin 'check.exe','check-report.obj','gameinput-inventory.obj','address-check.obj' -or $file.LinkType) {
            throw 'Unexpected build artifact; refusing cleanup.'
        }
        Remove-Item -LiteralPath $file.FullName -Force
    }
    [IO.Directory]::Delete($actual.FullName, $false)
}
