/** Windows Raw Input, direct HID COL02, WinMM waveIn, window summon, and BLE GATT ATVV daemon manager. */
import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { DIRECT_INPUT_CS } from './direct-input.js'
import { RECEIVER_C_CS } from './receiver-c.js'

export const DAEMON_PS1 = String.raw`param(
  [int]$ParentPid = 0,
  [string]$Vid = "18d1",
  [string]$PidHex = "9450"
)

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$csharp = @'
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;

[ComImport, Guid("905a0fe0-bc53-11df-8c49-001e4fc686da"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
public interface IWinRtBuffer {
    uint Capacity { get; }
    uint Length { get; set; }
}

[ComImport, Guid("905a0fef-bc53-11df-8c49-001e4fc686da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IBufferByteAccess {
    void Buffer(out IntPtr value);
}

public static class TvRemoteNative {
${DIRECT_INPUT_CS}
${RECEIVER_C_CS}
    public static readonly ConcurrentQueue<string> OutQueue = new ConcurrentQueue<string>();
    public static volatile bool Stopping = false;
    public static volatile int HostPid = 0;
    public static volatile string TargetVid = "18d1";
    public static volatile string TargetPid = "9450";
    public static volatile string TargetRevision = "";
    public static volatile string Col02Path = "";
    public static volatile string Col04Path = "";
    public static volatile string Col05Path = "";
    public static volatile bool Col02Open = false;
    public static volatile bool AtvvRecording = false;
    public static volatile bool AtvvStreamActive = false;
    public static volatile bool AtvvClosePending = false;
    private static bool AtvvKeyDown = false;
    public static long AtvvMicOpenSentMs = 0;
    public static long LastAtvvStopMs = 0;
    public static volatile int AtvvVersion = 0;
    public static void NoteMicOpenSent() {
        Interlocked.Exchange(ref AtvvMicOpenSentMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }
    private static readonly object BleLock = new object();
    private static bool NeedBleReinit;
    private static volatile bool BleOnline;
    private static int BleEpoch;
    private static int SubscriptionEpoch = -1;
    public static volatile string BleMac = "";
    public static volatile string BleName = "Chromecast Remote";
    public static long TotalRawFrames = 0;
    public static long MatchedRawFrames = 0;
    public static bool ProbeOnly = false;
    public static long ConsumerReports = 0;
    private static long LastConsumerReport;
    private static volatile bool WaveRecording = false;

    private static Thread RawThread;
    private static Thread HidThread;
    private static Thread Col04Thread;
    private static Thread Col05Thread;
    public sealed class WinRtEventSink {
        public string Tag;
        public int Epoch;
        public void Handle<TSender, TArgs>(TSender sender, TArgs args) {
            TvRemoteNative.OnWinRtEvent(Tag, Epoch, sender, typeof(TSender), args, typeof(TArgs));
        }
    }
    private static IntPtr RawHwnd = IntPtr.Zero;
    private static WndProcDelegate RawWndProc;
    private static IntPtr WaveHandle = IntPtr.Zero;
    private static WaveInProcDelegate WaveCallback;
    private static readonly List<WaveBuffer> WaveBuffers = new List<WaveBuffer>();
    private sealed class RawHidDeviceState {
        public string DeviceNameLower;
        public bool PreparsedLoaded;
        public IntPtr PreparsedData;
        public ushort UsagePage;
        public ushort InputLength;
        public ushort Usage;
        public HashSet<uint> PrevPressed = new HashSet<uint>();
    }
    private static readonly Dictionary<IntPtr, RawHidDeviceState> RawDevices = new Dictionary<IntPtr, RawHidDeviceState>();
    private static readonly object WaveLock = new object();

    public static byte[] ReadWinRtBufferAll(object ibuf) {
        if (ibuf == null) return new byte[0];
        uint len = ((IWinRtBuffer)ibuf).Length;
        return ReadWinRtBuffer(ibuf, len);
    }

    public static byte[] ReadWinRtBuffer(object ibuf, uint len) {
        if (ibuf == null || len == 0) return new byte[0];
        var acc = (IBufferByteAccess)ibuf;
        IntPtr ptr;
        acc.Buffer(out ptr);
        var arr = new byte[len];
        Marshal.Copy(ptr, arr, 0, (int)len);
        return arr;
    }

    public static void WriteWinRtBuffer(object ibuf, byte[] src) {
        if (ibuf == null || src == null || src.Length == 0) return;
        ((IWinRtBuffer)ibuf).Length = (uint)src.Length;
        var acc = (IBufferByteAccess)ibuf;
        IntPtr ptr;
        acc.Buffer(out ptr);
        Marshal.Copy(src, 0, ptr, src.Length);
    }

    public static bool IsProcessAlive(int pid) {
        if (pid <= 0) return true;
        IntPtr h = OpenProcess(0x1000u, false, pid);
        if (h == IntPtr.Zero) return false;
        try {
            uint code = 0;
            return GetExitCodeProcess(h, out code) && code == 259u;
        } finally {
            CloseHandle(h);
        }
    }

    public static string JsonEsc(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    public static void Emit(string json) {
        OutQueue.Enqueue(json);
    }

    public static void Start(int hostPid, string vid, string pidHex, string address, string revision, string col02Path, string col04Path, string col05Path) {
        if (address == null || address.Length != 12 || revision == null || revision.Length != 4) throw new ArgumentException("Missing selected remote");
        HostPid = hostPid;
        TargetVid = (vid ?? "18d1").ToLowerInvariant();
        TargetPid = (pidHex ?? "9450").ToLowerInvariant();
        BleMac = address;
        TargetRevision = revision;
        Col02Path = col02Path ?? "";
        Col04Path = col04Path ?? "";
        Col05Path = col05Path ?? "";
        Interlocked.Exchange(ref TotalRawFrames, 0);
        Interlocked.Exchange(ref MatchedRawFrames, 0);
        Stopping = false;

        RawThread = new Thread(RunRawInputLoop);
        RawThread.IsBackground = true;
        RawThread.Start();

        HidThread = new Thread(RunCol02Loop);
        HidThread.IsBackground = true;
        HidThread.Start();


        Col04Thread = new Thread(() => RunVendorColLoop("col04", () => Col04Path));
        Col04Thread.IsBackground = true;
        Col04Thread.Start();

        Col05Thread = new Thread(() => RunVendorColLoop("col05", () => Col05Path));
        Col05Thread.IsBackground = true;
        Col05Thread.Start();

        if (IntPtr.Size == 8 && TargetRevision == "011B") {
            directThread = new Thread(RunDirectLoop);
            directThread.IsBackground = true;
            directThread.Start();
        }
    }

    public static void Stop() {
        Stopping = true;
        ReceiverC.SetEnabled(false);
        directStop.Set();
        if (directThread != null) directThread.Join(700);
        StopWaveIn();
        if (RawHwnd != IntPtr.Zero) {
            PostMessage(RawHwnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
        }
        try { if (RawThread != null) RawThread.Join(500); } catch { }
        try { if (HidThread != null) HidThread.Join(500); } catch { }
        try { if (Col04Thread != null) Col04Thread.Join(300); } catch { }
        try { if (Col05Thread != null) Col05Thread.Join(300); } catch { }
        lock (RawDevices) {
            foreach (var st in RawDevices.Values) {
                if (st.PreparsedData != IntPtr.Zero) {
                    Marshal.FreeHGlobal(st.PreparsedData);
                    st.PreparsedData = IntPtr.Zero;
                }
            }
            RawDevices.Clear();
        }
    }

    public static void DisposeWinRt(object resource) {
        var disposable=resource as IDisposable;
        if (disposable!=null) disposable.Dispose();
    }

    public static bool ConsumeBleReinit() {
        lock (BleLock) {
            if (!NeedBleReinit || !BleOnline || Stopping) return false;
            NeedBleReinit = false;
            return true;
        }
    }

    // The connection delegate lives for the device lifetime. All characteristic
    // delegates instead belong to one connection, including in-flight audio.
    public static void SetBleConnection(bool connected, bool initial) {
        lock (BleLock) {
            if (Stopping || (!initial && connected==BleOnline)) return;
            if (connected!=BleOnline || initial) ++BleEpoch;
            BleOnline=connected;
            if (ReceiverC.Enabled) ReceiverC.Invalidate();
            SubscriptionEpoch=-1;
            NeedBleReinit=connected && !initial;
            if (!connected) {
                AtvvStreamActive=false;
                AtvvRecording=false;
                AtvvClosePending=false;
                AtvvKeyDown=false;
                Interlocked.Exchange(ref AtvvMicOpenSentMs, 0);
                Interlocked.Exchange(ref LastAtvvStopMs, 0);
                AtvvVersion=0;
                InvalidateDirect();
            }
            Emit("{\"type\":\"device\",\"connected\":" + (connected ? "true" : "false") + ",\"name\":\"" + JsonEsc(BleName) + "\"}");
        }
    }

    public static int BeginSubscriptions() {
        lock (BleLock) {
            if (!BleOnline || Stopping) return -1;
            SubscriptionEpoch=BleEpoch;
            return SubscriptionEpoch;
        }
    }

    public static bool LiveSubscription(int epoch) {
        lock (BleLock) { return !Stopping && BleOnline && epoch>=0 && epoch==BleEpoch && epoch==SubscriptionEpoch; }
    }

    public static void PublishHandshake(int epoch, bool ok) {
        lock (BleLock) {
            if (LiveSubscription(epoch)) Emit("{\"type\":\"status\",\"channel\":\"atvv\",\"ok\":" + (ok?"true":"false") + "}");
        }
    }

    public static Delegate CreateWinRtHandler(Type delegateType, string tag) {
        var inv = delegateType.GetMethod("Invoke");
        var ps = inv.GetParameters();
        var sink = new WinRtEventSink { Tag = tag, Epoch = Volatile.Read(ref SubscriptionEpoch) };
        var mi = typeof(WinRtEventSink).GetMethod("Handle").MakeGenericMethod(ps[0].ParameterType, ps[1].ParameterType);
        return Delegate.CreateDelegate(delegateType, sink, mi);
    }

    private static object GetPropValue(object obj, Type declaredType, string propName) {
        if (obj == null) return null;
        try {
            if (declaredType != null) {
                var dp = declaredType.GetProperty(propName);
                if (dp != null) return dp.GetValue(obj, null);
            }
            var p = obj.GetType().GetProperty(propName);
            if (p != null) return p.GetValue(obj, null);
        } catch { }
        return null;
    }

    public static void OnWinRtEvent(string tag, int epoch, object sender, Type senderType, object args, Type argsType) {
        try {
            if (tag == "conn") {
                object stObj = GetPropValue(sender, senderType, "ConnectionStatus");
                bool isConn = stObj != null && Convert.ToInt32(stObj) == 1;
                SetBleConnection(isConn,false);
                return;
            }
            if (!LiveSubscription(epoch)) return;
            object valObj = GetPropValue(args, argsType, "CharacteristicValue");
            if (valObj == null) return;
            byte[] b = ReadWinRtBufferAll(valObj);
            if (b.Length == 0) return;
            lock (BleLock) {
                if (LiveSubscription(epoch)) HandleVendorNotify(tag, b);
            }
        } catch (Exception ex) {
            Emit("{\"type\":\"log\",\"level\":\"warn\",\"msg\":\"winrt-ev(" + JsonEsc(tag) + "): " + JsonEsc(ex.Message) + "\"}");
        }
    }

    private static void HandleVendorNotify(string tag, byte[] b) {
        if (b == null || b.Length == 0) return;
        if (tag == "atvv-rx") {
            Emit("{\"type\":\"audio\",\"format\":\"atvv-adpcm\",\"b64\":\"" + Convert.ToBase64String(b) + "\"}");
            return;
        }
        bool fg = IsDshForeground();
        long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (tag == "atvv-ctl") {
            if (b[0] == 0x0B && b.Length >= 3) {
                AtvvVersion = b[1];
            }
            Emit("{\"type\":\"atvv-ctl\",\"hex\":\"" + BitConverter.ToString(b) + "\"}");
            if (b[0] == 0x04) {
                long sentAt = Interlocked.Read(ref AtvvMicOpenSentMs);
                bool isMicOpenAck = b.Length >= 4 && b[1] == 0x00 && sentAt > 0 && ts >= sentAt && (ts - sentAt) <= 750;
                if (isMicOpenAck) {
                    Interlocked.Exchange(ref AtvvMicOpenSentMs, 0);
                    AtvvStreamActive = true;
                    if (!AtvvRecording) { AtvvClosePending = true; }
                } else {
                    Interlocked.Exchange(ref LastAtvvStopMs, 0);
                    AtvvStreamActive = true;
                    AtvvRecording = true;
                    AtvvKeyDown = true;
                    Interlocked.Increment(ref MatchedRawFrames);
                    Emit("{\"type\":\"key\",\"source\":\"atvv\",\"atvv\":\"search\",\"edge\":\"down\",\"dshForeground\":" + (fg ? "true" : "false") + ",\"ts\":" + ts + "}");
                }
            } else if (b[0] == 0x08) {
                Interlocked.Exchange(ref LastAtvvStopMs, 0);
                AtvvKeyDown = true;
                Interlocked.Increment(ref MatchedRawFrames);
                Emit("{\"type\":\"key\",\"source\":\"atvv\",\"atvv\":\"search\",\"edge\":\"down\",\"dshForeground\":" + (fg ? "true" : "false") + ",\"ts\":" + ts + "}");
            } else if (b[0] == 0x00 || b[0] == 0x0E) {
                AtvvStreamActive = false;
                AtvvRecording = false;
                Interlocked.Exchange(ref LastAtvvStopMs, ts);
                if (AtvvKeyDown) {
                    AtvvKeyDown = false;
                    Emit("{\"type\":\"key\",\"source\":\"atvv\",\"atvv\":\"search\",\"edge\":\"up\",\"dshForeground\":" + (fg ? "true" : "false") + ",\"ts\":" + ts + "}");
                }
            }
            return;
        }
        if (tag == "ae42" || tag == "bfc5") {
            Interlocked.Increment(ref MatchedRawFrames);
            Emit("{\"type\":\"ble-notify\",\"char\":\"" + tag + "\",\"hex\":\"" + BitConverter.ToString(b) + "\",\"dshForeground\":" + (fg ? "true" : "false") + ",\"ts\":" + ts + "}");
        }
    }

    public static bool MatchesTargetDevice(string devName) {
        string mac = BleMac, revision = TargetRevision;
        if (string.IsNullOrEmpty(devName) || string.IsNullOrEmpty(mac) || mac.Length!=12 ||
            string.IsNullOrEmpty(revision) || revision.Length!=4) return false;
        string prefix = @"\\?\hid#{00001812-0000-1000-8000-00805f9b34fb}_dev_vid&02" + TargetVid +
            "_pid&" + TargetPid + "_rev&" + revision + "_" + mac + "&col";
        if (!devName.StartsWith(prefix,StringComparison.OrdinalIgnoreCase) || devName.Length < prefix.Length+3) return false;
        string col = devName.Substring(prefix.Length,3);
        return col=="02#" || col=="04#" || col=="05#";
    }

    private static string GetWindowTitleText(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return "";
        var sb = new StringBuilder(256);
        GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    // Explorer often launches the desktop app. An ancestor, a shared launcher
    // or a title containing "DSH" does not by itself identify our window.
    private static int DesktopWindowScore(int hostPid, int pid, bool related, string name, string title) {
        if (hostPid <= 4 || pid <= 4 || !related) return 0;
        if (string.Equals(name, "DSH NEXT", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, "DSH", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, "DeepSeek Harness", StringComparison.OrdinalIgnoreCase)) return pid == hostPid ? 100 : 90;
        if (string.Equals(name, "electron", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(title) &&
            (title.IndexOf("DSH", StringComparison.OrdinalIgnoreCase) >= 0 ||
             title.IndexOf("DeepSeek Harness", StringComparison.OrdinalIgnoreCase) >= 0)) return 70;
        return 0;
    }

    private static int WindowScore(IntPtr hwnd, int hostPid, HashSet<int> lineage) {
        if (hwnd == IntPtr.Zero || hostPid <= 4) return 0;
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        int pid = (int)owner;
        if (!lineage.Contains(pid)) return 0;
        try {
            using (var proc = Process.GetProcessById(pid)) {
                string name = proc.ProcessName;
                string title = string.Equals(name, "electron", StringComparison.OrdinalIgnoreCase) ? GetWindowTitleText(hwnd) : null;
                return DesktopWindowScore(hostPid, pid, true, name, title);
            }
        } catch { return 0; }
    }

    public static bool IsDshForeground() {
        try {
            return WindowScore(GetForegroundWindow(), HostPid, GetAncestorPids(HostPid)) > 0;
        } catch { return false; }
    }

    private static HashSet<int> GetAncestorPids(int startPid) {
        var set = new HashSet<int>();
        if (startPid <= 0) return set;
        var parentMap = new Dictionary<int, int>();
        IntPtr snap = CreateToolhelp32Snapshot(2, 0);
        if (snap != new IntPtr(-1)) {
            try {
                var entry = new PROCESSENTRY32();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if (Process32First(snap, ref entry)) {
                    do {
                        parentMap[(int)entry.th32ProcessID] = (int)entry.th32ParentProcessID;
                    } while (Process32Next(snap, ref entry));
                }
            } finally {
                CloseHandle(snap);
            }
        }
        int cur = startPid;
        for (int i = 0; i < 8 && cur > 4; i++) {
            if (!set.Add(cur)) break;
            int next;
            if (!parentMap.TryGetValue(cur, out next)) break;
            cur = next;
        }
        return set;
    }

    // Minimize only the foreground desktop host, never a window chosen by title.
    public static bool MinimizeDshWindow(int hostPid) {
        try {
            IntPtr hwnd = GetForegroundWindow();
            if (WindowScore(hwnd, hostPid, GetAncestorPids(hostPid)) == 0) return false;
            return ShowWindow(hwnd, 6);
        } catch { return false; }
    }

    public static bool SummonDshWindow(int hostPid) {
        try {
            var lineage = GetAncestorPids(hostPid);
            IntPtr found = IntPtr.Zero;
            int bestScore = 0;
            EnumWindows((hwnd, lParam) => {
                if (!IsWindowVisible(hwnd)) return true;
                int score = WindowScore(hwnd, hostPid, lineage);
                if (score > bestScore && !string.IsNullOrWhiteSpace(GetWindowTitleText(hwnd))) {
                    bestScore = score;
                    found = hwnd;
                }
                return true;
            }, IntPtr.Zero);

            if (found == IntPtr.Zero) return false;
            if (IsIconic(found)) ShowWindow(found, 9);
            else ShowWindow(found, 5);

            IntPtr fg = GetForegroundWindow();
            uint dummy;
            uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
            uint curThread = GetCurrentThreadId();
            bool attached = false;
            if (fgThread != 0 && fgThread != curThread) {
                attached = AttachThreadInput(curThread, fgThread, true);
            }
            keybd_event(0x12, 0, 0x0002, UIntPtr.Zero);
            BringWindowToTop(found);
            bool ok = SetForegroundWindow(found);
            if (attached) AttachThreadInput(curThread, fgThread, false);
            return ok;
        } catch {
            return false;
        }
    }

    private delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    private delegate void WaveInProcDelegate(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct WNDCLASS {
        public uint style;
        public WndProcDelegate lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int pt_x;
        public int pt_y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE {
        public ushort usUsagePage;
        public ushort usUsage;
        public uint dwFlags;
        public IntPtr hwndTarget;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTHEADER {
        public uint dwType;
        public uint dwSize;
        public IntPtr hDevice;
        public IntPtr wParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HIDP_CAPS {
        public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)]
        public ushort[] Reserved;
        public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices;
        public ushort NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices;
        public ushort NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEFORMATEX {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEHDR {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    private sealed class WaveBuffer {
        public IntPtr HeaderPtr;
        public IntPtr DataPtr;
        public int Size;
    }

    private static IntPtr RawWndProcImpl(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
        if (msg == 0x00FE) { // WM_INPUT_DEVICE_CHANGE: hDevice can be reused on wake.
            lock (RawDevices) {
                RawHidDeviceState stale;
                if (RawDevices.TryGetValue(lParam, out stale)) {
                    RawDevices.Remove(lParam);
                    if (stale.PreparsedData != IntPtr.Zero) Marshal.FreeHGlobal(stale.PreparsedData);
                }
            }
            return IntPtr.Zero;
        }
        if (msg == 0x00FF) {
            HandleRawInput(lParam);
            if (wParam == IntPtr.Zero) return DefWindowProc(hwnd, msg, wParam, lParam);
            return IntPtr.Zero;
        }
        if (msg == 0x0010) {
            DestroyWindow(hwnd);
            PostQuitMessage(0);
            return IntPtr.Zero;
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private static void EmitUsageDiff(HashSet<uint> prevPressed, HashSet<uint> curPressed, string source, string rawHex, bool fg, long ts) {
        foreach (uint code in curPressed) {
            if (!prevPressed.Contains(code)) {
                uint page = code >> 16;
                uint usage = code & 0xFFFF;
                Emit(string.Format(
                    "{{\"type\":\"key\",\"source\":\"{0}\",\"edge\":\"down\",\"page\":{1},\"usage\":{2},\"rawHex\":\"{3}\",\"dshForeground\":{4},\"ts\":{5}}}",
                    source, page, usage, rawHex, fg ? "true" : "false", ts));
            }
        }
        foreach (uint code in prevPressed) {
            if (!curPressed.Contains(code)) {
                uint page = code >> 16;
                uint usage = code & 0xFFFF;
                Emit(string.Format(
                    "{{\"type\":\"key\",\"source\":\"{0}\",\"edge\":\"up\",\"page\":{1},\"usage\":{2},\"rawHex\":\"{3}\",\"dshForeground\":{4},\"ts\":{5}}}",
                    source, page, usage, rawHex, fg ? "true" : "false", ts));
            }
        }
    }

    private static RawHidDeviceState GetRawDeviceState(IntPtr hDevice) {
        lock (RawDevices) {
            RawHidDeviceState st;
            if (RawDevices.TryGetValue(hDevice, out st)) return st;
            string name = GetRawDeviceName(hDevice);
            st = new RawHidDeviceState { DeviceNameLower = (name ?? "").ToLowerInvariant() };
            if (!string.IsNullOrEmpty(name)) RawDevices[hDevice] = st;
            return st;
        }
    }

    private static void EnsurePreparsed(IntPtr hDevice, RawHidDeviceState dev) {
        if (dev.PreparsedLoaded) return;
        dev.PreparsedLoaded = true;
        uint ppLen = 0;
        GetRawInputDeviceInfo(hDevice, 0x20000005u, IntPtr.Zero, ref ppLen);
        if (ppLen == 0 || ppLen == 0xFFFFFFFFu || ppLen > 65536u) return;
        IntPtr pp = Marshal.AllocHGlobal((int)ppLen);
        uint got = GetRawInputDeviceInfo(hDevice, 0x20000005u, pp, ref ppLen);
        if (got == 0 || got == 0xFFFFFFFFu) {
            Marshal.FreeHGlobal(pp);
            return;
        }
        dev.PreparsedData = pp;
        HIDP_CAPS caps;
        if (HidP_GetCaps(pp, out caps) == 0x00110000) {
            dev.UsagePage = caps.UsagePage;
            dev.InputLength = caps.InputReportByteLength;
            dev.Usage = caps.Usage;
        }
    }

    private static void HandleRawInput(IntPtr lParam) {
        uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
        uint size = headerSize;
        IntPtr buf = Marshal.AllocHGlobal((int)headerSize);
        try {
            // RID_HEADER only: do not copy reports belonging to e.g. a headset.
            if (GetRawInputData(lParam, 0x10000005, buf, ref size, headerSize) != headerSize) return;
            var hdr = (RAWINPUTHEADER)Marshal.PtrToStructure(buf, typeof(RAWINPUTHEADER));
            if (hdr.dwType != 2 || hdr.hDevice==IntPtr.Zero || hdr.dwSize<headerSize+8 || hdr.dwSize>4096) return;
            var dev = GetRawDeviceState(hdr.hDevice);
            if (!MatchesTargetDevice(dev.DeviceNameLower)) return;
            size=hdr.dwSize;
            buf=Marshal.ReAllocHGlobal(buf,new IntPtr((int)size));
            if (GetRawInputData(lParam,0x10000003,buf,ref size,headerSize)!=hdr.dwSize) return;
            var fullHeader=(RAWINPUTHEADER)Marshal.PtrToStructure(buf,typeof(RAWINPUTHEADER));
            if (fullHeader.dwType!=2 || fullHeader.hDevice!=hdr.hDevice || fullHeader.dwSize!=hdr.dwSize) return;
            Interlocked.Increment(ref TotalRawFrames);
            Interlocked.Increment(ref MatchedRawFrames);
            if (size < headerSize + 8) return;
            IntPtr hidPtr = IntPtr.Add(buf, (int)headerSize);
            uint dwSizeHid = (uint)Marshal.ReadInt32(hidPtr, 0);
            uint dwCount = (uint)Marshal.ReadInt32(hidPtr, 4);
            if (dwSizeHid == 0 || dwSizeHid > 256 || dwCount == 0 || dwCount > 32) return;
            if ((ulong)headerSize + 8UL + (ulong)dwSizeHid * (ulong)dwCount > (ulong)size) return;
            EnsurePreparsed(hdr.hDevice, dev);
            bool hidFg = IsDshForeground();
            long hidTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            for (uint r = 0; r < dwCount; r++) {
                IntPtr repPtr = IntPtr.Add(hidPtr, 8 + (int)(r * dwSizeHid));
                var report = new byte[dwSizeHid];
                Marshal.Copy(repPtr, report, 0, (int)dwSizeHid);
                string rawHex = BitConverter.ToString(report, 0, report.Length);
                bool jieli = Is011bConsumer(dev.DeviceNameLower);
                if (jieli || (dev.DeviceNameLower.Contains("&col02") && report[0] == 2)) {
                    MarkConsumerReport();
                    report = NormalizeConsumerReport(report, report.Length, jieli ? 4 : dev.InputLength);
                    if (report == null || (jieli && !Valid011bReport(report))) continue;
                }
                if (dev.UsagePage >= 0xFF00) {
                    if (HasNonZeroPayload(report, report.Length)) {
                        Emit(string.Format(
                            "{{\"type\":\"vendor-hid\",\"source\":\"raw-vendor\",\"page\":{0},\"usage\":{1},\"rawHex\":\"{2}\",\"dshForeground\":{3},\"ts\":{4}}}",
                            dev.UsagePage, dev.Usage, rawHex, hidFg ? "true" : "false", hidTs));
                    }
                    continue;
                }
                var curPressed = new HashSet<uint>();
                bool okC = CollectUsages(0x000C, dev.PreparsedData, report, (uint)report.Length, curPressed);
                bool okB = CollectUsages(0x0009, dev.PreparsedData, report, (uint)report.Length, curPressed);
                bool okG = CollectUsages(0x0001, dev.PreparsedData, report, (uint)report.Length, curPressed);
                if (!okC && !okB && !okG) DecodeCol02Fallback(report, report.Length, curPressed, jieli);
                EmitUsageDiff(dev.PrevPressed, curPressed, "raw-hid", rawHex, hidFg, hidTs);
                dev.PrevPressed = curPressed;
            }
        } finally {
            Marshal.FreeHGlobal(buf);
        }
    }

    private static bool HasNonZeroPayload(byte[] report, int len) {
        for (int i = 1; i < len; i++) {
            if (report[i] != 0) return true;
        }
        return false;
    }

    private static string GetRawDeviceName(IntPtr hDevice) {
        uint len = 0;
        GetRawInputDeviceInfo(hDevice, 0x20000007u, IntPtr.Zero, ref len);
        if (len == 0 || len == 0xFFFFFFFFu || len > 2048u) return "";
        IntPtr buf = Marshal.AllocHGlobal((int)(len * 2 + 2));
        try {
            uint res = GetRawInputDeviceInfo(hDevice, 0x20000007u, buf, ref len);
            if (res != 0 && res != 0xFFFFFFFFu) {
                return Marshal.PtrToStringUni(buf) ?? "";
            }
        } finally {
            Marshal.FreeHGlobal(buf);
        }
        return "";
    }

    private static void RegisterOptionalRawInput(ushort page, ushort usage, uint flags) {
        try {
            var arr = new RAWINPUTDEVICE[] {
                new RAWINPUTDEVICE { usUsagePage = page, usUsage = usage, dwFlags = flags, hwndTarget = RawHwnd }
            };
            RegisterRawInputDevices(arr, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
        } catch { }
    }

    private static void RunRawInputLoop() {
        try {
            string clsName = "AlpsDshTvRemote_" + Process.GetCurrentProcess().Id;
            RawWndProc = new WndProcDelegate(RawWndProcImpl);
            var wc = new WNDCLASS {
                lpfnWndProc = RawWndProc,
                hInstance = GetModuleHandle(null),
                lpszClassName = clsName
            };
            RegisterClass(ref wc);
            RawHwnd = CreateWindowEx(0, clsName, "", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, wc.hInstance, IntPtr.Zero);
            var devs = new RAWINPUTDEVICE[] {
                new RAWINPUTDEVICE { usUsagePage = 0x000C, usUsage = 0x0001, dwFlags = 0x00002100, hwndTarget = RawHwnd }
            };
            bool ok = RegisterRawInputDevices(devs, (uint)devs.Length, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
            RegisterOptionalRawInput(0xFF01, 0x0001, 0x00002100);
            RegisterOptionalRawInput(0xFF80, 0x0000, 0x00002120);
            Emit(string.Format("{{\"type\":\"status\",\"channel\":\"raw-input\",\"ok\":{0}}}", ok ? "true" : "false"));
            MSG msg;
            while (!Stopping && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
                TranslateMessage(ref msg);
                DispatchMessage(ref msg);
            }
        } catch (Exception ex) {
            Emit(string.Format("{{\"type\":\"log\",\"level\":\"warn\",\"msg\":\"raw-input: {0}\"}}", JsonEsc(ex.Message)));
        }
    }

    private static void RunVendorColLoop(string sourceName, Func<string> getPath) {
        while (!Stopping) {
            string devPath = getPath();
            if (string.IsNullOrEmpty(devPath)) {
                Thread.Sleep(2000);
                continue;
            }
            IntPtr h = CreateFile(devPath, 0x80000000u, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (h == new IntPtr(-1)) {
                Thread.Sleep(2000);
                continue;
            }
            IntPtr pp = IntPtr.Zero;
            try {
                int inLen = 21;
                ushort page = 0;
                ushort usage = 0;
                if (HidD_GetPreparsedData(h, out pp)) {
                    HIDP_CAPS caps;
                    if (HidP_GetCaps(pp, out caps) == 0x00110000) {
                        inLen = Math.Max(4, (int)caps.InputReportByteLength);
                        page = caps.UsagePage;
                        usage = caps.Usage;
                    }
                }
                var buf = new byte[inLen];
                using (var fs = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(h, false), FileAccess.Read, inLen, false)) {
                    while (!Stopping) {
                        int read = fs.Read(buf, 0, inLen);
                        if (read <= 0) break;
                        if (!HasNonZeroPayload(buf, read)) continue;
                        string rawHex = BitConverter.ToString(buf, 0, read);
                        bool fg = IsDshForeground();
                        long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        Emit(string.Format(
                            "{{\"type\":\"vendor-hid\",\"source\":\"{0}\",\"page\":{1},\"usage\":{2},\"rawHex\":\"{3}\",\"dshForeground\":{4},\"ts\":{5}}}",
                            sourceName, page, usage, rawHex, fg ? "true" : "false", ts));
                    }
                }
            } catch {
                // Reconnect on BLE sleep/wake.
            } finally {
                if (pp != IntPtr.Zero) HidD_FreePreparsedData(pp);
                CloseHandle(h);
            }
            if (!Stopping) Thread.Sleep(2000);
        }
    }

    private static void MarkConsumerReport() {
        Interlocked.Increment(ref ConsumerReports);
        Interlocked.Exchange(ref LastConsumerReport, Stopwatch.GetTimestamp());
    }

    // HidP_GetUsages requires the collection's full report length. Some HID
    // transports return only Report ID + Consumer, without the final button byte.
    private static byte[] NormalizeConsumerReport(byte[] report, int length, int expected) {
        if (report == null || length <= 0 || length > report.Length) return null;
        if (expected == 4 && length == 3 && report[0] == 2)
            return new byte[] { 2, report[1], report[2], 0 };
        if (expected == 4 && report[0] == 2 && length != expected) return null;
        return length == report.Length ? report : null;
    }

    private static bool Is011bConsumer(string path) {
        string mac = BleMac;
        return TargetVid == "18d1" && TargetPid == "9450" && mac != null && mac.Length == 12 && path != null &&
            path.IndexOf("{00001812-0000-1000-8000-00805f9b34fb}_dev_vid&0218d1_pid&9450_rev&011b_" + mac + "&col02#",
                         StringComparison.OrdinalIgnoreCase) >= 0;
    }

    // Actual 011B descriptor: Consumer 0..0x029C and Button 0..10 are
    // selectors, not a button bitmap. Ignore invalid frames, not a release.
    private static bool Valid011bReport(byte[] report) {
        return report != null && report.Length == 4 && report[0] == 2 &&
            (report[1] | (report[2] << 8)) <= 0x029C && report[3] <= 10;
    }

    private static double AgeMs(long ticks) {
        return (Stopwatch.GetTimestamp() - ticks) * 1000.0 / Stopwatch.Frequency;
    }

    private static void RunCol02Loop() {
        var prevPressed = new HashSet<uint>();
        while (!Stopping) {
            string devPath = Col02Path;
            if (string.IsNullOrEmpty(devPath)) {
                Thread.Sleep(1500);
                continue;
            }
            IntPtr h = CreateFile(devPath, 0x80000000u, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (h == new IntPtr(-1)) {
                if (Col02Open) {
                    Col02Open = false;
                    Emit("{\"type\":\"status\",\"channel\":\"hid-col02\",\"ok\":false}");
                }
                Thread.Sleep(1500);
                continue;
            }
            IntPtr pp = IntPtr.Zero;
            try {
                if (!HidD_GetPreparsedData(h, out pp)) {
                    Thread.Sleep(1500);
                    continue;
                }
                HIDP_CAPS caps;
                HidP_GetCaps(pp, out caps);
                int inLen = Math.Max(4, (int)caps.InputReportByteLength);
                var buf = new byte[inLen];
                Col02Open = true;
                Emit(string.Format("{{\"type\":\"status\",\"channel\":\"hid-col02\",\"ok\":true,\"inLen\":{0}}}", inLen));
                using (var fs = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(h, false), FileAccess.Read, inLen, false)) {
                    while (!Stopping) {
                        int read = fs.Read(buf, 0, inLen);
                        if (read <= 0) break;
                        MarkConsumerReport();
                        var full = NormalizeConsumerReport(buf, read, caps.InputReportByteLength);
                        bool jieli = Is011bConsumer(devPath);
                        if (full == null || (jieli && !Valid011bReport(full))) continue;
                        Interlocked.Increment(ref MatchedRawFrames);
                        var curPressed = new HashSet<uint>();
                        bool okC = CollectUsages(0x000C, pp, full, (uint)full.Length, curPressed);
                        bool okB = CollectUsages(0x0009, pp, full, (uint)full.Length, curPressed);
                        if (!okC && !okB) DecodeCol02Fallback(full, full.Length, curPressed, jieli);
                        string rawHex = BitConverter.ToString(buf, 0, read);
                        bool fg = IsDshForeground();
                        long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        EmitUsageDiff(prevPressed, curPressed, "hid-col02", rawHex, fg, ts);
                        prevPressed = curPressed;
                    }
                }
            } catch {
                // Reconnect on BLE sleep/wake.
            } finally {
                if (pp != IntPtr.Zero) HidD_FreePreparsedData(pp);
                CloseHandle(h);
                if (Col02Open) {
                    Col02Open = false;
                    Emit("{\"type\":\"status\",\"channel\":\"hid-col02\",\"ok\":false}");
                }
                prevPressed.Clear();
            }
            if (!Stopping) Thread.Sleep(1500);
        }
    }

    private static bool CollectUsages(ushort page, IntPtr pp, byte[] report, uint len, HashSet<uint> target) {
        if (pp == IntPtr.Zero) return false;
        uint count = 16;
        var usages = new ushort[count];
        int st = HidP_GetUsages(0, page, 0, usages, ref count, pp, report, len);
        if (st == 0x00110000) {
            for (uint i = 0; i < count; i++) {
                if (usages[i] != 0) target.Add(((uint)page << 16) | usages[i]);
            }
            return true;
        }
        return false;
    }

    private static void DecodeCol02Fallback(byte[] report, int len, HashSet<uint> target, bool jieli = false) {
        if (report == null || len < 4 || report[0] != 0x02) return;
        if (jieli && !Valid011bReport(report)) return;
        ushort consumer = (ushort)(report[1] | (report[2] << 8));
        if (consumer != 0) target.Add(((uint)0x000C << 16) | consumer);
        if (jieli) {
            if (report[3] != 0) target.Add(((uint)0x0009 << 16) | report[3]);
            return;
        }
        byte btnBits = report[3];
        for (ushort bit = 0; bit < 8; bit++) {
            if ((btnBits & (1 << bit)) != 0) {
                target.Add(((uint)0x0009 << 16) | (ushort)(bit + 1));
            }
        }
    }

    private static void WaveInCallbackImpl(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
        if (uMsg != 0x3C0) return;
        if (dwParam1 == IntPtr.Zero) return;
        var hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
        if (hdr.dwBytesRecorded > 0 && WaveRecording && !Stopping) {
            var pcm = new byte[hdr.dwBytesRecorded];
            Marshal.Copy(hdr.lpData, pcm, 0, pcm.Length);
            Emit("{\"type\":\"audio\",\"format\":\"pcm16\",\"b64\":\"" + Convert.ToBase64String(pcm) + "\"}");
        }
        if (WaveRecording && !Stopping && WaveHandle != IntPtr.Zero) {
            waveInAddBuffer(WaveHandle, dwParam1, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
        }
    }

    public static bool StartWaveIn() {
        lock (WaveLock) {
            StopWaveInLocked();
            var fmt = new WAVEFORMATEX {
                wFormatTag = 1,
                nChannels = 1,
                nSamplesPerSec = 16000,
                nAvgBytesPerSec = 32000,
                nBlockAlign = 2,
                wBitsPerSample = 16,
                cbSize = 0
            };
            WaveCallback = new WaveInProcDelegate(WaveInCallbackImpl);
            IntPtr hwi;
            int res = waveInOpen(out hwi, 0xFFFFFFFFu, ref fmt, WaveCallback, IntPtr.Zero, 0x00030000u);
            if (res != 0) {
                Emit("{\"type\":\"log\",\"level\":\"warn\",\"msg\":\"waveInOpen failed: " + res + "\"}");
                return false;
            }
            WaveHandle = hwi;
            WaveRecording = true;
            uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
            for (int i = 0; i < 4; i++) {
                var wb = new WaveBuffer {
                    Size = 3200,
                    DataPtr = Marshal.AllocHGlobal(3200),
                    HeaderPtr = Marshal.AllocHGlobal((int)hdrSize)
                };
                var hdr = new WAVEHDR { lpData = wb.DataPtr, dwBufferLength = (uint)wb.Size };
                Marshal.StructureToPtr(hdr, wb.HeaderPtr, false);
                waveInPrepareHeader(WaveHandle, wb.HeaderPtr, hdrSize);
                waveInAddBuffer(WaveHandle, wb.HeaderPtr, hdrSize);
                WaveBuffers.Add(wb);
            }
            waveInStart(WaveHandle);
            return true;
        }
    }

    public static void StopWaveIn() {
        lock (WaveLock) {
            StopWaveInLocked();
        }
    }

    private static void StopWaveInLocked() {
        WaveRecording = false;
        if (WaveHandle != IntPtr.Zero) {
            try { waveInReset(WaveHandle); } catch { }
            uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
            foreach (var wb in WaveBuffers) {
                try { waveInUnprepareHeader(WaveHandle, wb.HeaderPtr, hdrSize); } catch { }
                try { Marshal.FreeHGlobal(wb.DataPtr); } catch { }
                try { Marshal.FreeHGlobal(wb.HeaderPtr); } catch { }
            }
            WaveBuffers.Clear();
            try { waveInClose(WaveHandle); } catch { }
            WaveHandle = IntPtr.Zero;
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    static extern IntPtr CreateFile(string fn, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint exitCode);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);
    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);

    [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern ushort RegisterClass(ref WNDCLASS wc);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern IntPtr CreateWindowEx(uint ex, string cls, string win, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
    [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devs, uint count, uint size);
    [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr hRawInput, uint uiCommand, IntPtr pData, ref uint pcbSize, uint cbSizeHeader);
    [DllImport("user32.dll", EntryPoint = "GetRawInputDeviceInfoW", CharSet = CharSet.Unicode)] static extern uint GetRawInputDeviceInfo(IntPtr hDevice, uint uiCommand, IntPtr pData, ref uint pcbSize);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("hid.dll", SetLastError = true)] static extern bool HidD_GetPreparsedData(IntPtr h, out IntPtr pp);
    [DllImport("hid.dll")] static extern bool HidD_FreePreparsedData(IntPtr pp);
    [DllImport("hid.dll")] static extern int HidP_GetCaps(IntPtr pp, out HIDP_CAPS caps);
    [DllImport("hid.dll")] static extern int HidP_GetUsages(int reportType, ushort usagePage, ushort linkCol, [Out] ushort[] usages, ref uint usageLength, IntPtr pp, byte[] report, uint reportLength);

    [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr hwi, uint devId, ref WAVEFORMATEX fmt, WaveInProcDelegate cb, IntPtr inst, uint flags);
    [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr hwi, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr hwi, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr hwi, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int waveInStart(IntPtr hwi);
    [DllImport("winmm.dll")] static extern int waveInReset(IntPtr hwi);
    [DllImport("winmm.dll")] static extern int waveInClose(IntPtr hwi);

}
'@

Add-Type -TypeDefinition $csharp -Language CSharp -ErrorAction Stop

function Emit-Json([string]$json) {
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Find-ColPath([string]$vidHex, [string]$pidHex, [string]$colName) {
  if ($script:SelectedAddress -notmatch '\A[0-9a-f]{12}\z' -or $script:SelectedRevision -notmatch '\A[0-9a-f]{4}\z' -or
      $vidHex -ne '18d1' -or $pidHex -ne '9450' -or $colName -notin 'COL02','COL04','COL05') { return '' }
  $prefix='HID\{00001812-0000-1000-8000-00805f9b34fb}_Dev_VID&0218D1_PID&9450_REV&'+$script:SelectedRevision+'_'+$script:SelectedAddress+'&'+$colName+'\'
  $nodes=@(Get-PnpDevice -Class HIDClass -Status OK -PresentOnly -ErrorAction SilentlyContinue |
      Where-Object { $_.InstanceId.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) })
  if ($nodes.Count -ne 1) { return '' }
  return "\\?\" + $nodes[0].InstanceId.Replace('\','#').ToLowerInvariant() + "#{4d1e55b2-f16f-11cf-88cb-001111000030}"
}

# WinRT BLE setup (best effort; non-fatal if device sleeps)
Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction SilentlyContinue
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
})[0]
function Await-WinRt($task, $resultType) {
  $m = $asTaskGeneric.MakeGenericMethod($resultType)
  $nt = $m.Invoke($null, @($task))
  if (-not $nt.Wait(4000)) {
    try { $task.Cancel() } catch { }
    throw 'Bluetooth operation timed out'
  }
  return $nt.Result
}

$script:AtvvTx = $null
$script:AtvvRx = $null
$script:AtvvCtl = $null
$script:Ae42Char = $null
$script:Bfc5Char = $null
$script:BatteryChar = $null
$script:BleDev = $null
$script:GattServices = New-Object System.Collections.ArrayList
$script:WinRtHandlers = New-Object System.Collections.ArrayList
$script:LastBatteryAt = [DateTime]::MinValue
$script:CtlToken = $null
$script:RxToken = $null
$script:Ae42Token = $null
$script:Bfc5Token = $null
$script:ConnToken = $null

function Get-NotifyResult($status) {
  if ($null -eq $status) { return 'unknown' }
  switch ([int]$status) {
    0 { return 'enabled' }
    1 { return 'unreachable' }
    2 { return 'protocol-error' }
    3 { return 'denied' }
    default { return 'unknown' }
  }
}

function Publish-VendorState([string]$tag, [string]$state) {
  # Use the same ordered queue as connection events and callbacks.
  [TvRemoteNative]::OutQueue.Enqueue(('{"type":"vendor-state","channel":"' + $tag + '","state":"' + $state + '"}'))
}

function Enable-VendorNotify([string]$tag, $characteristic) {
  try {
    $mode = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattClientCharacteristicConfigurationDescriptorValue]::Notify
    $status = Await-WinRt ($characteristic.WriteClientCharacteristicConfigurationDescriptorAsync($mode)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus])
    Publish-VendorState $tag (Get-NotifyResult $status)
  } catch { Publish-VendorState $tag 'failed' }
}

function Open-VendorChannel($ble, [Guid]$serviceId, [Guid]$charId, [string]$tag, $eventType) {
  # Optional services are independent: failure here must not abort ATVV setup.
  try {
    $svc = Await-WinRt ($ble.GetGattServicesForUuidAsync($serviceId)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
    if (!$svc -or $svc.Status -ne 0) { Publish-VendorState $tag (Get-NotifyResult $svc.Status); return }
    if ($svc.Services.Count -ne 1) { Publish-VendorState $tag 'unavailable'; return }
    $service = $svc.Services[0]
    $null = $script:GattServices.Add($service)
    $chars = Await-WinRt ($service.GetCharacteristicsAsync()) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult])
    if (!$chars -or $chars.Status -ne 0) { Publish-VendorState $tag (Get-NotifyResult $chars.Status); return }
    $matching = @($chars.Characteristics | Where-Object { $_.Uuid -eq $charId })
    if ($matching.Count -ne 1 -or (([int]$matching[0].CharacteristicProperties -band 16) -eq 0)) {
      Publish-VendorState $tag 'unavailable'
      return
    }
    $ch = $matching[0]
    $handler = [TvRemoteNative]::CreateWinRtHandler($eventType, $tag)
    $null = $script:WinRtHandlers.Add($handler)
    $token = $ch.add_ValueChanged($handler)
    if ($null -eq $token) { $token = $handler }
    if ($tag -eq 'ae42') { $script:Ae42Char = $ch; $script:Ae42Token = $token }
    else { $script:Bfc5Char = $ch; $script:Bfc5Token = $token }
    Enable-VendorNotify $tag $ch
    return [int]$service.AttributeHandle
  } catch { Publish-VendorState $tag 'failed' }
}

function Detach-RemoteCallbacks {
  foreach ($pair in @(
    @{ch=$script:AtvvCtl;token=$script:CtlToken}, @{ch=$script:AtvvRx;token=$script:RxToken},
    @{ch=$script:Ae42Char;token=$script:Ae42Token}, @{ch=$script:Bfc5Char;token=$script:Bfc5Token}
  )) {
    if ($null -ne $pair.ch -and $null -ne $pair.token) {
      try { $pair.ch.remove_ValueChanged($pair.token) } catch {}
    }
  }
  $script:CtlToken=$script:RxToken=$script:Ae42Token=$script:Bfc5Token=$null
  $script:WinRtHandlers.Clear()
}

function Close-RemoteServices {
  $script:AtvvHandshakeOk = $false
  Detach-RemoteCallbacks
  $script:AtvvCtl=$script:AtvvRx=$script:AtvvTx=$script:BatteryChar=$null
  $script:Ae42Char=$script:Bfc5Char=$null
  foreach ($gs in $script:GattServices) { try { [TvRemoteNative]::DisposeWinRt($gs) } catch {} }
  $script:GattServices.Clear()
}

function Add-RemoteCallback($characteristic,$eventType,[string]$tag) {
  if (!$characteristic) { return $null }
  $handler=[TvRemoteNative]::CreateWinRtHandler($eventType,$tag)
  $token=$characteristic.add_ValueChanged($handler)
  $null=$script:WinRtHandlers.Add($handler)
  if ($null -eq $token) { return $handler }
  return $token
}

function Enable-VoiceNotify($characteristic) {
  if ($null -eq $characteristic) { return $false }
  try {
    $mode=[Windows.Devices.Bluetooth.GenericAttributeProfile.GattClientCharacteristicConfigurationDescriptorValue]::Notify
    $status=Await-WinRt ($characteristic.WriteClientCharacteristicConfigurationDescriptorAsync($mode)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus])
    return ($null -ne $status -and [int]$status -eq 0)
  } catch { return $false }
}

function Start-VoiceHandshake([int]$epoch) {
  # Both notifications must be live before GET_CAPS. Do not write None first:
  # that would temporarily disable notifications during a shared reconnect.
  if (!$script:AtvvTx -or !$script:AtvvCtl -or !$script:AtvvRx -or ![TvRemoteNative]::LiveSubscription($epoch)) { return $false }
  $control=Enable-VoiceNotify $script:AtvvCtl
  if (![TvRemoteNative]::LiveSubscription($epoch)) { return $false }
  $audio=Enable-VoiceNotify $script:AtvvRx
  if (!$control -or !$audio -or ![TvRemoteNative]::LiveSubscription($epoch)) { return $false }
  return (Send-AtvvBytes ([byte[]]@(0x0A, 0x01, 0x00, 0x00, 0x03, 0x03)))
}

function Restore-RemoteSubscriptions($eventType,[int]$epoch) {
  Detach-RemoteCallbacks
  $ok=$false
  try {
    if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
    $script:CtlToken=Add-RemoteCallback $script:AtvvCtl $eventType 'atvv-ctl'
    $script:RxToken=Add-RemoteCallback $script:AtvvRx $eventType 'atvv-rx'
    $ok=Start-VoiceHandshake $epoch
  } catch {} finally {
    $script:AtvvHandshakeOk = [bool]$ok
    [TvRemoteNative]::PublishHandshake($epoch,$ok)
    if (!$ok) { Close-RemoteServices }
  }
  if (!$ok) { return }
  foreach ($tag in 'ae42','bfc5') {
    if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
    $ch=if ($tag -eq 'ae42') { $script:Ae42Char } else { $script:Bfc5Char }
    if (!$ch) { Publish-VendorState $tag 'unavailable'; continue }
    try {
      $token=Add-RemoteCallback $ch $eventType $tag
      if ($tag -eq 'ae42') { $script:Ae42Token=$token } else { $script:Bfc5Token=$token }
      Enable-VendorNotify $tag $ch
    } catch { Publish-VendorState $tag 'failed' }
  }
}

function Read-Battery {
  if (-not $script:BatteryChar) { return }
  try {
    $r = Await-WinRt ($script:BatteryChar.ReadValueAsync()) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult])
    if ($r -and $r.Status -eq 0 -and $r.Value) {
      $b = [TvRemoteNative]::ReadWinRtBufferAll($r.Value)
      if ($b.Length -gt 0) {
        Emit-Json ('{"type":"battery","percent":' + $b[0] + '}')
      }
    }
  } catch { }
  $script:LastBatteryAt = [DateTime]::UtcNow
}

function Update-SelectedReceiver {
  if (![TvRemoteNative+ReceiverC]::Listening -or [TvRemoteNative+ReceiverC]::Bound -or
      !$script:BleDev -or $script:BleDev.ConnectionStatus -ne 1 -or [TvRemoteNative]::AtvvRecording -or
      [TvRemoteNative]::AtvvStreamActive) { return }
  if (!$script:BleDev.DeviceInformation.Pairing.IsPaired -or
      $script:BleDev.BluetoothAddress -ne [Convert]::ToUInt64($script:SelectedAddress,16)) {
    [TvRemoteNative+ReceiverC]::SetEnabled($false)
    return
  }
  $marker=[Guid]::Empty
  try {
    $marker=[TvRemoteNative+ReceiverC]::RequestMarker()
    if ($marker -eq [Guid]::Empty) { return }
    [Windows.Devices.Bluetooth.BluetoothCacheMode,Windows.Devices.Bluetooth,ContentType=WindowsRuntime] | Out-Null
    $query=$script:BleDev.GetGattServicesForUuidAsync($marker,[Windows.Devices.Bluetooth.BluetoothCacheMode]::Uncached)
    $result=Await-WinRt $query ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
    if ($null -eq $result -or [int]$result.Status -ne 0) { [TvRemoteNative+ReceiverC]::QueryFailed($marker) }
    foreach ($service in $result.Services) { [TvRemoteNative]::DisposeWinRt($service) }
  } catch {
    if ($marker -ne [Guid]::Empty) { [TvRemoteNative+ReceiverC]::QueryFailed($marker) }
  }
}

function Init-Ble([string]$macHex, [string]$friendlyName) {
  if (-not $macHex) { return }
  try {
    [Windows.Devices.Bluetooth.BluetoothLEDevice, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteOption, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Devices.Bluetooth.GenericAttributeProfile.GattClientCharacteristicConfigurationDescriptorValue, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    [Windows.Storage.Streams.Buffer, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

    $addr = [Convert]::ToUInt64($macHex, 16)
    $ble = Await-WinRt ([Windows.Devices.Bluetooth.BluetoothLEDevice]::FromBluetoothAddressAsync($addr)) ([Windows.Devices.Bluetooth.BluetoothLEDevice])
    if (!$ble -or !$ble.DeviceInformation.Pairing.IsPaired -or $ble.BluetoothAddress -ne $addr -or $macHex -ne $script:SelectedAddress) {
      if ($ble) { try { [TvRemoteNative]::DisposeWinRt($ble) } catch {} }
      return
    }
    $script:BleDev = $ble
    $script:BleMac = $macHex
    $script:BleName = $friendlyName
    [TvRemoteNative]::BleMac = $macHex
    [TvRemoteNative]::BleName = $friendlyName
    $connType = [Windows.Foundation.TypedEventHandler[Windows.Devices.Bluetooth.BluetoothLEDevice, System.Object]]
    $connHandler = [TvRemoteNative]::CreateWinRtHandler($connType, 'conn')
    $script:ConnectionDelegate = $connHandler
    $script:ConnToken = $ble.add_ConnectionStatusChanged($connHandler)
    if ($null -eq $script:ConnToken) { $script:ConnToken=$connHandler }
    $connected = ($ble.ConnectionStatus -eq 1)
    [TvRemoteNative]::SetBleConnection($connected,$true)
    # Avoid queuing characteristic writes against a sleeping device. The
    # connection handler remains installed and will resume discovery on wake.
    if (-not $connected) { return }
    Open-RemoteServices $ble $macHex $friendlyName
  } catch {
    Emit-Json ('{"type":"log","level":"warn","msg":"ble: ' + [TvRemoteNative]::JsonEsc($_.Exception.Message) + '"}')
  }
}

function Open-RemoteServices($ble, [string]$macHex, [string]$friendlyName) {
  if (!$ble -or !$ble.DeviceInformation.Pairing.IsPaired -or $macHex -ne $script:SelectedAddress -or
      $ble.BluetoothAddress -ne [Convert]::ToUInt64($script:SelectedAddress,16) -or $ble.ConnectionStatus -ne 1) { return }
  $epoch=[TvRemoteNative]::BeginSubscriptions()
  if ($epoch -lt 0) { return }
  $valChangedType = [Windows.Foundation.TypedEventHandler[Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristic, Windows.Devices.Bluetooth.GenericAttributeProfile.GattValueChangedEventArgs]]
  if ($script:AtvvTx -and $script:AtvvCtl -and $script:AtvvRx) {
    Restore-RemoteSubscriptions $valChangedType $epoch
    return
  }
  if ($script:GattServices.Count) { Close-RemoteServices }
  $script:AtvvHandshakeOk = $false
  $handshakeSent=$false
  $atvvOk=$false
  try {
    [Windows.Devices.Bluetooth.BluetoothCacheMode,Windows.Devices.Bluetooth,ContentType=WindowsRuntime] | Out-Null
    try {
      $batSvc = Await-WinRt ($ble.GetGattServicesForUuidAsync([Guid]'0000180f-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
      if ($batSvc -and $batSvc.Services.Count -gt 0) {
        $null = $script:GattServices.Add($batSvc.Services[0])
        $chRes = Await-WinRt ($batSvc.Services[0].GetCharacteristicsForUuidAsync([Guid]'00002a19-0000-1000-8000-00805f9b34fb')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult])
        if ($chRes -and $chRes.Characteristics.Count -gt 0) {
          $script:BatteryChar = $chRes.Characteristics[0]
          Read-Battery
        }
      }
    } catch { $script:BatteryChar=$null } # Optional battery must not prevent ATVV.

    if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
    $atvvSvc = Await-WinRt ($ble.GetGattServicesForUuidAsync([Guid]'ab5e0001-5a21-4f05-bc7d-af01f617b664')) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
    if (!$atvvSvc -or $atvvSvc.Status -ne 0 -or $atvvSvc.Services.Count -ne 1) {
      if ($atvvSvc) { foreach ($s in $atvvSvc.Services) { try { [TvRemoteNative]::DisposeWinRt($s) } catch {} } }
      $atvvSvc = Await-WinRt ($ble.GetGattServicesForUuidAsync([Guid]'ab5e0001-5a21-4f05-bc7d-af01f617b664', [Windows.Devices.Bluetooth.BluetoothCacheMode]::Uncached)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
    }
    if ($atvvSvc -and $atvvSvc.Status -eq 0 -and $atvvSvc.Services.Count -eq 1) {
      $null = $script:GattServices.Add($atvvSvc.Services[0])
      $chs = Await-WinRt ($atvvSvc.Services[0].GetCharacteristicsAsync()) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult])
      $tx = if ($chs -and $chs.Status -eq 0) { $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0002' } | Select-Object -First 1 } else { $null }
      $rx = if ($chs -and $chs.Status -eq 0) { $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0003' } | Select-Object -First 1 } else { $null }
      $ctl = if ($chs -and $chs.Status -eq 0) { $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0004' } | Select-Object -First 1 } else { $null }
      if (!$tx -or !$rx -or !$ctl) {
        $chs = Await-WinRt ($atvvSvc.Services[0].GetCharacteristicsAsync([Windows.Devices.Bluetooth.BluetoothCacheMode]::Uncached)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult])
        if ($chs -and $chs.Status -eq 0) {
          $tx = $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0002' } | Select-Object -First 1
          $rx = $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0003' } | Select-Object -First 1
          $ctl = $chs.Characteristics | Where-Object { $_.Uuid.ToString() -match '^ab5e0004' } | Select-Object -First 1
        }
      }
      if (!$tx -or !$rx -or !$ctl) { return }
      $script:AtvvTx = $tx
      $script:AtvvRx = $rx
      $script:AtvvCtl = $ctl

      if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
      $script:CtlToken=Add-RemoteCallback $script:AtvvCtl $valChangedType 'atvv-ctl'
      $script:RxToken=Add-RemoteCallback $script:AtvvRx $valChangedType 'atvv-rx'
    }

    if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
    $atvvOk=Start-VoiceHandshake $epoch
    $script:AtvvHandshakeOk = [bool]$atvvOk
    [TvRemoteNative]::PublishHandshake($epoch,$atvvOk)
    $handshakeSent=$true
    if (![TvRemoteNative]::LiveSubscription($epoch)) { return }
    $null = Open-VendorChannel $ble '0000ae40-0000-1000-8000-00805f9b34fb' '0000ae42-0000-1000-8000-00805f9b34fb' 'ae42' $valChangedType
    $null = Open-VendorChannel $ble 'd343bfc0-5a21-4f05-bc7d-af01f617b664' 'd343bfc5-5a21-4f05-bc7d-af01f617b664' 'bfc5' $valChangedType

  } catch {
    Emit-Json ('{"type":"log","level":"warn","msg":"ble: ' + [TvRemoteNative]::JsonEsc($_.Exception.Message) + '"}')
  } finally {
    if (!$handshakeSent) { [TvRemoteNative]::PublishHandshake($epoch,$false) }
    if (!$atvvOk) { Close-RemoteServices }
  }
}

function Send-AtvvBytes([byte[]]$payload) {
  if (-not $script:AtvvTx) { return $false }
  try {
    $buf = New-Object Windows.Storage.Streams.Buffer $payload.Length
    [TvRemoteNative]::WriteWinRtBuffer($buf, $payload)
    $opt = if (([int]$script:AtvvTx.CharacteristicProperties -band 8) -ne 0) {
      [Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteOption]::WriteWithResponse
    } else {
      [Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteOption]::WriteWithoutResponse
    }
    $st = Await-WinRt ($script:AtvvTx.WriteValueAsync($buf, $opt)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus])
    return ($st -eq 0)
  } catch {
    return $false
  }
}

[TvRemoteNative]::TargetVid = $Vid.ToLowerInvariant()
[TvRemoteNative]::TargetPid = $PidHex.ToLowerInvariant()
$script:SelectedAddress = $env:TVR_SELECTED_ADDRESS
$script:SelectedRevision = $env:TVR_SELECTED_REVISION
if ($script:SelectedAddress -notmatch '\A[0-9A-F]{12}\z' -or $script:SelectedRevision -notmatch '\A[0-9A-F]{4}\z' -or
    $Vid -ne '18d1' -or $PidHex -ne '9450') { throw 'A paired Chromecast remote is required' }
$col02 = Find-ColPath $Vid $PidHex 'COL02'
$col04 = Find-ColPath $Vid $PidHex 'COL04'
$col05 = Find-ColPath $Vid $PidHex 'COL05'
[TvRemoteNative]::Start($ParentPid, $Vid, $PidHex, $script:SelectedAddress, $script:SelectedRevision, $col02, $col04, $col05)
Init-Ble $script:SelectedAddress 'Chromecast Remote'

$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$readerRunspace = [runspacefactory]::CreateRunspace()
$readerRunspace.Open()
$readerPs = [powershell]::Create()
$readerPs.Runspace = $readerRunspace
$null = $readerPs.AddScript({
  param($q)
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { $q.Enqueue('{"cmd":"quit"}'); break }
    if ($line.Length -gt 0) { $q.Enqueue($line) }
  }
}).AddArgument($cmdQueue)
$readerAsync = $readerPs.BeginInvoke()
[TvRemoteNative]::Emit('{"type":"ready"}')

$running = $true
$lastRescanAt = [DateTime]::UtcNow
$lastAliveAt = [DateTime]::MinValue
$lastDiagAt = [DateTime]::MinValue
$lastTotalRaw = -1L
$lastMatchedRaw = -1L
$lastConsumerStats = ''
try {
  while ($running) {
    $now = [DateTime]::UtcNow
    if ($ParentPid -gt 0 -and ($now - $lastAliveAt).TotalSeconds -ge 2) {
      $lastAliveAt = $now
      if (-not [TvRemoteNative]::IsProcessAlive($ParentPid)) { break }
    }

    $msgOut = $null
    while ([TvRemoteNative]::OutQueue.TryDequeue([ref]$msgOut)) {
      Emit-Json $msgOut
    }

    $cmdLine = $null
    $micAction = ''
    $micMode = 'auto'
    while ($cmdQueue.TryDequeue([ref]$cmdLine)) {
      try {
        $cmd = $cmdLine | ConvertFrom-Json
      } catch { continue }
      switch ($cmd.cmd) {
        'quit' { $running = $false }
        'receiver_c' {
          [TvRemoteNative+ReceiverC]::SetEnabled(($cmd.enabled -eq $true -and $script:SelectedRevision -eq '011B'))
        }
        'minimize' {
          $ok = [TvRemoteNative]::MinimizeDshWindow($ParentPid)
          Emit-Json ('{"type":"minimize-result","ok":' + ($ok.ToString().ToLower()) + '}')
        }
        'summon' {
          $ok = [TvRemoteNative]::SummonDshWindow($ParentPid)
          Emit-Json ('{"type":"summon-result","ok":' + ($ok.ToString().ToLower()) + '}')
        }
        'mic_start' {
          $mode = [string]$cmd.micSource
          if (-not $mode) { $mode = 'auto' }
          $micAction = 'start'
          $micMode = $mode
        }
        'wave_stop' {
          if ($micAction -ne 'stop') { [TvRemoteNative]::StopWaveIn() }
        }
        'mic_stop' {
          $micAction = 'stop'
        }
      }
    }

    if ($micAction -eq 'stop' -or [TvRemoteNative]::AtvvClosePending) {
      [TvRemoteNative]::AtvvClosePending = $false
      [TvRemoteNative]::AtvvRecording = $false
      if ([TvRemoteNative]::AtvvStreamActive) {
        [TvRemoteNative]::AtvvStreamActive = $false
        $null = Send-AtvvBytes ([byte[]]@(0x0D))
      }
      [TvRemoteNative]::StopWaveIn()
    } elseif ($micAction -eq 'start') {
      $openCmd = if ([TvRemoteNative]::AtvvVersion -ge 1) { [byte[]]@(0x0C, 0x00, 0x02) } else { [byte[]]@(0x0C, 0x02) }
      $recentStop = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [System.Threading.Interlocked]::Read([ref][TvRemoteNative]::LastAtvvStopMs)) -le 400
      if ($micMode -eq 'remote-atvv') {
        [TvRemoteNative]::AtvvRecording = $true
        if (-not [TvRemoteNative]::AtvvStreamActive -and -not $recentStop) {
          [TvRemoteNative]::NoteMicOpenSent()
          $null = Send-AtvvBytes $openCmd
        }
      } elseif ($micMode -eq 'system-mic') {
        $null = [TvRemoteNative]::StartWaveIn()
      } else {
        [TvRemoteNative]::AtvvRecording = $true
        if ($script:AtvvRx) {
          if (-not [TvRemoteNative]::AtvvStreamActive -and -not $recentStop) {
            [TvRemoteNative]::NoteMicOpenSent()
            $null = Send-AtvvBytes $openCmd
          }
        } else {
          $null = [TvRemoteNative]::StartWaveIn()
        }
      }
    }

    if (!$running) { break }
    if ([TvRemoteNative]::ConsumeBleReinit() -and $script:BleDev -and $script:BleDev.ConnectionStatus -eq 1) {
      Open-RemoteServices $script:BleDev $script:BleMac $script:BleName
    }
    if ($script:BleDev -and $script:BleDev.ConnectionStatus -eq 1 -and ($now - $script:LastBatteryAt).TotalSeconds -ge 60) {
      Read-Battery
    }
    if (($now - $lastRescanAt).TotalSeconds -ge 4 -and (-not [TvRemoteNative]::Col02Open -or -not $script:BleDev -or ($script:BleDev.ConnectionStatus -eq 1 -and -not $script:AtvvHandshakeOk))) {
      $lastRescanAt = $now
      if (-not [TvRemoteNative]::Col02Open) {
        $found = Find-ColPath ([TvRemoteNative]::TargetVid) ([TvRemoteNative]::TargetPid) 'COL02'
        if ($found) {
          [TvRemoteNative]::Col02Path = $found
        }
        $found04 = Find-ColPath ([TvRemoteNative]::TargetVid) ([TvRemoteNative]::TargetPid) 'COL04'
        if ($found04) { [TvRemoteNative]::Col04Path = $found04 }
        $found05 = Find-ColPath ([TvRemoteNative]::TargetVid) ([TvRemoteNative]::TargetPid) 'COL05'
        if ($found05) { [TvRemoteNative]::Col05Path = $found05 }
      }
      if (-not $script:BleDev) {
        Init-Ble $script:SelectedAddress 'Chromecast Remote'
      } elseif ($script:BleDev.ConnectionStatus -eq 1 -and -not $script:AtvvHandshakeOk -and -not [TvRemoteNative]::AtvvRecording) {
        Open-RemoteServices $script:BleDev $script:BleMac $script:BleName
      }
    }
    if (($now - $lastDiagAt).TotalSeconds -ge 1) {
      $lastDiagAt = $now
      if ([TvRemoteNative+ReceiverC]::Enabled) { Update-SelectedReceiver }
      [long]$tot = [TvRemoteNative]::TotalRawFrames
      [long]$mat = [TvRemoteNative]::MatchedRawFrames
      $consumerStats = ',"consumerReports":' + [TvRemoteNative]::ConsumerReports
      $consumerStats += ',"cRequests":' + [TvRemoteNative+ReceiverC]::Requests + ',"cMatched263":' + [TvRemoteNative+ReceiverC]::Matched263 + ',"cMatched402":' + [TvRemoteNative+ReceiverC]::Matched402 + ',"cQueryFailures":' + [TvRemoteNative+ReceiverC]::QueryFailures
      $consumerStats += ',"remote402Packets":' + [TvRemoteNative+ReceiverC]::Packets + ',"remote402Short":' + [TvRemoteNative+ReceiverC]::Short + ',"remote402Unknown":' + [TvRemoteNative+ReceiverC]::Unknown + ',"remote402Keys":' + [TvRemoteNative+ReceiverC]::Downs + ',"remote402Malformed":' + [TvRemoteNative+ReceiverC]::Malformed
      $consumerStats += ',"directReady":' + ([int][TvRemoteNative]::DirectReady) + ',"directAcquires":' + [TvRemoteNative]::DirectAcquires + ',"directEvents":' + [TvRemoteNative]::DirectEvents + ',"directRejected":' + [TvRemoteNative]::DirectRejected
      $consumerStats += ',"directReads":' + [TvRemoteNative]::DirectReads + ',"directHits":' + [TvRemoteNative]::DirectHits + ',"directErrors":' + [TvRemoteNative]::DirectErrors
      if ($tot -ne $lastTotalRaw -or $mat -ne $lastMatchedRaw -or $consumerStats -ne $lastConsumerStats) {
        $lastConsumerStats = $consumerStats
        $lastTotalRaw = $tot
        $lastMatchedRaw = $mat
        Emit-Json ('{"type":"diag-counters","totalRaw":' + $tot + ',"matchedRaw":' + $mat + $consumerStats + '}')
      }
    }

    Start-Sleep -Milliseconds 12
  }
} finally {
  [TvRemoteNative+ReceiverC]::SetEnabled($false)
  $lastMessage=$null
  while ([TvRemoteNative]::OutQueue.TryDequeue([ref]$lastMessage)) {
    if ($lastMessage -match '^\{"type":"c-(owned|release)"') { Emit-Json $lastMessage }
  }
  [TvRemoteNative]::AtvvRecording = $false
  if ($script:BleDev -and $script:ConnToken) {
    try { $script:BleDev.remove_ConnectionStatusChanged($script:ConnToken) } catch { }
  }
  Close-RemoteServices
  if ($script:BleDev) { try { [TvRemoteNative]::DisposeWinRt($script:BleDev) } catch {} }
  [TvRemoteNative]::Stop()
  try { $readerPs.Stop(); $readerRunspace.Close() } catch { }
}
`

