# Bounded, read-only test of one paired Chromecast Consumer Control collection.
# No registration as a keyboard, driver changes, microphone or DSH event injection.
param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{12}$')][string]$Address,
  [ValidateRange(1,90)][int]$Seconds = 15
)
$ErrorActionPreference = 'Stop'
$pattern = '^HID\\\{00001812-0000-1000-8000-00805F9B34FB\}_DEV_VID&0218D1_PID&9450_REV&[A-F0-9]{4}_' + $Address + '&COL02\\'
$nodes = @(Get-PnpDevice -PresentOnly -Class HIDClass -Status OK | Where-Object InstanceId -Match $pattern)
if ($nodes.Count -ne 1) { throw 'Expected exactly one matching Chromecast HID COL02 device.' }
$devicePath = '\\?\' + $nodes[0].InstanceId.Replace('\', '#') + '#{4d1e55b2-f16f-11cf-88cb-001111000030}'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Threading;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ConsumerProbe {
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr sec,uint disp,uint flags,IntPtr tpl);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool ReadFile(SafeFileHandle h,[Out] byte[] buf,int len,out int actual,IntPtr ov);
    [DllImport("kernel32.dll")] static extern bool CancelIoEx(SafeFileHandle h,IntPtr ov);
    [DllImport("hid.dll")] static extern bool HidD_GetPreparsedData(SafeFileHandle h,out IntPtr pp);
    [DllImport("hid.dll")] static extern bool HidD_FreePreparsedData(IntPtr pp);
    [DllImport("hid.dll")] static extern int HidP_GetCaps(IntPtr pp,[Out] ushort[] caps);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle h,uint code,IntPtr input,uint size,[In,Out]byte[] buf,uint len,out int actual,IntPtr ov);
    static volatile bool stop;
    static int interrupts, reads, active, errors, incomplete;
    static void Read(SafeFileHandle h, bool poll, Stopwatch clock) {
        int prev = 0;
        while (!stop) {
            var buf = new byte[4];
            int length = 4;
            buf[0] = 2;
            bool ok = poll ? DeviceIoControl(h,(11u<<16)|(104u<<2)|2u,IntPtr.Zero,0,buf,4,out length,IntPtr.Zero)
                           : ReadFile(h,buf,4,out length,IntPtr.Zero);
            int err = Marshal.GetLastWin32Error();
            if (stop) break;
            if (poll && ok && length < 3) {
                if (++incomplete==1) Console.WriteLine("snapshot has no complete Consumer value, returned={0}",length);
                Thread.Sleep(100);
                continue;
            }
            if (!ok || length < 3 || length > 4 || buf[0] != 2) {
                Interlocked.Increment(ref errors);
                Console.WriteLine("{0} error={1} length={2}",poll ? "snapshot" : "interrupt",err,length);
                break;
            }
            if (poll) reads++; else interrupts++;
            int value = buf[1] | (buf[2] << 8) | (length > 3 ? buf[3] << 16 : 0);
            if (value != prev) {
                Console.WriteLine("{0}ms {1} length={2} consumer=0x{3:X4} buttons=0x{4:X2}",clock.ElapsedMilliseconds,poll ? "snapshot" : "interrupt",length,value & 65535,value >> 16);
                prev = value;
                if (value != 0) Interlocked.Increment(ref active);
            }
            if (poll) Thread.Sleep(25);
        }
    }
    static SafeFileHandle Open(string path) {
        var h=CreateFileW(path,0x80000000U,3,IntPtr.Zero,3,0,IntPtr.Zero);
        IntPtr pp;
        if (h.IsInvalid || !HidD_GetPreparsedData(h,out pp)) { h.Dispose(); throw new Exception("Cannot read consumer collection"); }
        try {
            var c=new ushort[32];
            if (HidP_GetCaps(pp,c)!=0x110000 || c[0]!=1 || c[1]!=12 || c[2]!=4) {
                h.Dispose(); throw new Exception("Unexpected consumer descriptor");
            }
        } finally { HidD_FreePreparsedData(pp); }
        return h;
    }
    public static void Run(string path, int seconds) {
        using(var a=Open(path)) using(var b=Open(path)) {
            var clock=Stopwatch.StartNew();
            var stream=new Thread(()=>Read(a,false,clock)) { IsBackground=true };
            var poll=new Thread(()=>Read(b,true,clock)) { IsBackground=true };
            Console.WriteLine("Start UTC {0:o} for {1}s",DateTime.UtcNow,seconds);
            stream.Start(); poll.Start();
            try { Thread.Sleep(seconds*1000); }
            finally {
                stop=true;
                CancelIoEx(a,IntPtr.Zero); CancelIoEx(b,IntPtr.Zero);
                stream.Join(500); poll.Join(500);
            }
            Console.WriteLine("End UTC {0:o}: interrupts={1}, snapshots={2}, nonzeroTransitions={3}, errors={4}, incomplete={5}",DateTime.UtcNow,interrupts,reads,active,errors,incomplete);
        }
    }
}
'@
[ConsumerProbe]::Run($devicePath, $Seconds)
