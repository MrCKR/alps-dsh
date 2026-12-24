import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { normalizeSettings } from './contract.js'
import { createGestureTracker, resolveButtonId } from './hid-map.js'
import { DAEMON_PS1 } from './win32-helper.js'
import { LAB_CS } from './driver/legacy-transport.mjs'

test('production receiver has no global policy changes, no legacy probe and no activation before explicit device opt-in', () => {
  assert.doesNotMatch(DAEMON_PS1, /EtwLogSensitiveData|MaxEtwBytes|EtwDropLargeEvents|New-ItemProperty|Set-ItemProperty|RegSetValue|BthPort\\Parameters|GetInputReportCode|Bind-RemoteButtons|WakeSelectedReader|ConsumerHint|Verified402Handle|\/restart-device|\/disable-device/i)
  assert.match(DAEMON_PS1,/new short\[\]\{1,2,263,402\}/)
  assert.match(DAEMON_PS1,/Field="Data_Length",Op=0,Value="31".*Field="SentStatus",Op=0,Value="1"/)
  assert.equal(DAEMON_PS1.match(/return EnableTraceEx2\(/g)?.length,1)
  assert.match(DAEMON_PS1,/if\(status!=0\) return status==5\?"denied":"unavailable"/)
  assert.match(DAEMON_PS1,/if\(owns\)[\s\S]*ControlTraceW\(session,IntPtr.Zero,props,1\)/)
  assert.doesNotMatch(DAEMON_PS1,/ControlTraceW\(0|ReceiverC\]::SetEnabled\(\$true|ReceiverC\.SetEnabled\(true/)
  const raw = DAEMON_PS1.slice(DAEMON_PS1.indexOf('private static void HandleRawInput'), DAEMON_PS1.indexOf('private static bool HasNonZeroPayload'))
  assert.match(raw, /GetRawInputData\(lParam, 0x10000005[\s\S]+MatchesTargetDevice\(dev.DeviceNameLower\)[\s\S]+GetRawInputData\(lParam,0x10000003/)
  assert.equal(raw.match(/0x10000003/g)?.length, 1)
})

test('production Mode C decodes only tagged 011B notifications, fences loss and sleep; no trace created', { skip: process.platform !== 'win32' }, () => {
  const fixture = String.raw`
        private static void Feed(byte[] bytes,int lease,short eventId=402) {
            IntPtr p=Marshal.AllocHGlobal(bytes.Length);
            IntPtr rec=Marshal.AllocHGlobal(112);
            try {
                Marshal.Copy(bytes,0,p,bytes.Length);
                if(lease!=revision) { Decode(p,bytes.Length,lease,Stopwatch.GetTimestamp());return; }
                Marshal.Copy(new byte[112],0,rec,112);
                Marshal.WriteInt64(rec,16,Stopwatch.GetTimestamp());
                Marshal.Copy(Provider.ToByteArray(),0,IntPtr.Add(rec,24),16);
                Marshal.WriteInt16(rec,40,eventId);
                Marshal.WriteInt16(rec,86,(short)bytes.Length);
                Marshal.WriteIntPtr(rec,96,p);
                Receive(rec);
            } finally { Marshal.FreeHGlobal(rec);Marshal.FreeHGlobal(p); }
        }
        private static int CountEvents(string kind) {
            string text;int found=0;
            while(OutQueue.TryDequeue(out text)) {
                if(text.Contains("rawHex") || text.Contains(BleMac)) throw new Exception("hardware identifier or packet forwarded");
                if(text.Contains(kind)) ++found;
            }
            return found;
        }
        public static void Replay() {
            ProbeOnly=true;BleMac="000000000001";TargetRevision="011B";
            Col02Path=@"\\?\hid#{00001812-0000-1000-8000-00805f9b34fb}_dev_vid&0218d1_pid&9450_rev&011b_000000000001&col02#test";
            BleOnline=true;
            if(RequestMarker()!=Guid.Empty)throw new Exception("off by default");
            enabled=listening=true;
            string markerId=RequestMarker().ToString("N");
            var request=new byte[]{0,0,0,4,31,0,0,0,17,32,27,0,23,0,4,0,6,1,0,255,255,0,40,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0};
            var packet=new byte[]{0,0,0,3,13,0,0,0,17,32,9,0,5,0,4,0,27,43,0,66,0};
            Feed(request,revision);Feed(packet,revision);
            if(Bound || Downs!=0)throw new Exception("untagged link accepted");
            for(int i=0;i<16;i++)request[23+i]=Convert.ToByte(markerId.Substring(30-i*2,2),16);
            Feed(request,revision);
            if(!Bound || handle!=17 || Matched402!=1)throw new Exception("marker rejected");
            foreach(int field in new int[]{3,4,8,9,14,16,17}) {var bad=(byte[])packet.Clone();bad[field]++;Feed(bad,revision);}
            if(Downs!=0 || CountEvents("\"type\":\"key\"")!=0)throw new Exception("foreign input");
            foreach(int code in new int[]{66,67,68,69,65,548,547,226,233,234,119,120,414,393}) {
                packet[19]=(byte)code;packet[20]=(byte)(code>>8);Feed(packet,revision);Feed(packet,revision);
                if(CountEvents("\"down\"")!=1) throw new Exception("down");
                packet[19]=packet[20]=0; Feed(packet,revision);Feed(packet,revision);
                if(CountEvents("\"up\"")!=1)throw new Exception("up");
            }
            packet[19]=65;Feed(packet,revision);CountEvents("down");
            var header=new byte[19];Array.Copy(packet,header,19);header[4]=11;Feed(header,revision);
            if(held!=0 || Short!=1 || CountEvents("remote-402-cancel")!=1)throw new Exception("header kept OK");
            packet[19]=0;Feed(packet,revision);
            if(CountEvents("\"up\"")!=0)throw new Exception("invented release");
            int old=revision;Invalidate();Feed(request,old);packet[19]=66;Feed(packet,old);
            if(Bound || CountEvents("\"down\"")!=0)throw new Exception("stale connection accepted");
            var wrapped=new byte[48];wrapped[0]=1;wrapped[15]=31;
            Array.Copy(request,8,wrapped,17,31);
            var first=RequestMarker();
            Feed(wrapped,revision,263);
            if(Bound)throw new Exception("replayed 263 marker accepted");
            issued-=6*Stopwatch.Frequency;Tick();
            if(lastState!="unbound")throw new Exception("missed binding timeout");
            issued-=3*Stopwatch.Frequency;var retry=RequestMarker();
            if(retry==Guid.Empty || lastState!="unbound")throw new Exception("retry hid binding timeout");
            QueryFailed(first);
            if(QueryFailures!=0) throw new Exception("old failed request changed state");
            QueryFailed(retry);
            if(lastState!="queryFailed" || QueryFailures!=1)throw new Exception("failed query not reported");
            issued-=9*Stopwatch.Frequency;Tick();retry=RequestMarker();
            issued-=6*Stopwatch.Frequency;Tick();
            if(lastState!="unbound")throw new Exception("previous failed request masked new timeout");
            issued-=3*Stopwatch.Frequency;retry=RequestMarker();
            markerId=retry.ToString("N");
            for(int i=0;i<16;i++)wrapped[32+i]=Convert.ToByte(markerId.Substring(30-i*2,2),16);
            wrapped[0]=0;Feed(wrapped,revision,263);wrapped[0]=1;
            wrapped[15]=30;Feed(wrapped,revision,263);wrapped[15]=31;
            Feed(wrapped,revision,264);
            if(Bound)throw new Exception("non-outbound or incorrect wrapper accepted");
            Feed(wrapped,revision,263);
            if(!Bound || handle!=17 || Matched263!=1 || Matched402!=1 || CountEvents("\"type\":\"key\"")!=0)throw new Exception("263 scope");
            Feed(packet,revision,263);
            if(CountEvents("\"type\":\"key\"")!=0)throw new Exception("263 generated a key");
            Feed(packet,revision);packet[19]=0;Feed(packet,revision);
            if(CountEvents("\"type\":\"key\"")!=2)throw new Exception("263 marker to 402 input failed");
            listening=enabled=false;
            Console.WriteLine("selected receiver: 14 paired, no foreign input, no phantom release");
        }
  `
  const cs = DAEMON_PS1.split("$csharp = @'\n")[1].split("\n'@\n")[0].replace('private static void Run() {', fixture + '\n        private static void Run() {')
  const r = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop';Add-Type -TypeDefinition ([Console]::In.ReadToEnd()) -Language CSharp;[TvRemoteNative+ReceiverC]::Replay()"],
    {input:cs,encoding:'utf8',windowsHide:true,timeout:12000})
  assert.equal(r.status,0,r.stderr)
  assert.match(r.stdout,/14 paired/)
})

test('standalone shipping C# compiles without the research module and stops without opening any device', { skip: process.platform !== 'win32' }, () => {
  const code = String.raw`$ErrorActionPreference='Stop'; $text=[Console]::In.ReadToEnd(); $tokens=$null; $errors=$null
$root=[System.Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)
if($errors.Count){ throw $errors[0] }
$cs=$root.Find({param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$csharp'},$true).Right.Expression.Value
Add-Type -TypeDefinition $cs -Language CSharp
[TvRemoteNative]::Stop()
if(![TvRemoteNative]::Stopping -or [TvRemoteNative]::DirectReady){throw 'incorrect stop state'}
Write-Output 'production-only compiled'`
  const result = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',code], { input: DAEMON_PS1, encoding: 'utf8', timeout: 14000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /production-only compiled/)
})

// No device is opened in normal test runs. An explicit address can additionally
// validate synthetic reports with the paired remote's real Windows descriptor.
test('PowerShell 5.1 daemon parses, compiles, normalizes short reports and ignores stale bytes', { skip: process.platform !== 'win32' }, async () => {
  const body = DAEMON_PS1.replaceAll('\r\n', '\n').replace("\n}\n'@\n\nAdd-Type", LAB_CS + "\n}\n'@\n\nAdd-Type")
  assert.doesNotMatch(body, /`|\$\{/)
  assert.doesNotMatch(body, /AcceptAnyBle|HidUsage07ToVKey|struct RAWKEYBOARD|EmitMouseButtonFlags|ControlTraceW\(0UL, EtwSessionName/)
  const code = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$s=[Console]::In.ReadToEnd()
$t=$null; $e=$null
$a=[System.Management.Automation.Language.Parser]::ParseInput($s,[ref]$t,[ref]$e)
if($e.Count){throw $e[0]}
$func=$a.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-NotifyResult'},$true)
. ([scriptblock]::Create($func.Extent.Text))
$results=@(Get-NotifyResult $null; Get-NotifyResult 0; Get-NotifyResult 1; Get-NotifyResult 2; Get-NotifyResult 3; Get-NotifyResult 9)
if (($results -join ',') -ne 'unknown,enabled,unreachable,protocol-error,denied,unknown') { throw 'Incorrect vendor subscription status' }
$cs=$a.Find({param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$csharp'},$true).Right.Expression.Value
$test=@'
private static void DeliverTest402(byte[] data) {
    var mem=Marshal.AllocHGlobal(data.Length);
    try { Marshal.Copy(data,0,mem,data.Length); ReadRemote402(mem,data.Length); }
    finally { Marshal.FreeHGlobal(mem); }
}
private static void DeliverTest264(byte[] packet) {
    int len=packet.Length-8;
    var mem=Marshal.AllocHGlobal(len);
    try { Marshal.Copy(packet,8,mem,len); ReadRemoteNotification(mem,len,264); }
    finally { Marshal.FreeHGlobal(mem); }
}
private static void DeliverRecord(ushort id, byte version, byte[] payload) {
    var record = new ETW_EVENT_RECORD();
    record.EventHeader.ProviderId = BthPortGuid;
    record.EventHeader.Id = id;
    record.EventHeader.Version = version;
    record.UserDataLength = (ushort)payload.Length;
    var ptr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ETW_EVENT_RECORD)));
    record.UserData = Marshal.AllocHGlobal(payload.Length);
    try {
        Marshal.Copy(payload,0,record.UserData,payload.Length);
        Marshal.StructureToPtr(record,ptr,false);
        OnEtwEventRecord(ptr);
    } finally {Marshal.FreeHGlobal(record.UserData);Marshal.FreeHGlobal(ptr);}
}
private static void TestScopedEvents() {
    if (IntPtr.Size == 8 && (Marshal.SizeOf(typeof(TraceParameters)) != 48 || Marshal.SizeOf(typeof(FilterDescriptor))!=16))
        throw new Exception("Windows SDK event filter layout");
    // Actual 264 v0 wrapper has 17 bytes of metadata followed by a single ACL frame.
    var packet = new byte[30];
    packet[15]=13;
    Array.Copy(new byte[]{17,32,9,0,5,0,4,0,27,43,0,66,0},0,packet,17,13);
    ProbeOnly=false;
    TargetBleConnHandle=17; Verified402Handle=0;
    DeliverRecord(264,0,packet);
    Verified402Handle=17;
    DeliverRecord(264,1,packet);
    packet[17]=18; DeliverRecord(264,0,packet); packet[17]=17;
    foreach(byte attribute in new byte[]{0x27,0x32,0x4E,0x54,0x57,0x63}) {
        packet[26]=attribute;
        DeliverRecord(264,0,packet);
    }
    packet[26]=43;
    packet[15]=12; DeliverRecord(264,0,packet); packet[15]=13;
    if (!OutQueue.IsEmpty || RemoteStream!=0) throw new Exception("wrong source or unexpected payload retained");
    ProbeOnly=true;
    var header=new byte[28];Array.Copy(packet,header,28);header[15]=11;
    long initial=HeaderOnlyFrames;
    DeliverRecord(264,0,header);
    if (HeaderOnlyFrames!=initial+1 || !OutQueue.IsEmpty || RemoteStream!=0) throw new Exception("header claimed as key");
    DeliverRecord(264,0,packet);
    packet[28]=0; DeliverRecord(264,0,packet);
    string line;
    if (!OutQueue.TryDequeue(out line) || !line.Contains("\"down\"") || !line.Contains("\"stream\":264") ||
        !OutQueue.TryDequeue(out line) || !line.Contains("\"up\"") || !OutQueue.IsEmpty)
        throw new Exception("scoped 264 probe mismatch");
    TargetBleConnHandle=Verified402Handle=0; RemoteStream=0;
    Console.WriteLine("Scoped ETW: 264/402 isolation, 011B consumer only");
}
private static void Test402() {
    ProbeOnly=true;
    BleMac="000000000001";
    Col02Path="_dev_vid&0218d1_pid&9450_rev&011b_000000000001&col02#";
    var packet=new byte[]{0,0,0,3,13,0,0,0,17,32,9,0,5,0,4,0,27,43,0,66,0};
    DeliverTest402(packet);
    if (Remote402Packets!=0) throw new Exception("unbound packet accepted");
    var marker=BeginRemoteProbe().ToString("N");
    var request=new byte[]{0,0,0,4,31,0,0,0,17,32,27,0,23,0,4,0,6,1,0,255,255,0,40,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0};
    DeliverTest402(request);
    if (Verified402Handle!=0) throw new Exception("foreign UUID");
    for(int i=0;i<16;i++) request[23+i]=Convert.ToByte(marker.Substring(30-i*2,2),16);
    DeliverTest402(request);
    if (Verified402Handle!=17) throw new Exception("probe did not bind");
    string item;
    while(OutQueue.TryDequeue(out item)) {}
    foreach(int field in new int[]{3,4,8,9,14,16,17}) {
        var bad=(byte[])packet.Clone(); bad[field]++;
        DeliverTest402(bad);
    }
    if(Remote402Keys!=0) throw new Exception("accepted wrong connection, direction, length, CID or attribute");
    // Measured BlueZ 011B Report 2 values, in physical test order. Only the
    // Windows event envelope is synthetic. 89 00 is an extra compatibility case.
    string[] values={"42-00","43-00","44-00","45-00","41-00","24-02","23-02","E2-00","E9-00","EA-00","77-00","78-00","9E-01","89-01","89-00"};
    int[] expected={66,67,68,69,65,548,547,226,233,234,119,120,414,393,137};
    for(int i=0;i<values.Length;i++) {
        int code=expected[i];
        string[] parts=values[i].Split('-');
        packet[19]=Convert.ToByte(parts[0],16); packet[20]=Convert.ToByte(parts[1],16);
        DeliverTest402(packet); DeliverTest402(packet);
        packet[19]=packet[20]=0;
        DeliverTest402(packet); DeliverTest402(packet);
        if(!OutQueue.TryDequeue(out item) || !item.Contains("\"down\"") || !item.Contains("\"usage\":"+code+",")) throw new Exception("bad down "+code);
        if(!OutQueue.TryDequeue(out item) || !item.Contains("\"up\"") || !OutQueue.IsEmpty) throw new Exception("bad up "+code);
    }
    var shortPacket=new byte[19]; Array.Copy(packet,shortPacket,19); shortPacket[4]=11;
    packet[19]=65; DeliverTest402(packet); DeliverTest402(shortPacket);
    if(Remote402Short!=1 || Held402Usage!=0) throw new Exception("truncation");
    packet[19]=255; DeliverTest402(packet);
    if(Remote402Unknown!=1) throw new Exception("unknown usage");
    var three=new byte[22]; Array.Copy(packet,three,21);
    three[4]=14; three[10]=10; three[12]=6; three[19]=2;
    packet[19]=65; DeliverTest402(packet);
    DeliverTest402(three); // 02 00 00 is usage 2, NOT a release.
    three[20]=65; DeliverTest402(three);
    if(Remote402Unknown!=3 || Held402Usage!=0) throw new Exception("guessed ID prefix");
    var broken=(byte[])packet.Clone(); broken[10]=8;
    DeliverTest402(broken);
    if(Remote402Malformed!=1 || Remote402Short!=1) throw new Exception("bad length classification");
    DeliverTest264(packet);
    if(Remote264Keys!=0) throw new Exception("mixed sources on one connection");
    packet[19]=67; DeliverTest402(packet);
    DeliverTest402(new byte[]{0,0,0,2,6,0,0,0,5,4,0,17,0,19});
    if(Verified402Handle!=0 || Held402Usage!=0) throw new Exception("disconnect");
    while(OutQueue.TryDequeue(out item)) if(item.Contains("\"up\"")) throw new Exception("phantom release");
    if(RemoteStream!=0) throw new Exception("sticky source after disconnect");
    TargetBleConnHandle=Verified402Handle=17;
    DeliverTest402(shortPacket); DeliverTest264(shortPacket);
    if(RemoteStream!=0 || Held402Usage!=0) throw new Exception("header selected stream");
    three[19]=66; three[20]=0; DeliverTest264(three);
    if(Remote264Keys!=1 || RemoteStream!=264 || Held402Usage!=66) throw new Exception("264 missing");
    packet[19]=0; DeliverTest402(packet); DeliverTest402(shortPacket);
    if(Held402Usage!=66) throw new Exception("402 cancelled a different stream");
    DeliverTest264(packet);
    if(Held402Usage!=0 || !OutQueue.TryDequeue(out item) || !item.Contains("\"down\"") || !item.Contains("\"stream\":264") ||
        !OutQueue.TryDequeue(out item) || !item.Contains("\"up\"") || !OutQueue.IsEmpty) throw new Exception("264 edge mismatch");
    TargetBleConnHandle=Verified402Handle=0; RemoteStream=0;
}
private static void Test011bLayout() {
    BleMac="000000000001";
    string id="{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&0218D1_PID&9450_REV&011B_000000000001&Col02#";
    TargetRevision="011B";
    string path=@"\\?\HID#"+id+"instance";
    if (!MatchesTargetDevice(path) || !MatchesTargetDevice(path.Replace("Col02","Col05")) ||
        MatchesTargetDevice(path.Replace(BleMac,"000000000002")) || MatchesTargetDevice(path.Replace("011B","0110")) ||
        MatchesTargetDevice(path.Replace("Col02","Col01")) || MatchesTargetDevice(path.Replace("Col02","Col03")) ||
        MatchesTargetDevice(path.Replace("00001812","0000180F")) || MatchesTargetDevice(id))
        throw new Exception("raw HID source escaped selected remote");
    if (!Is011bConsumer(id) || Is011bConsumer(id.Replace("011B","0110")) ||
        Is011bConsumer(id.Replace("Col02","Col01")) || Is011bConsumer(id.Replace(BleMac,"000000000002")))
        throw new Exception("Wrong Report 2 device scope");
    if (NormalizeConsumerReport(new byte[]{2,0},2,4)!=null || Valid011bReport(new byte[]{2,0,0}) ||
        Valid011bReport(new byte[]{1,0,0,0}) || Valid011bReport(new byte[]{2,0,0,11}) ||
        Valid011bReport(new byte[]{2,0x9d,2,0}) || !Valid011bReport(new byte[]{2,0x9c,2,10}))
        throw new Exception("Invalid selector bounds");
    for(byte i=1;i<=10;i++) {
        var values=new HashSet<uint>();
        DecodeCol02Fallback(new byte[]{2,0,0,i},4,values,true);
        if(!values.SetEquals(new uint[]{0x90000u+i})) throw new Exception("Button selector decoded as bitmap");
    }
    var legacy=new HashSet<uint>();
    DecodeCol02Fallback(new byte[]{2,0,0,3},4,legacy);
    if(!legacy.SetEquals(new uint[]{0x90001u,0x90002u})) throw new Exception("Other layouts changed");
    var both=new HashSet<uint>();
    DecodeCol02Fallback(new byte[]{2,0x24,2,3},4,both,true);
    if(!both.SetEquals(new uint[]{0xC0224u,0x90003u})) throw new Exception("Selectors interfere");
    Console.WriteLine("011B selector layout: 10/10, scope and invalid lengths passed");
}
public static void TestDirect(string path,string address) {
    ProbeOnly=true;
    BleMac=address;TargetRevision="011B";Col02Path=path;
    if (!MatchesTargetDevice(path) || !Is011bConsumer(path)) throw new Exception("mismatched path");
    string line;
    while(OutQueue.TryDequeue(out line)) {}
    bool ok=false;
    var reader=new Thread(delegate(){ok=RunDirectSession(path,Volatile.Read(ref directEpoch),1500);});
    reader.IsBackground=true;
    reader.Start();
    if(!reader.Join(5000) || !ok) throw new Exception("DirectInput path, layout, acquisition or read failed");
    int ready=0,closed=0,downs=0,ups=0;
    while(OutQueue.TryDequeue(out line)) {
        if(line.Contains("\"ok\":true")) ready++;
        if(line.Contains("\"ok\":false")) closed++;
        if(line.Contains("\"down\"")) downs++;
        if(line.Contains("\"up\"")) ups++;
    }
    if(ready!=1 || closed!=1 || DirectReady || DirectAcquires!=1 || DirectErrors!=0) throw new Exception("DirectInput status lifecycle mismatch");
    Console.WriteLine("plugin DirectInput: 14/14 format roundtrip, acquired={0} closed={1} down={2} up={3}",ready,closed,downs,ups);
}
private static void TestDirectState() {
    IntPtr state=Marshal.AllocHGlobal(16);
    string line;
    while (OutQueue.TryDequeue(out line)) {}
    try {
        var sample=new DirectSample();
        for(int mask=0;mask<(1<<14);mask++) {
            for(int i=0;i<14;i++) Marshal.WriteByte(state,i,(byte)((mask&(1<<i))==0?0:128));
            int expected=mask==0 ? 0 : mask==1 ? 66 : mask==2 ? 67 : mask==4 ? 68 : mask==8 ? 69 : -1;
            if (StateDirection(state)!=expected) throw new Exception("immediate state leaked a non-direction or ambiguous input");
        }
        Marshal.Copy(new byte[16],0,state,16);
        Marshal.WriteByte(state,0,1);
        if(StateDirection(state)!=-1) throw new Exception("unexpected immediate button value");
        sample.Update(0);sample.Update(65);sample.Update(-1);sample.Update(66);sample.Cancel();
        if(!OutQueue.IsEmpty) throw new Exception("cancelled sample leaked a key");
        sample.Update(67);sample.Update(0);
        if(!OutQueue.TryDequeue(out line) || !line.Contains("\"hid-poll\"") || !line.Contains("\"down\"") || !line.Contains("\"usage\":67,") ||
           !OutQueue.TryDequeue(out line) || !line.Contains("\"up\"") || !OutQueue.IsEmpty) throw new Exception("sample pair mismatch");
        sample.Update(69);sample.since-=Stopwatch.Frequency;sample.Update(69);sample.Update(-1);
        if(!OutQueue.TryDequeue(out line) || !line.Contains("\"down\"") || !OutQueue.TryDequeue(out line) ||
           !line.Contains("snapshot-cancel") || !OutQueue.IsEmpty) throw new Exception("invalid state committed a release");
        if(new DirectFocus().AllowsState() || !OutQueue.IsEmpty) throw new Exception("sample allowed with no BLE lease");
        Console.WriteLine("DirectInput immediate: 16384 states, direction-only and cancellation passed");
    } finally { Marshal.FreeHGlobal(state); }
}
private static void TestSubscriptionLifetime() {
    string line;
    while(OutQueue.TryDequeue(out line)) {}
    SetBleConnection(true,true);
    int before=BeginSubscriptions();
    if(before<0 || !LiveSubscription(before) || ConsumeBleReinit()) throw new Exception("bad initial ATVV lease");
    SetBleConnection(false,false);
    if(LiveSubscription(before) || BeginSubscriptions()!=-1 || ConsumeBleReinit()) throw new Exception("retained previous ATVV lease");
    SetBleConnection(true,false); SetBleConnection(true,false);
    if(!ConsumeBleReinit() || ConsumeBleReinit()) throw new Exception("duplicate or missing BLE wake");
    int after=BeginSubscriptions();
    if(!LiveSubscription(after) || LiveSubscription(before) || before==after) throw new Exception("stale notification lease revived");
    while(OutQueue.TryDequeue(out line)) {}
    PublishHandshake(before,true);
    if(!OutQueue.IsEmpty) throw new Exception("stale ATVV status emitted");
    PublishHandshake(after,false);
    if(!OutQueue.TryDequeue(out line) || !line.Contains("\"atvv\"") || !line.Contains("\"ok\":false")) throw new Exception("missing renewal state");
    Console.WriteLine("Wake: old callbacks fenced and only one renewal per connection");
}
private static void TestDirectEdges() {
    var edges=new DirectEdges();
    string line;
    while(OutQueue.TryDequeue(out line)) {}
    if(edges.Accept(14,128,12,true) || edges.Accept(-1,0,12,true) || edges.Accept(0,1,12,true)) throw new Exception("invalid DI event accepted");
    if(!edges.Accept(0,0,12,true) || !OutQueue.IsEmpty) throw new Exception("orphan DI release");
    int[] measured={66,67,68,69,65,548,547,226,233,234,119,120,414,393};
    for(int j=0;j<measured.Length;j++) {
        if(!edges.Accept(j,128,13,true) || !edges.Accept(j,128,14,true) || !edges.Accept(j,0,15,true)) throw new Exception("DI transition");
        if(!OutQueue.TryDequeue(out line) || !line.Contains("\"down\"") || !line.Contains("\"usage\":"+measured[j]+",") || !line.Contains("\"direct-input\"")) throw new Exception("bad DI down");
        if(!OutQueue.TryDequeue(out line) || !line.Contains("\"up\"") || !OutQueue.IsEmpty) throw new Exception("bad DI up");
    }
    if(!edges.Accept(4,128,25,true) || edges.Accept(5,0,26,true) || edges.Accept(3,128,27,true)) throw new Exception("DI mixed press");
    while(OutQueue.TryDequeue(out line)) if(line.Contains("\"up\"")) throw new Exception("phantom OK release");
}
public static void TestOnly(string path) {
    if (DesktopWindowScore(100,90,true,"DSH NEXT",null)!=90 ||
        DesktopWindowScore(100,100,true,"dsh",null)!=100 ||
        DesktopWindowScore(100,90,true,"electron","DeepSeek Harness")==0 ||
        DesktopWindowScore(100,80,true,"explorer","DSH NEXT")!=0 ||
        DesktopWindowScore(100,81,true,"WindowsTerminal","DSH")!=0 ||
        DesktopWindowScore(100,82,true,"other-dsh","DSH")!=0 ||
        DesktopWindowScore(100,83,false,"electron","DSH NEXT")!=0 ||
        DesktopWindowScore(100,84,false,"DSH NEXT","DSH NEXT")!=0 ||
        DesktopWindowScore(100,85,true,"electron","unrelated")!=0)
        throw new Exception("Desktop host foreground isolation failed");
    Test402();
    TestScopedEvents();
    Test011bLayout();
    TestDirectEdges();
    TestDirectState();
    TestSubscriptionLifetime();
    foreach (int n in new int[]{0,1,2,5}) {
        if (CompleteSnapshot(new byte[]{2,0,0,0},n)!=null || CompleteSnapshot(new byte[]{2,65,0,0},n)!=null)
            throw new Exception("short or oversized snapshot changed key state");
    }
    if (CompleteSnapshot(new byte[]{2,254,255,255},4)!=null || CompleteSnapshot(new byte[]{2,65,0,3},4)!=null ||
        CompleteSnapshot(new byte[]{1,66,0,0},4)!=null || CompleteSnapshot(new byte[]{2,0,0,0},4)==null ||
        CompleteSnapshot(new byte[]{2,0,0,255},3)[3]!=0 || CompleteSnapshot(new byte[]{2,66,0,255},3)[1]!=66)
        throw new Exception("snapshot boundary mismatch");
    var padded = NormalizeConsumerReport(new byte[]{2,66,0,255},3,4);
    if (padded[1]!=66 || padded[3]!=0 || NormalizeConsumerReport(padded,2,4)!=null) throw new Exception("bad padding");
    if (string.IsNullOrEmpty(path)) return;
    var h = CreateFile(path,0x80000000u,3,IntPtr.Zero,3,0,IntPtr.Zero);
    IntPtr pp;
    if (h==new IntPtr(-1) || !HidD_GetPreparsedData(h,out pp)) throw new Exception("open");
    try {
        foreach(byte usage in new byte[]{0,65,66,67,68,69}) {
            var report=NormalizeConsumerReport(new byte[]{2,usage,0,255},3,4);
            var pressed = new HashSet<uint>();
            bool a=CollectUsages(12,pp,report,4,pressed);
            bool b=CollectUsages(9,pp,report,4,pressed);
            Console.WriteLine("synthetic usage={0} consumer={1} buttons={2} parsed={3}",usage,a,b,pressed.Count);
            if(!a||!b||(usage==0 ? pressed.Count!=0 : !pressed.Contains(0xC0000u+usage))) throw new Exception("usage mismatch");
        }
        byte[] buf; int size;
        if(!ReadConsumerSnapshot(h,out buf,out size)) throw new Exception("snapshot failed");
        Console.WriteLine("live snapshot: received={0} usable={1} payloadUntouched={2}",size,CompleteSnapshot(buf,size)!=null,
          buf[1]==254 && buf[2]==255 && buf[3]==255);
    } finally {HidD_FreePreparsedData(pp);CloseHandle(h);}
}
'@
Add-Type -TypeDefinition $cs.Insert($cs.LastIndexOf('}'),$test) -Language CSharp
$func=$a.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Find-ColPath'},$true)
. ([scriptblock]::Create($func.Extent.Text))
& {
  $script:SelectedAddress='001122334455'; $script:SelectedRevision='011B'
  $base='HID\{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&0218D1_PID&9450_REV&011B_001122334455&Col02\A'
  $rows=@($base.Replace('001122334455','001122334456'),$base.Replace('011B','0110'),$base.Replace('Col02','Col01'),$base)
  function Get-PnpDevice { foreach ($row in $rows) { [pscustomobject]@{InstanceId=$row} } }
  $bound=Find-ColPath '18d1' '9450' 'COL02'
  if (!$bound.Contains('001122334455&col02#a#')) {throw 'wrong selected path'}
  $rows+=$base.Replace('\A','\B')
  if (Find-ColPath '18d1' '9450' 'COL02') {throw 'duplicate path accepted'}
  $script:SelectedAddress=''
  if (Find-ColPath '18d1' '9450' 'COL02') {throw 'empty selection accepted'}
}
$path=''
if ($env:TVR_TEST_ADDRESS) {
  if ($env:TVR_TEST_ADDRESS -notmatch '^[0-9A-F]{12}$') {throw 'invalid test address'}
  $pattern='HID\{00001812-*_DEV_VID&0218D1_PID&9450_REV&011B_'+$env:TVR_TEST_ADDRESS+'&COL02\*'
  $node=@(Get-PnpDevice -Class HIDClass -Status OK -PresentOnly | Where-Object InstanceId -like $pattern)
  if($node.Count -ne 1) {throw 'remote not found'}
  $path='\\?\'+$node[0].InstanceId.Replace('\','#').ToLowerInvariant()+'#{4d1e55b2-f16f-11cf-88cb-001111000030}'
  $script:SelectedAddress=$env:TVR_TEST_ADDRESS; $script:SelectedRevision='011B'
  if ((Find-ColPath '18d1' '9450' 'COL02') -ne $path) {throw 'physical HID path mismatch'}
  [TvRemoteNative]::TargetRevision='011B'; [TvRemoteNative]::BleMac=$script:SelectedAddress
  if (![TvRemoteNative]::MatchesTargetDevice($path)) {throw 'physical Raw Input target mismatch'}
  Write-Output 'selected HID path and Raw Input identity match'
}
[TvRemoteNative]::TestOnly($path)
if ($env:TVR_TEST_DIRECT -eq '1' -and $path) { [TvRemoteNative]::TestDirect($path,$script:SelectedAddress) }`
  // Keep the growing C# fixture off the Windows 32K command line. Send both
  // scripts over stdin with an unambiguous length boundary, never a temp file.
  const input = code.replace('$s=[Console]::In.ReadToEnd()', '# $s is the daemon source')
  const bootstrap = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; $all=[Console]::In.ReadToEnd(); $s=$all.Substring(${input.length}); & ([scriptblock]::Create($all.Substring(0,${input.length})))`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', bootstrap], { input: input + body, encoding: 'utf8', timeout: 15000 })
  if (result.stdout) console.log(result.stdout)
  assert.equal(result.status, 0, String(result.error ?? result.stderr))
  assert.match(result.stdout, /011B selector layout: 10\/10/)
  assert.match(result.stdout, /Scoped ETW: 264\/402 isolation/)
})

test('wake restores both ATVV channels before handshake and disposes the previous handlers without disabling notifications', { skip: process.platform !== 'win32' }, async () => {
  const source = await readFile(new URL('./win32-helper.js', import.meta.url), 'utf8')
  const code = String.raw`$ErrorActionPreference='Stop'
$s=[Console]::In.ReadToEnd()
$t=$null; $e=$null
$a=[System.Management.Automation.Language.Parser]::ParseInput($s,[ref]$t,[ref]$e)
if ($e.Count) {throw $e[0]}
foreach ($name in 'Get-NotifyResult','Enable-VendorNotify','Detach-RemoteCallbacks','Close-RemoteServices','Enable-VoiceNotify','Start-VoiceHandshake','Restore-RemoteSubscriptions') {
  $func=$a.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
  . ([scriptblock]::Create($func.Extent.Text))
}
$script:seen = @()
class TvRemoteNative {
  static [bool] LiveSubscription([int]$epoch) {return $epoch -eq 0}
  static [void] DisposeWinRt([object]$service) {$service.Dispose()}
  static [bool] $Published=$false
  static [void] PublishHandshake([int]$epoch,[bool]$ok) { [TvRemoteNative]::Published=$ok }
}
function Publish-VendorState($tag,$state){ $script:seen += ($tag+'='+$state) }
function Await-WinRt($task,$type){return $task}
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattClientCharacteristicConfigurationDescriptorValue,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]|Out-Null
$script:Ae42Char=[pscustomobject]@{Id='mock-a'}
$script:Bfc5Char=[pscustomobject]@{Id='mock-b'}
$script:Ae42Char | Add-Member ScriptMethod WriteClientCharacteristicConfigurationDescriptorAsync {param($m) throw 'mock timeout'}
$script:Bfc5Char | Add-Member ScriptMethod WriteClientCharacteristicConfigurationDescriptorAsync {param($m) if([int]$m -ne 1){ throw 'not notify' }; return 0}
Enable-VendorNotify 'ae42' $script:Ae42Char
Enable-VendorNotify 'bfc5' $script:Bfc5Char
if(($script:seen -join ',') -ne 'ae42=failed,bfc5=enabled'){ throw ($script:seen -join ',') }
$script:seen=@()
function Send-AtvvBytes([byte[]]$payload) {
  if (($payload -join '-') -ne '10-1-0-0-3-3') {throw 'unexpected device write'}
  $script:seen+='caps'; return $true
}
function Fixture($id) {
  $ch=[pscustomobject]@{Id=$id;Status=0}
  $ch|Add-Member ScriptMethod WriteClientCharacteristicConfigurationDescriptorAsync {param($mode)
    if([int]$mode -ne 1) {throw 'disabled shared notifications'}
    $script:seen+=$this.Id; return $this.Status
  }
  $ch|Add-Member ScriptMethod remove_ValueChanged {param($token) $script:seen+='remove-'+$token}
  return $ch
}
if(Start-VoiceHandshake){throw 'missing device'}
$script:AtvvTx=Fixture 'tx';$script:AtvvCtl=Fixture 'ctl';$script:AtvvRx=Fixture 'rx'
$script:AtvvRx.Status=1
if(Start-VoiceHandshake){throw 'unreachable audio accepted'}
$script:AtvvRx.Status=0
if(!(Start-VoiceHandshake)){throw 'expected capability request'}
if(($script:seen -join ',') -ne 'ctl,rx,ctl,rx,caps'){throw 'bad wake order'}
$script:seen=@();$script:CtlToken='control';$script:RxToken='audio'
$script:GattServices=New-Object System.Collections.ArrayList
$script:WinRtHandlers=New-Object System.Collections.ArrayList
$null=$script:WinRtHandlers.Add('old')
$service=[pscustomobject]@{};$service|Add-Member ScriptMethod Dispose {$script:seen+='dispose'}
$null=$script:GattServices.Add($service)
function Add-RemoteCallback($ch,$eventType,$tag){$script:seen+='attach-'+$tag;return $tag}
$script:Ae42Char=$null;$script:Bfc5Char=$null
Restore-RemoteSubscriptions 'test' 0
if(![TvRemoteNative]::Published -or ($script:seen -join ',') -ne 'remove-control,remove-audio,attach-atvv-ctl,attach-atvv-rx,ctl,rx,caps,ae42=unavailable,bfc5=unavailable') {throw ('bad in-place wake '+($script:seen -join ','))}
if($script:GattServices.Count -ne 1 -or !$script:AtvvTx){throw 'lost reusable ATVV handle'}
$script:seen=@()
Close-RemoteServices;Close-RemoteServices
if(($script:seen -join ',') -ne 'remove-atvv-ctl,remove-atvv-rx,dispose' -or $script:AtvvTx -or $script:AtvvCtl -or $script:AtvvRx -or $script:WinRtHandlers.Count -or $script:GattServices.Count){throw 'stale channels retained'}
Write-Output 'renewed'`
  const body = source.slice(source.indexOf('function Get-NotifyResult'), source.indexOf('function Read-Battery'))
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], { input: body, encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 0, String(result.error ?? result.stderr))
  assert.match(result.stdout, /renewed/)
})

test('402 maps all 14 controls, never combines a cross-channel double or commits a cancelled OK', t => {
  const codes = [65,66,67,68,69,547,548,226,233,234,119,120,414,137,393]
  assert.deepEqual(codes.map(usage => resolveButtonId({ source: 'bth-402', page: 12, usage })),
    ['select','dpad_up','dpad_down','dpad_left','dpad_right','home','back','mute','vol_up','vol_down','youtube','netflix','power','input','input'])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seen = []
  const tracker = createGestureTracker({ getSettings: () => normalizeSettings({}), onAction: e => seen.push(e) })
  const key = (edge, ts, source = 'bth-402', usage = 65) => tracker.handleKey({ source, page: 12, usage, edge, ts })
  key('down',100); key('up',200); tracker.cancelRemote402(); t.mock.timers.tick(400)
  key('down',600); key('up',650,'raw-hid'); tracker.cancelRemote402(); t.mock.timers.tick(400)
  key('down',1050); key('up',1100); key('down',1250,'raw-hid'); tracker.releaseAll()
  assert.deepEqual(seen, [])
  key('down',1500); key('up',1600); t.mock.timers.tick(400)
  assert.deepEqual(seen.map(e => e.action), ['context.confirm'])
  tracker.dispose()
})

test('sampled direction keys can navigate but never grant authority or commit phantom releases', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seen = []
  const tracker = createGestureTracker({ getSettings: () => normalizeSettings({ bindings: { dpad_left: { short: 'input.submit' } } }), onAction: action => seen.push(action) })
  const hit = (usage, edge, ts) => tracker.handleKey({ source: 'hid-poll', page: 12, usage, edge, ts, dshForeground: true })
  hit(66, 'down', 10); hit(66, 'up', 100); t.mock.timers.tick(321)
  assert.equal(seen[0].sampled, true)
  hit(67, 'down', 500); t.mock.timers.tick(500); tracker.cancelSnapshots()
  hit(65, 'down', 1100); hit(65, 'up', 1200); t.mock.timers.tick(321)
  hit(68, 'down', 1600); hit(68, 'up', 1650)
  // Complete sampled dpad_up tap fires immediately (double: 'none'); an incomplete press cancelled before up never commits.
  hit(66, 'down', 1700); hit(66, 'up', 1800); tracker.cancelSnapshots(); t.mock.timers.tick(400)
  hit(66, 'down', 2000); tracker.cancelSnapshots(); t.mock.timers.tick(500)
  assert.deepEqual(seen.map(e => [e.action, e.phase]), [
    ['context.up', 'short'],
    ['context.scrollDown', 'long'],
    ['context.scrollDown', 'longEnd'],
    ['context.up', 'short'],
  ])
  tracker.dispose()
})