// Keep bootstrap code constant. The shipped daemon is sent once as a single
// UTF-8 frame, followed by the original line-delimited control messages.
// Neither a writable script file nor an execution-policy override is needed.
const bootstrap = `[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); $src=[Console]::In.ReadLine(); if(!$src){exit 1}; $body=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($src)); & ([scriptblock]::Create($body)) -ParentPid ([int]$env:TVR_PARENT_PID)`

export function createWin32Helper({
  target,
  onEvent,
  onExit,
  parentPid = process.pid,
  launch = spawn,
} = {}) {
  let child = null
  let disposed = false
  let readyPromise = null
  const cleanup = new Set()

  function send(cmd) {
    if (!child || child.killed || !child.stdin?.writable) return false
    try {
      child.stdin.write(JSON.stringify(cmd) + '\n')
      return true
    } catch {
      return false
    }
  }

  async function start() {
    if (disposed || process.platform !== 'win32' || !/^[0-9A-F]{12}$/.test(target?.address || '') ||
        !/^[0-9A-F]{4}$/.test(target?.revision || '')) return false
    if (child) return true
    if (readyPromise) return readyPromise
    readyPromise = Promise.resolve().then(() => {
      if (disposed) return false
      const proc = launch(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
        '-NoProfile',
        '-NonInteractive',
        '-Command', bootstrap,
      ], {
        env: { ...process.env, TVR_PARENT_PID: String(parentPid), TVR_SELECTED_ADDRESS: target.address, TVR_SELECTED_REVISION: target.revision },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child = proc
      proc.stdin.on('error', () => {}) // a disconnect can race with a final control command
      proc.stdin.write(Buffer.from(DAEMON_PS1, 'utf8').toString('base64') + '\n')
      proc.once('error', () => {
        if (disposed || child !== proc) return
        child = readyPromise = null
        onEvent?.({ type: 'log', level: 'error', msg: 'Receiver unavailable' })
        onExit?.(null)
      })
      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
      const owned = new Set()
      rl.on('line', line => {
        if (!line) return
        let msg
        try { msg = JSON.parse(line) } catch { return }
        if (msg?.type === 'c-owned' || msg?.type === 'c-release') {
          if (/^AlpsDsh-Remote402-[0-9a-f]{32}$/.test(msg.name)) {
            if (msg.type === 'c-owned') owned.add(msg.name)
            else owned.delete(msg.name)
          }
          return
        }
        if (disposed || child !== proc) return
        if (typeof msg?.msg === 'string') msg.msg = msg.msg.replaceAll(new RegExp(target.address, 'ig'), '[remote]')
        onEvent?.(msg)
      })
      // A helper crash can leave a real-time logger behind. Only clean up
      // random names for which THIS process acknowledged ownership.
      const closed = new Promise(resolve => proc.once('close', async () => {
        const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'logman.exe')
        await Promise.all([...owned].map(name => new Promise(done => {
          execFile(exe, ['stop', name, '-ets'], { windowsHide: true, timeout: 4000 }, () => done())
        })))
        resolve()
      }))
      cleanup.add(closed)
      void closed.then(() => cleanup.delete(closed))
      proc.stderr.on('data', chunk => {
        const text = chunk.toString('utf8').trim()
        if (text && !disposed && child === proc) onEvent?.({ type: 'log', level: 'warn', msg: 'Receiver reported a Windows error' })
      })
      proc.once('exit', code => {
        if (child !== proc) return // an intentional stop already owns its replacement
        child = null
        readyPromise = null
        if (!disposed) onExit?.(code)
      })
      return true
    }).catch(err => {
      readyPromise = null
      onEvent?.({ type: 'log', level: 'error', msg: err instanceof Error ? err.message : String(err) })
      return false
    })
    return readyPromise
  }

  async function stopChild() {
    if (!child && readyPromise) await readyPromise
    if (!child) return
    const proc = child
    child = null
    readyPromise = null
    await new Promise(resolve => {
      const force = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch {}
        resolve()
      }, 5000)
      proc.once('exit', () => { clearTimeout(force); resolve() })
      try {
        proc.stdin.write('{"cmd":"quit"}\n')
        proc.stdin.end()
      } catch {
        try { proc.kill() } catch {}
      }
    })
  }

  async function restart() {
    if (disposed || process.platform !== 'win32') return false
    await stopChild()
    await Promise.allSettled([...cleanup])
    return start()
  }

  async function dispose() {
    disposed = true
    await stopChild()
    await Promise.allSettled([...cleanup])
  }

  return {
    start,
    restart,
    send,
    summon: () => send({ cmd: 'summon' }),
    minimize: () => send({ cmd: 'minimize' }),
    startMic: micSource => send({ cmd: 'mic_start', micSource }),
    stopMic: () => send({ cmd: 'mic_stop' }),
    stopWaveIn: () => send({ cmd: 'wave_stop' }),
    dispose,
  }
}
