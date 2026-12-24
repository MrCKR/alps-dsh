// Offline fixtures and the separate developer probe only. Never imported by the product.
export const LAB_CS = String.raw`
    public static volatile ushort TargetBleConnHandle = 0;
    public static volatile ushort HogpMinHandle = 35;
    public static volatile ushort HogpMaxHandle = 73;
    public static volatile ushort Ae42ValH = 78;
    public static volatile ushort AtvvTxValH = 82;
    public static volatile ushort AtvvRxValH = 84;
    public static volatile ushort AtvvCtlValH = 87;
    public static volatile ushort Bfc5ValH = 99;
    public static long HeaderOnlyFrames = 0;
    public static long Remote402Packets, Remote402Short, Remote402Unknown, Remote402Keys;
    public static long Remote264Keys, Remote402Malformed;
    private static volatile int RemoteStream;
    public static volatile ushort Verified402Handle;
    private static byte[] BindingMarker;
    private static long MarkerStart;
    private static ushort Held402Usage;
    private static long Held402Since;
    private static readonly Guid BthPortGuid = new Guid("8a1f9517-3a8c-4a9e-a018-4f17a200f277");
    private static readonly object EtwStateLock = new object();
    // hidclass.h: IOCTL_HID_GET_INPUT_REPORT = HID_OUT_CTL_CODE(104).
    // The first byte is supplied by the caller, NOT proof of a returned value.
    private const uint GetInputReportCode = (11u << 16) | (104u << 2) | 2u;
    private static bool ReadConsumerSnapshot(IntPtr handle, out byte[] data, out int actual) {
        data = new byte[] { 2, 0xFE, 0xFF, 0xFF };
        return DeviceIoControl(handle, GetInputReportCode, IntPtr.Zero, 0, data, 4, out actual, IntPtr.Zero);
    }

    private static byte[] CompleteSnapshot(byte[] data, int actual) {
        if (actual < 3 || actual > 4 || data == null || data.Length != 4 || data[0] != 2) return null;
        byte[] full = NormalizeConsumerReport(data, actual, 4);
        if (!Valid011bReport(full) || full[3] != 0) return null;
        ushort usage = (ushort)(full[1] | (full[2] << 8));
        return usage == 0 || IsRemoteUsage(usage) ? full : null;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ETW_EVENT_HEADER {
        public ushort Size;
        public ushort HeaderType;
        public ushort Flags;
        public ushort EventProperty;
        public uint ThreadId;
        public uint ProcessId;
        public long TimeStamp;
        public Guid ProviderId;
        public ushort Id;
        public byte Version;
        public byte Channel;
        public byte Level;
        public byte Opcode;
        public ushort Task;
        public ulong Keyword;
        public uint KernelTime;
        public uint UserTime;
        public Guid ActivityId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ETW_BUFFER_CONTEXT {
        public byte ProcessorNumber;
        public byte Alignment;
        public ushort LoggerId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ETW_EVENT_RECORD {
        public ETW_EVENT_HEADER EventHeader;
        public ETW_BUFFER_CONTEXT BufferContext;
        public ushort ExtendedDataCount;
        public ushort UserDataLength;
        public IntPtr ExtendedData;
        public IntPtr UserData;
        public IntPtr UserContext;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void EtwEventRecordCallback(IntPtr recordPtr);

    // Windows SDK EVENT_FILTER_DESCRIPTOR / ENABLE_TRACE_PARAMETERS v2.
    // The provider filter reduces volume; it cannot select a Bluetooth peer.
    // Verify the peer again before inspecting the Consumer value itself.
    [StructLayout(LayoutKind.Sequential)]
    private struct FilterDescriptor {
        public ulong Ptr;
        public uint Size, Type;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TraceParameters {
        public uint Version, EnableProperty, ControlFlags;
        public Guid SourceId;
        public IntPtr Descriptors;
        public uint Count;
    }
    private static uint EnableRemoteEvents(ulong session) {
        // EVENT_FILTER_EVENT_ID: FilterIn=true, reserved, count, 3 USHORT ids.
        short[] filter = { 1, 3, 263, 264, 402 };
        IntPtr ids = IntPtr.Zero, desc = IntPtr.Zero, param = IntPtr.Zero;
        try {
            ids = Marshal.AllocHGlobal(filter.Length * 2);
            Marshal.Copy(filter, 0, ids, filter.Length);
            desc = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FilterDescriptor)));
            Marshal.StructureToPtr(new FilterDescriptor {
                Ptr = (ulong)ids.ToInt64(), Size = (uint)(filter.Length * 2), Type = 0x80000200u
            }, desc, false);
            param = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(TraceParameters)));
            Marshal.StructureToPtr(new TraceParameters { Version = 2, Descriptors = desc, Count = 1 }, param, false);
            Guid provider = BthPortGuid;
            // Only L2CAP and HCI, level Information. No unfiltered retry.
            return EnableTraceEx2(session, ref provider, 1u, 4, 0xC000000000000000UL, 0UL, 3000u, param);
        } finally {
            if (param != IntPtr.Zero) Marshal.FreeHGlobal(param);
            if (desc != IntPtr.Zero) Marshal.FreeHGlobal(desc);
            if (ids != IntPtr.Zero) Marshal.FreeHGlobal(ids);
        }
    }

    private static IntPtr AllocTraceProps(int totalBytes) {
        IntPtr p = Marshal.AllocHGlobal(totalBytes);
        for (int i = 0; i < totalBytes; i++) Marshal.WriteByte(p, i, 0);
        Marshal.WriteInt32(p, 0, totalBytes);      // Wnode.BufferSize
        Marshal.WriteInt32(p, 40, 1);              // Wnode.ClientContext = QPC
        Marshal.WriteInt32(p, 44, 0x00020000);     // Wnode.Flags = WNODE_FLAG_TRACED_GUID
        Marshal.WriteInt32(p, 48, 4);              // BufferSize (KB)
        Marshal.WriteInt32(p, 52, 4);              // MinimumBuffers
        Marshal.WriteInt32(p, 56, 16);             // MaximumBuffers
        Marshal.WriteInt32(p, 64, 0x00000100);     // LogFileMode = EVENT_TRACE_REAL_TIME_MODE
        Marshal.WriteInt32(p, 68, 1);              // FlushTimer (s)
        Marshal.WriteInt32(p, 116, 120);           // LoggerNameOffset
        return p;
    }

    private static bool IsJieliRemote() {
        string path = Col02Path, mac = BleMac;
        return TargetVid == "18d1" && TargetPid == "9450" && mac != null && mac.Length == 12
            && path != null && path.IndexOf("_dev_vid&0218d1_pid&9450_rev&011b_" + mac + "&col02#", StringComparison.OrdinalIgnoreCase) >= 0
            && HogpMinHandle <= 43 && HogpMaxHandle >= 43 && AtvvRxValH != 43 && AtvvCtlValH != 43;
    }

    // A fresh, read-only service discovery on the chosen WinRT device. The
    // random ATT UUID is unique to this request; a connection number alone
    // (or another device with the same layout) is not a device identity.
    public static Guid BeginRemoteProbe() {
        if (!IsJieliRemote()) return Guid.Empty;
        var uuid = Guid.NewGuid();
        string hex = uuid.ToString("N");
        var marker = new byte[16];
        for (int i = 0; i < 16; i++) marker[i] = Convert.ToByte(hex.Substring(30 - 2*i, 2), 16);
        lock (EtwStateLock) {
            BindingMarker = marker;
            MarkerStart = Stopwatch.GetTimestamp();
        }
        return uuid;
    }

    private static void CheckRemoteProbe(IntPtr acl, int size) {
        if (size != 31 || Marshal.ReadInt16(acl, 2) != 27 || Marshal.ReadInt16(acl, 4) != 23
            || Marshal.ReadInt16(acl, 6) != 4 || Marshal.ReadByte(acl, 8) != 6
            || Marshal.ReadInt16(acl, 9) != 1 || Marshal.ReadInt16(acl, 11) != -1 || Marshal.ReadInt16(acl, 13) != 0x2800) return;
        lock (EtwStateLock) {
            if (BindingMarker == null || AgeMs(MarkerStart) > 5000 || !IsJieliRemote()) return;
            for (int i = 0; i < 16; i++) if (Marshal.ReadByte(acl, 15+i) != BindingMarker[i]) return;
            ushort conn = (ushort)(Marshal.ReadInt16(acl, 0) & 0xFFF);
            if (conn == 0 || (TargetBleConnHandle != 0 && TargetBleConnHandle != conn)) return;
            BindingMarker = null;
            Verified402Handle = TargetBleConnHandle = conn;
            Emit("{\"type\":\"status\",\"channel\":\"remote-402\",\"ok\":true}");
        }
    }

    private static bool IsRemoteUsage(ushort usage) {
        switch (usage) {
            case 0x41: case 0x42: case 0x43: case 0x44: case 0x45:
            case 0x223: case 0x224: case 0xE2: case 0xE9: case 0xEA:
            case 0x77: case 0x78: case 0x19E: case 0x89: case 0x189: return true;
            default: return false;
        }
    }

    private static void AbortRemotePress(bool invalidatePending = false) {
        if (Held402Usage == 0 && !invalidatePending) return;
        Held402Usage = 0;
        Emit("{\"type\":\"remote-402-cancel\"}");
    }

    public static void ExpireRemotePress() {
        lock (EtwStateLock) {
            if (Held402Usage != 0 && AgeMs(Held402Since) >= 10000) AbortRemotePress();
        }
    }

    // Windows BTHPORT event 402 v0: BIP_Type, BIP_DataLen and BIP_Data.
    // Inspect only the verified model's Consumer Control notification. In
    // particular never forward arbitrary HID, keyboard, battery or audio data.
    private static void ReadRemote402(IntPtr ud, int size) {
        if (size < 8) return;
        byte type = Marshal.ReadByte(ud, 3);
        int n = Marshal.ReadInt32(ud, 4);
        if (n < 4 || n != size - 8) return;
        IntPtr acl = IntPtr.Add(ud, 8);
        if (type == 4) { CheckRemoteProbe(acl, n); return; }
        if (type == 2) {
            if (n >= 6 && Marshal.ReadByte(acl, 0) == 5 && Marshal.ReadByte(acl, 2) == 0) {
                ushort h = (ushort)(Marshal.ReadInt16(acl, 3) & 0xFFF);
                if (h != 0 && h == TargetBleConnHandle) {
                    TargetBleConnHandle = 0;
                    ClearHeldEtwKeys();
                }
            }
            return;
        }
        if (type == 3) ReadRemoteNotification(acl,n,402);
    }

    // Accept only complete notifications from the exact verified 011B input
    // channel. Never combine two event sources into one physical gesture.
    private static void ReadRemoteNotification(IntPtr acl, int n, int stream) {
        if (Verified402Handle == 0 || n < 4 || (stream != 402 && stream != 264)) return;
        ushort flags = (ushort)Marshal.ReadInt16(acl, 0);
        ushort conn = (ushort)(flags & 0xFFF);
        if (conn == 0 || conn != Verified402Handle || conn != TargetBleConnHandle || !IsJieliRemote()) return;
        if (stream == 402) Interlocked.Increment(ref Remote402Packets);
        if (n < 11 || (flags & 0xD000) != 0 || Marshal.ReadInt16(acl, 6) != 4) return;
        byte op = Marshal.ReadByte(acl, 8);
        if ((op != 0x1B && op != 0x1D) || Marshal.ReadInt16(acl, 9) != 43) return;
        int attSize = (ushort)Marshal.ReadInt16(acl, 4);
        lock (EtwStateLock) {
            if (conn != Verified402Handle || conn != TargetBleConnHandle) return;
            if ((attSize != 5 && attSize != 6) || Marshal.ReadInt16(acl, 2) != attSize+4 || n != attSize+8) {
                if (stream == 402) {
                    if (n == 11 && attSize > 3) Interlocked.Increment(ref Remote402Short);
                    else Interlocked.Increment(ref Remote402Malformed);
                }
                if (RemoteStream == stream) AbortRemotePress(true);
                return;
            }
            if (RemoteStream != 0 && RemoteStream != stream) return;
            // 2908=02 01 supplies the report ID separately. An ATT value
            // beginning with 02 is not an ID-prefixed HID buffer.
            ushort usage = (ushort)Marshal.ReadInt16(acl, 11);
            if ((attSize == 6 && Marshal.ReadByte(acl, 13) != 0) || (usage != 0 && !IsRemoteUsage(usage))) {
                if (stream == 402) Interlocked.Increment(ref Remote402Unknown);
                if (RemoteStream == stream) AbortRemotePress(true);
                return;
            }
            if (usage == Held402Usage) return;
            if (usage != 0 && Held402Usage != 0) AbortRemotePress();
            ushort code = usage == 0 ? Held402Usage : usage;
            Held402Usage = usage;
            if (usage != 0) {
                Held402Since = Stopwatch.GetTimestamp();
                RemoteStream = stream;
                if (stream == 402) Interlocked.Increment(ref Remote402Keys);
                else Interlocked.Increment(ref Remote264Keys);
            }
            Interlocked.Increment(ref MatchedRawFrames);
            Emit(string.Format("{{\"type\":\"key\",\"source\":\"bth-402\",\"stream\":{4},\"edge\":\"{0}\",\"page\":12,\"usage\":{1},\"dshForeground\":{2},\"ts\":{3}}}",
                usage == 0 ? "up" : "down", code, !ProbeOnly && IsDshForeground() ? "true" : "false", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), stream));
        }
    }

    private static void ClearHeldEtwKeys() {
        lock (EtwStateLock) {
            BindingMarker = null;
            if (Verified402Handle != 0) {
                AbortRemotePress(true);
                Emit("{\"type\":\"status\",\"channel\":\"remote-402\",\"ok\":false}");
            }
            Verified402Handle = 0;
            RemoteStream = 0;
        }
    }

    private static void OnEtwEventRecord(IntPtr recordPtr) {
        try {
            if (Stopping || recordPtr == IntPtr.Zero) return;
            var rec = (ETW_EVENT_RECORD)Marshal.PtrToStructure(recordPtr, typeof(ETW_EVENT_RECORD));
            if (rec.EventHeader.ProviderId != BthPortGuid) return;
            IntPtr ud = rec.UserData;
            int udLen = rec.UserDataLength;
            if (ud == IntPtr.Zero || udLen <= 0) return;
            ushort id = rec.EventHeader.Id;
            if (id == 402) {
                if (rec.EventHeader.Version == 0) ReadRemote402(ud, udLen);
                return;
            }
            if ((id != 263 && id != 264) || rec.EventHeader.Version != 0) return;
            if (udLen < 17) return;
            byte flag = Marshal.ReadByte(ud, 0);
            if (id == 263 && flag != 1) return;
            ushort rawLen = (ushort)Marshal.ReadInt16(ud, 15);
            if (rawLen < 4 || 17 + rawLen != udLen) return;
            // No generic HID/keyboard reassembly. Audio and vendor callbacks
            // come only from the selected WinRT device.
            if (ProbeOnly || TargetRevision == "011B") {
                IntPtr frame = IntPtr.Add(ud, 17);
                if (id == 263) {
                    if (rawLen == 31) CheckRemoteProbe(frame, rawLen);
                    return;
                }
                if (Verified402Handle == 0 || TargetBleConnHandle != Verified402Handle || !IsJieliRemote()) return;
                if (rawLen == 11 && (Marshal.ReadInt16(frame,0) & 0xDFFF) == Verified402Handle &&
                    Marshal.ReadInt16(frame,6) == 4 && Marshal.ReadByte(frame,8) == 0x1B &&
                    Marshal.ReadInt16(frame,9) == 43 && Marshal.ReadInt16(frame,4) == 5) {
                    Interlocked.Increment(ref HeaderOnlyFrames);
                }
                ReadRemoteNotification(frame,rawLen,264);
                return;
            }
        } catch {
        }
    }

    [DllImport("sechost.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint StartTraceW(out ulong sessionHandle, string sessionName, IntPtr properties);
    [DllImport("sechost.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint ControlTraceW(ulong sessionHandle, string sessionName, IntPtr properties, uint controlCode);
    [DllImport("sechost.dll", SetLastError = true)] static extern uint EnableTraceEx2(ulong traceHandle, ref Guid providerId, uint controlCode, byte level, ulong matchAnyKeyword, ulong matchAllKeyword, uint timeout, IntPtr enableParameters);
    [DllImport("sechost.dll", EntryPoint = "OpenTraceW", SetLastError = true)] static extern ulong OpenTraceW(IntPtr logfilePtr);
    [DllImport("sechost.dll", SetLastError = true)] static extern uint ProcessTrace([In] ulong[] handleArray, uint handleCount, IntPtr startTime, IntPtr endTime);
    [DllImport("sechost.dll", SetLastError = true)] static extern uint CloseTrace(ulong traceHandle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(IntPtr h, uint code, IntPtr input, uint inSize, [In, Out] byte[] data, uint capacity, out int actual, IntPtr overlapped);
`
export const LAB_BIND = String.raw`
function Bind-RemoteButtons {
  if (-not $script:BleDev -or [TvRemoteNative]::Verified402Handle -ne 0) { return }
  try {
    $marker = [TvRemoteNative]::BeginRemoteProbe()
    if ($marker -eq [Guid]::Empty) { return }
    [Windows.Devices.Bluetooth.BluetoothCacheMode, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
    $query = $script:BleDev.GetGattServicesForUuidAsync($marker, [Windows.Devices.Bluetooth.BluetoothCacheMode]::Uncached)
    $null = Await-WinRt $query ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult])
  } catch {
    Emit-Json '{"type":"log","level":"warn","msg":"remote-402 discovery unavailable"}'
  }
}

`
