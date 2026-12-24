/** Research only. Production no longer creates a trace session. The old
 * attach modes are for historical test environments, not the plugin. */
import { DAEMON_PS1 } from './win32-helper.js'
import { LAB_CS, LAB_BIND } from './driver/legacy-transport.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const [address, duration = '8', mode = 'keys'] = process.argv.slice(2)
if (process.platform !== 'win32' || !/^[0-9a-f]{12}$/i.test(address ?? '') || !/^\d+$/.test(duration) || +duration < 2 || +duration > 600 || !['keys', 'channels', 'selftest', 'filtered'].includes(mode)) {
  throw Error('Usage: node probe-402.mjs ADDRESS_WITHOUT_COLONS [2..600 seconds] [keys|channels|selftest|filtered]')
}
const source = DAEMON_PS1.replaceAll('\r\n', '\n')
const between = (a, b) => {
  const from = source.indexOf(a), to = source.indexOf(b, from + a.length)
  if (from < 0 || to < 0) throw Error('Daemon marker missing')
  return source.slice(from, to)
}
const cs = between('using System;\n', "\n}\n'@\n\nAdd-Type") + LAB_CS
const winrt = between('Add-Type -AssemblyName System.Runtime.WindowsRuntime', 'function Read-Battery')
const bind = LAB_BIND
const script = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$addr=$env:TVR_ADDRESS
$cs=@'
${cs}
    private static ulong EtwTraceHandle = 0UL;
    private const string EtwSessionName = "AlpsDshTvRemoteHci";
    static Thread listener;
    static EtwEventRecordCallback callback = Observe;
    static ulong owned;
    public static int Unexpected, Outgoing, Incoming, Hci;
    // Only the isolated trial uses this verdict. Count verified pairs, not
    // just four release values following unrelated or aborted presses.
    public sealed class DirectionCheck {
        private int stream, edges;
        private bool interrupted;
        public void Cancel() { interrupted = true; }
        public void Accept(int source, string edge, int usage) {
            if (source != 264 && source != 402) interrupted = true;
            if (stream == 0) stream = source;
            if (stream != source || edges >= 8 || usage != 66 + edges / 2 ||
                edge != ((edges & 1) == 0 ? "down" : "up")) interrupted = true;
            ++edges;
        }
        public string Verdict(bool verified, int pairs, bool headers) {
            if (!verified) return "unbound";
            if (!interrupted && edges == 8 && pairs == 4) return "four-directions";
            if (pairs > 0) return "other-pairs";
            if (interrupted || edges > 0) return "incomplete";
            return headers ? "headers-only" : "no-pairs";
        }
    }
    public static bool ChannelsOnly;
    // Only count notification headers for the proven connection. Never read
    // the value, even if one is available. Non-notification events (including
    // replies to HID snapshot reads) are not alternative button channels.
    static readonly int[] counts = new int[256];
    public static int KeyHeaders { get { return Volatile.Read(ref counts[43]); } }
    public static void PrintCounts() {
        for (int i=1; i<counts.Length; i++) {
            int n=Volatile.Read(ref counts[i]);
            if (n!=0) Console.WriteLine("ATT 0x{0:X4} notifications={1}",i,n);
        }
    }
    static void CountHeader(IntPtr ud, int size) {
        if (size < 19 || Marshal.ReadByte(ud,3)!=3 || Marshal.ReadInt32(ud,4)!=size-8) return;
        ushort flags=(ushort)Marshal.ReadInt16(ud,8);
        int conn=flags & 0xFFF;
        if (conn==0 || conn!=Verified402Handle || conn!=TargetBleConnHandle || !IsJieliRemote()) return;
        if ((flags & 0xD000)!=0 || Marshal.ReadInt16(ud,14)!=4) return;
        int op=Marshal.ReadByte(ud,16);
        if (op!=0x1B && op!=0x1D) return;
        int id=(ushort)Marshal.ReadInt16(ud,17);
        if (id>0 && id<counts.Length) Interlocked.Increment(ref counts[id]);
    }
    static void Observe(IntPtr record) {
        if (Stopping || record==IntPtr.Zero) return;
        if (owned!=0) {
            var meta=(ETW_EVENT_RECORD)Marshal.PtrToStructure(record,typeof(ETW_EVENT_RECORD));
            if (meta.EventHeader.ProviderId!=BthPortGuid) return;
            switch (meta.EventHeader.Id) {
                case 263: Interlocked.Increment(ref Outgoing); break;
                case 264: Interlocked.Increment(ref Incoming); break;
                case 402: Interlocked.Increment(ref Hci); break;
                default: Interlocked.Increment(ref Unexpected); return;
            }
        }
        if (ChannelsOnly) {
            var e=(ETW_EVENT_RECORD)Marshal.PtrToStructure(record,typeof(ETW_EVENT_RECORD));
            if (e.EventHeader.ProviderId!=BthPortGuid || e.UserData==IntPtr.Zero) return;
            if (e.EventHeader.Id==402 && e.EventHeader.Version==0 && e.UserDataLength>=8 && Marshal.ReadByte(e.UserData,3)==3) {
                CountHeader(e.UserData,e.UserDataLength);
                return;
            }
            if (e.EventHeader.Id==264) return;
        }
        OnEtwEventRecord(record);
    }
    public static void CheckCounts() {
        foreach (int stream in new int[]{264,402}) {
            for (int fault=0;fault<7;fault++) {
                var trial=new DirectionCheck();
                for(int i=66; i<=69; i++) {
                    if (i==67 && fault==1) trial.Cancel();
                    if (i==67 && fault==2) trial.Accept(stream,"down",65);
                    if (i!=67 || fault!=3) trial.Accept(stream,"down",i);
                    trial.Accept(i==67 && fault==4 ? 666-stream : stream,"up",i);
                }
                string verdict=trial.Verdict(fault!=5,fault==6 ? 3 : 4,false);
                if ((verdict=="four-directions") != (fault==0)) throw new Exception("invalid directional verdict");
            }
        }
        Console.WriteLine("Ordered directions and cancellation passed");
        TargetBleConnHandle=Verified402Handle=17;
        BleMac="000000000001";
        Col02Path="_dev_vid&0218d1_pid&9450_rev&011b_000000000001&col02#";
        var b=new byte[]{0,0,0,3,11,0,0,0,17,32,9,0,5,0,4,0,27,43,0};
        var p=Marshal.AllocHGlobal(b.Length);
        try {
            Marshal.Copy(b,0,p,b.Length); CountHeader(p,b.Length);
            Marshal.WriteByte(p,17,78); CountHeader(p,b.Length);
            Marshal.WriteByte(p,16,11); CountHeader(p,b.Length);
            foreach (int i in new int[]{3,4,8,9,14,16,18}) {
                Marshal.Copy(b,0,p,b.Length); Marshal.WriteByte(p,i,(byte)(b[i]+1)); CountHeader(p,b.Length);
            }
            Verified402Handle=0; Marshal.Copy(b,0,p,b.Length); CountHeader(p,b.Length);
            if (KeyHeaders!=1 || counts[78]!=1 || !OutQueue.IsEmpty) throw new Exception("channel isolation failed");
            Console.WriteLine("Channel isolation passed");
        } finally {Marshal.FreeHGlobal(p);}
    }
    static IntPtr name, log;
    public static void Listen(bool filtered) {
        ProbeOnly = true;
        string session = EtwSessionName;
        if (filtered) {
            session = "AlpsTvrCheck-" + Guid.NewGuid().ToString("N");
            IntPtr props = AllocTraceProps(512);
            try {
                ulong sh;
                uint status=StartTraceW(out sh,session,props);
                if (status!=0) throw new System.ComponentModel.Win32Exception((int)status);
                owned=sh;
                status=EnableRemoteEvents(sh);
                if (status!=0) throw new System.ComponentModel.Win32Exception((int)status);
            } finally { Marshal.FreeHGlobal(props); }
        }
        name = Marshal.StringToHGlobalUni(session);
        log = Marshal.AllocHGlobal(512);
        Marshal.Copy(new byte[512],0,log,512);
        Marshal.WriteIntPtr(log,8,name);
        Marshal.WriteInt32(log,28,0x10000100);
        Marshal.WriteIntPtr(log,424,Marshal.GetFunctionPointerForDelegate(callback));
        ulong th = OpenTraceW(log);
        if (th == 0 || th == ulong.MaxValue) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        EtwTraceHandle = th;
        listener = new Thread(()=>ProcessTrace(new ulong[]{th},1,IntPtr.Zero,IntPtr.Zero)) {IsBackground=true};
        listener.Start();
    }
    public static void StopListening() {
        Stopping = true;
        if (EtwTraceHandle!=0) CloseTrace(EtwTraceHandle);
        if (owned!=0) {
            IntPtr props=AllocTraceProps(512);
            try {
                uint status=ControlTraceW(owned,null,props,1);
                if (status!=0) throw new System.ComponentModel.Win32Exception((int)status);
            } finally { Marshal.FreeHGlobal(props); }
        }
        if (listener==null || listener.Join(3000)) { Marshal.FreeHGlobal(log); Marshal.FreeHGlobal(name); }
    }
}
'@
Add-Type -TypeDefinition $cs -Language CSharp
if ($env:TVR_MODE -eq 'selftest') { [TvRemoteNative]::CheckCounts(); return }
$pattern='HID\{00001812-*_DEV_VID&0218D1_PID&9450_REV&011B_'+$addr+'&COL02\*'
$node=@(Get-PnpDevice -Class HIDClass -Status OK -PresentOnly | Where-Object InstanceId -like $pattern)
if ($node.Count -ne 1) { throw 'Expected one matching remote' }
[TvRemoteNative]::ChannelsOnly=($env:TVR_MODE -eq 'channels')
${winrt}
function Emit-Json([string]$json) { Write-Output $json }
${bind}
[Windows.Devices.Bluetooth.BluetoothLEDevice, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.BluetoothCacheMode, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
$script:BleDev=Await-WinRt ([Windows.Devices.Bluetooth.BluetoothLEDevice]::FromBluetoothAddressAsync([Convert]::ToUInt64($addr,16))) ([Windows.Devices.Bluetooth.BluetoothLEDevice])
if (!$script:BleDev) {throw 'Remote not available'}
[TvRemoteNative]::Col02Path=$node[0].InstanceId.Replace('\','#')+'#'
[TvRemoteNative]::BleMac=$addr
if (!$script:BleDev.DeviceInformation.Pairing.IsPaired -or $script:BleDev.ConnectionStatus -ne 1 -or $script:BleDev.BluetoothAddress -ne [Convert]::ToUInt64($addr,16)) {throw 'Selected paired target must be connected'}
function Test-OnlyRemote {
  [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
  [Windows.Devices.Enumeration.DeviceInformationCollection,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
  [Windows.Devices.Enumeration.DeviceInformationKind,Windows.Devices.Enumeration,ContentType=WindowsRuntime]|Out-Null
  [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
  [Windows.Devices.Bluetooth.BluetoothConnectionStatus,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
  $connected=[Windows.Devices.Bluetooth.BluetoothConnectionStatus]::Connected
  $le=$false; $targets=0
  foreach ($selector in @([Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromConnectionStatus($connected),[Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromConnectionStatus($connected))) {
    $op=[Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector,[string[]]@('System.Devices.Aep.IsConnected'),[Windows.Devices.Enumeration.DeviceInformationKind]::AssociationEndpoint)
    $task=$asTaskGeneric.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection]).Invoke($null,@($op))
    if (!$task.Wait(2000)) {return $false}
    foreach ($one in $task.Result) {
      if (!$le -or !$one.Pairing.IsPaired -or !$one.Id.Replace(':','').EndsWith($addr,[StringComparison]::OrdinalIgnoreCase)) {return $false}
      $targets++
    }
    $le=$true
  }
  return $targets -eq 1 -and $script:BleDev.ConnectionStatus -eq 1
}
$filtered = $env:TVR_MODE -eq 'filtered'
if ($filtered -and !(Test-OnlyRemote)) {throw 'Remote must be the only Bluetooth connection'}
try {
  [TvRemoteNative]::Listen($filtered)
  Bind-RemoteButtons
  $svc=Await-WinRt ($script:BleDev.GetGattServicesForUuidAsync([Guid]'0000180f-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
  if($svc.Services.Count -gt 0) {
    $chars=Await-WinRt ($svc.Services[0].GetCharacteristicsForUuidAsync([Guid]'00002a19-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult])
    if($chars.Characteristics.Count -gt 0) {
      $result=Await-WinRt ($chars.Characteristics[0].ReadValueAsync([Windows.Devices.Bluetooth.BluetoothCacheMode]::Uncached)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult])
      Write-Output ('battery request status: '+$result.Status)
    }
  }
  $timer=[Diagnostics.Stopwatch]::StartNew()
  $releases=0; $headers=0; $lastChange=0; $lastGuard=0
  $sequence=[TvRemoteNative+DirectionCheck]::new()
  do {
    if ($filtered -and $timer.ElapsedMilliseconds - $lastGuard -ge 750) {
      if (!(Test-OnlyRemote)) { throw 'Bluetooth connection set changed. Test cancelled.' }
      $lastGuard=$timer.ElapsedMilliseconds
    }
    [TvRemoteNative]::ExpireRemotePress()
    $s=$null
    while ([TvRemoteNative]::OutQueue.TryDequeue([ref]$s)) {
      $ev=$s | ConvertFrom-Json
      if ($ev.channel -eq 'remote-402') { Write-Output ('Remote verified: '+$ev.ok) }
      if ($ev.type -eq 'remote-402-cancel' -or ($ev.channel -eq 'remote-402' -and !$ev.ok)) { $sequence.Cancel() }
      if ($ev.type -eq 'key' -and $ev.source -eq 'bth-402') {
        $sequence.Accept([int]$ev.stream,[string]$ev.edge,[int]$ev.usage)
        Write-Output ('stream={0} Consumer 0x{1:X4} {2}' -f $ev.stream,[int]$ev.usage,$ev.edge)
        if($ev.edge -eq 'up') { $releases++ }
      }
    }
    if($timer.Elapsed.TotalSeconds -gt 6 -and ![TvRemoteNative]::Verified402Handle) {break}
    if ([TvRemoteNative]::ChannelsOnly) {
      if ($headers -ne [TvRemoteNative]::KeyHeaders) { $headers=[TvRemoteNative]::KeyHeaders; $lastChange=$timer.ElapsedMilliseconds }
      if ($headers -ge 4 -and $timer.ElapsedMilliseconds-$lastChange -gt 3500) {break}
    }
    if($releases -ge 4) {break}
    Start-Sleep -Milliseconds 80
  } while ($timer.Elapsed.TotalSeconds -lt [int]$env:TVR_SECONDS)
  if ([TvRemoteNative]::ChannelsOnly) { [TvRemoteNative]::PrintCounts() }
  else { Write-Output ('verified={0} received402={1} short402={2} other402={3} keys402={4} releases={5} headers264={6} keys264={7} malformed402={8}' -f ([TvRemoteNative]::Verified402Handle -ne 0),[TvRemoteNative]::Remote402Packets,[TvRemoteNative]::Remote402Short,[TvRemoteNative]::Remote402Unknown,[TvRemoteNative]::Remote402Keys,$releases,[TvRemoteNative]::HeaderOnlyFrames,[TvRemoteNative]::Remote264Keys,[TvRemoteNative]::Remote402Malformed) }
  if ($filtered) {
    if (!(Test-OnlyRemote)) { throw 'Device changed before validation completed' }
    $verified=([TvRemoteNative]::Verified402Handle -ne 0)
    $headersSeen=([TvRemoteNative]::Remote402Short -gt 0 -or [TvRemoteNative]::HeaderOnlyFrames -gt 0)
    $verdict=$sequence.Verdict($verified,$releases,$headersSeen)
  }
} finally {
  [TvRemoteNative]::StopListening()
  if ($env:TVR_MODE -eq 'filtered') {
    Write-Output ('filtered: id263={0} id264={1} id402={2} unexpected={3}' -f [TvRemoteNative]::Outgoing,[TvRemoteNative]::Incoming,[TvRemoteNative]::Hci,[TvRemoteNative]::Unexpected)
    if ([TvRemoteNative]::Unexpected) { throw 'Unexpected BthPort event type in restricted session' }
  }
  if ($svc.Services.Count -gt 0) { try { $svc.Services[0].Dispose() } catch {} }
  # PowerShell 5.1 may not project IClosable; this isolated process exits now.
  try { $script:BleDev.Dispose() } catch {}
}
if ($filtered) { Write-Output ('result='+$verdict) }`
const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
  env: { ...process.env, TVR_ADDRESS: address.toUpperCase(), TVR_SECONDS: duration, TVR_MODE: mode },
  stdio: ['pipe','inherit','inherit'], timeout: 35000 + 1000 * Number(duration),
})
const done = once(child, 'close')
child.stdin.end(script)
const [status] = await done
process.exitCode = status ?? 1
