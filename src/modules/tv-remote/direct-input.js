// Embedded in TvRemoteNative. Windows SDK dinput.h, DirectInput 8 Unicode,
// x64 only. No DLL, toolchain, controller driver or user setup to distribute.
export const DIRECT_INPUT_CS = String.raw`
    private static Thread directThread;
    private static readonly ManualResetEvent directStop = new ManualResetEvent(false);
    private static int directEpoch;
    private static readonly AutoResetEvent directChanged = new AutoResetEvent(false);
    public static volatile bool DirectReady;
    public static long DirectAcquires, DirectEvents, DirectRejected, DirectReads, DirectHits, DirectErrors;

    private static void InvalidateDirect() {
        Interlocked.Increment(ref directEpoch);
        directChanged.Set();
    }

    // DirectInput state is the selected device's local 16-byte view. Unlike
    // GET_INPUT_REPORT it does not request another value from the peripheral.
    // Refresh lineage on focus changes, not on each read. A real transition is
    // verified again before dispatch, even while the same window stays active.
    private sealed class DirectFocus {
        private IntPtr lastWindow;
        private long checkedAt;
        private bool active;
        internal bool AllowsState() {
            if (ProbeOnly || Stopping || !BleOnline || WaveRecording || AtvvRecording || AtvvStreamActive ||
                AgeMs(Interlocked.Read(ref LastConsumerReport))<1200) return false;
            IntPtr window=GetForegroundWindow();
            if (window==IntPtr.Zero) return false;
            if (window!=lastWindow || AgeMs(checkedAt)>2000) {
                lastWindow=window;
                checkedAt=Stopwatch.GetTimestamp();
                active=IsDshForeground();
            }
            return active;
        }
    }
    private static readonly ushort[] directUsages = {
        0x42,0x43,0x44,0x45,0x41,0x224,0x223,0xE2,0xE9,0xEA,0x77,0x78,0x19E,0x189
    };

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DiEnum(IntPtr info, IntPtr context);

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("BF798031-483A-4DA2-AA99-5D64ED369700")]
    private interface DiApi {
        [PreserveSig] int CreateDevice(ref Guid instance, out DiDevice device, IntPtr outer);
        [PreserveSig] int EnumDevices(uint kind, IntPtr callback, IntPtr context, uint flags);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("54D41081-DC15-4833-A41B-748F73A38179")]
    private interface DiDevice {
        [PreserveSig] int GetCapabilities(IntPtr caps);
        [PreserveSig] int EnumObjects(IntPtr callback, IntPtr context, uint flags);
        [PreserveSig] int GetProperty(IntPtr property, IntPtr data);
        [PreserveSig] int SetProperty(IntPtr property, ref DiProperty data);
        [PreserveSig] int Acquire();
        [PreserveSig] int Unacquire();
        [PreserveSig] int GetDeviceState(uint bytes, IntPtr state);
        [PreserveSig] int GetDeviceData(uint bytes, IntPtr events, ref uint count, uint flags);
        [PreserveSig] int SetDataFormat(ref DiFormat format);
        [PreserveSig] int SetEventNotification(IntPtr handle);
        [PreserveSig] int SetCooperativeLevel(IntPtr hwnd, uint flags);
        [PreserveSig] int GetObjectInfo(IntPtr info, uint offset, uint how);
    }
    [DllImport("dinput8.dll", ExactSpelling=true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int DirectInput8Create(IntPtr instance, uint version, ref Guid iid, out DiApi api, IntPtr outer);
    [StructLayout(LayoutKind.Sequential)]
    private struct DiProperty { public uint Size, Header, Object, How, Value; }
    [StructLayout(LayoutKind.Sequential)]
    private struct DiFormat { public uint Size, ItemSize, Flags, DataSize, Count; public IntPtr Items; }
    [StructLayout(LayoutKind.Sequential)]
    private struct DiItem { public IntPtr TypeGuid; public uint Offset, Type, Flags; }

    // Match the full interface path chosen by the paired-device inventory.
    // Never Acquire the system keyboard, mouse, joystick or another remote.
    private static DiDevice FindDirect(DiApi api, string path) {
        if (!Is011bConsumer(path) || !MatchesTargetDevice(path)) return null;
        DiDevice result=null;
        bool ambiguous=false;
        DiEnum match=delegate(IntPtr info, IntPtr context) {
            DiDevice candidate=null;
            IntPtr property=IntPtr.Zero;
            try {
                // DIDEVICEINSTANCEW: guidProduct.Data1 and top-level usage.
                if (Marshal.ReadInt32(info)<1100 || Marshal.ReadInt16(info,1096)!=12 ||
                    Marshal.ReadInt16(info,1098)!=1 || (uint)Marshal.ReadInt32(info,20)!=0x945018D1u) return 1;
                Guid instance=(Guid)Marshal.PtrToStructure(IntPtr.Add(info,4),typeof(Guid));
                if (api.CreateDevice(ref instance,out candidate,IntPtr.Zero)!=0 || candidate==null) return 1;
                property=Marshal.AllocHGlobal(552);
                Marshal.Copy(new byte[552],0,property,552);
                Marshal.WriteInt32(property,552);
                Marshal.WriteInt32(property,4,16);
                if (candidate.GetProperty(new IntPtr(12),property)!=0) return 1; // DIPROP_GUIDANDPATH
                string actual=Marshal.PtrToStringUni(IntPtr.Add(property,32),260).TrimEnd('\0');
                if (!String.Equals(path,actual,StringComparison.OrdinalIgnoreCase)) return 1;
                if (result!=null) { ambiguous=true; return 0; }
                result=candidate;
                candidate=null;
                return 1;
            } catch { ambiguous=true; return 0; }
            finally {
                if (candidate!=null) Marshal.ReleaseComObject(candidate);
                if (property!=IntPtr.Zero) Marshal.FreeHGlobal(property);
            }
        };
        // These COM methods accept native stdcall pointers, not IDispatch.
        int status=api.EnumDevices(0,Marshal.GetFunctionPointerForDelegate(match),IntPtr.Zero,1);
        GC.KeepAlive(match);
        if (status!=0 || ambiguous) {
            if (result!=null) Marshal.ReleaseComObject(result);
            return null;
        }
        return result;
    }

    private static int DirectIndex(IntPtr obj) {
        // DIDEVICEOBJECTINSTANCEW layout includes a 260-character name.
        if (Marshal.ReadInt32(obj)<576 || Marshal.ReadInt16(obj,564)!=12 ||
            Marshal.ReadInt16(obj,574)!=2 || (Marshal.ReadInt32(obj,24)&12)==0) return -1;
        return Array.IndexOf(directUsages,(ushort)Marshal.ReadInt16(obj,566));
    }

    private static bool ConfigureDirect(DiDevice device) {
        var types=new uint[directUsages.Length];
        bool duplicate=false;
        DiEnum collect=delegate(IntPtr obj, IntPtr context) {
            int i=DirectIndex(obj);
            if (i<0) return 1;
            if (types[i]!=0) { duplicate=true;return 0; }
            types[i]=(uint)Marshal.ReadInt32(obj,24);
            return 1;
        };
        int status=device.EnumObjects(Marshal.GetFunctionPointerForDelegate(collect),IntPtr.Zero,12);
        GC.KeepAlive(collect);
        if (status!=0 || duplicate || Array.IndexOf(types,0u)!=-1) return false;
        int stride=Marshal.SizeOf(typeof(DiItem));
        IntPtr items=Marshal.AllocHGlobal(types.Length*stride);
        IntPtr check=IntPtr.Zero;
        try {
            for(int i=0;i<types.Length;i++) Marshal.StructureToPtr(new DiItem {Offset=(uint)i,Type=types[i]},IntPtr.Add(items,i*stride),false);
            var format=new DiFormat {Size=(uint)Marshal.SizeOf(typeof(DiFormat)),ItemSize=(uint)stride,Flags=1,DataSize=16,Count=(uint)types.Length,Items=items};
            if(device.SetDataFormat(ref format)!=0) return false;
            check=Marshal.AllocHGlobal(576);
            for (int i=0;i<types.Length;i++) {
                Marshal.WriteInt32(check,576);
                if (device.GetObjectInfo(check,(uint)i,1)!=0 || DirectIndex(check)!=i) return false;
            }
        } finally {
            if(check!=IntPtr.Zero) Marshal.FreeHGlobal(check);
            Marshal.FreeHGlobal(items);
        }
        // Nonexclusive + background is required for a windowless receiver.
        // The same per-press DSH foreground policy applies as for COL02.
        var prop=new DiProperty {Size=20,Header=16,Value=64};
        return device.SetCooperativeLevel(IntPtr.Zero,10)==0 && device.SetProperty(new IntPtr(1),ref prop)==0;
    }

    private sealed class DirectEdges {
        internal ushort held;
        internal long since;
        internal bool Accept(int index, uint data, long ts, bool foreground) {
            if (index<0 || index>=directUsages.Length || (data!=0 && data!=128)) return false;
            ushort usage=directUsages[index];
            bool down=data!=0;
            if (down && held==usage) return true;
            if (!down && held==0) return true;
            if ((down && held!=0) || (!down && held!=usage)) return false;
            held=down ? usage : (ushort)0;
            since=Stopwatch.GetTimestamp();
            Emit(string.Format("{{\"type\":\"key\",\"source\":\"direct-input\",\"edge\":\"{0}\",\"page\":12,\"usage\":{1},\"dshForeground\":{2},\"ts\":{3}}}",
                down ? "down" : "up",usage,foreground ? "true" : "false",ts));
            return true;
        }
    }

    // The format contains exactly the verified fourteen selectors. Only a
    // lone direction may enter the existing restricted sampled-input path.
    private static int StateDirection(IntPtr state) {
        int found=0;
        for (int i=0;i<directUsages.Length;i++) {
            byte value=Marshal.ReadByte(state,i);
            if (value==0) continue;
            if (value!=128 || i>=4 || found!=0) return -1;
            found=directUsages[i];
        }
        return found;
    }

    private sealed class DirectSample {
        internal int held;
        internal long since;
        internal bool announced;
        private void Send(int usage, bool down) {
            Emit(string.Format("{{\"type\":\"key\",\"source\":\"hid-poll\",\"edge\":\"{0}\",\"page\":12,\"usage\":{1},\"dshForeground\":true,\"ts\":{2}}}",
                down ? "down" : "up",usage,DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        }
        internal void Cancel() {
            if (announced) Emit("{\"type\":\"snapshot-cancel\"}");
            announced=false;
            held=0;
        }
        internal void Update(int usage) {
            // Prefer the native queue. A short state-only press is emitted
            // only on a real return to neutral. Held keys get a grace period.
            if (usage==held) {
                if (held!=0 && !announced && AgeMs(since)>=90) { Send(held,true); announced=true; }
                return;
            }
            if (usage<0 || (held!=0 && usage!=0) || (usage!=0 && (usage<0x42 || usage>0x45))) { Cancel(); return; }
            if (usage==0) {
                if (!announced) Send(held,true);
                Send(held,false);
                announced=false;
            }
            held=usage;
            if (held!=0) {
                since=Stopwatch.GetTimestamp();
                Interlocked.Increment(ref DirectHits);
            }
        }
    }

    private static bool RunDirectSession(string path, int epoch, int checkMs) {
        DiApi api=null;
        DiDevice device=null;
        IntPtr events=IntPtr.Zero;
        bool acquired=false, notified=false, announced=false;
        var signal=new AutoResetEvent(false);
        var sample=new DirectSample();
        try {
            Guid iid=typeof(DiApi).GUID;
            if (DirectInput8Create(GetModuleHandle(null),0x0800,ref iid,out api,IntPtr.Zero)!=0 || api==null) return false;
            device=FindDirect(api,path);
            if (device==null || !ConfigureDirect(device)) return false;
            notified=device.SetEventNotification(signal.SafeWaitHandle.DangerousGetHandle())==0;
            if (!notified || device.Acquire()<0) return false;
            acquired=true;
            const int stride=24; // DIDEVICEOBJECTDATA on x64
            events=Marshal.AllocHGlobal(64*stride);
            uint count=64;
            // Discard anything from before the lease, including a held OK.
            // DirectInput expects LPVOID, not a COM SAFEARRAY. Reuse the
            // unmanaged event buffer for this initial 16-byte state only.
            if (device.GetDeviceData(stride,events,ref count,0)!=0 || device.GetDeviceState(16,events)!=0) return false;
            for (int index=0;index<directUsages.Length;index++) if (Marshal.ReadByte(events,index)!=0) return false;
            if (Stopping || epoch!=Volatile.Read(ref directEpoch) || path!=Col02Path) return false;
            var handles=new WaitHandle[]{directStop,signal,directChanged};
            var edges=new DirectEdges();
            var focus=new DirectFocus();
            long start=Stopwatch.GetTimestamp();
            bool buffered=false;
            bool neutral=false;
            announced=true;
            DirectReady=true;
            Interlocked.Increment(ref DirectAcquires);
            Emit("{\"type\":\"status\",\"channel\":\"direct-input\",\"ok\":true}");
            while (!Stopping && epoch==Volatile.Read(ref directEpoch) && path==Col02Path) {
                if (checkMs>0 && AgeMs(start)>=checkMs) return true;
                bool sampling=!buffered && focus.AllowsState();
                if (!sampling) { sample.Cancel(); neutral=false; }
                int wait=WaitHandle.WaitAny(handles,sampling ? 32 : 250);
                if (wait==0 || Stopping || epoch!=Volatile.Read(ref directEpoch) || path!=Col02Path) break;
                if (edges.held!=0 && AgeMs(edges.since)>10000) break;
                // DI_BUFFEROVERFLOW is nonnegative. Never replay an incomplete batch.
                count=64;
                if (device.GetDeviceData(stride,events,ref count,0)!=0 || count>64) { Interlocked.Increment(ref DirectErrors); break; }
                if (count!=0) {
                    Interlocked.Add(ref DirectEvents,count);
                    sample.Cancel();
                    buffered=true;
                }
                for(int i=0;i<count;i++) {
                    IntPtr e=IntPtr.Add(events,i*stride);
                    uint age=unchecked((uint)Environment.TickCount-(uint)Marshal.ReadInt32(e,8));
                    if (Stopping || epoch!=Volatile.Read(ref directEpoch) || path!=Col02Path) return false;
                    if (age>350 || !edges.Accept(Marshal.ReadInt32(e),unchecked((uint)Marshal.ReadInt32(e,4)),
                        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()-age, !ProbeOnly && IsDshForeground())) {
                        Interlocked.Increment(ref DirectRejected);
                        return false;
                    }
                }
                if (buffered || !sampling) continue;
                if (!focus.AllowsState() || (sample.held!=0 && AgeMs(sample.since)>8000)) {
                    sample.Cancel(); neutral=false; continue;
                }
                if (device.GetDeviceState(16,events)!=0) { Interlocked.Increment(ref DirectErrors); break; }
                Interlocked.Increment(ref DirectReads);
                int direction=StateDirection(events);
                if (epoch!=Volatile.Read(ref directEpoch) || !focus.AllowsState() ||
                    (direction!=sample.held && !IsDshForeground())) {
                    sample.Cancel(); neutral=false; continue;
                }
                if (!neutral) { neutral=direction==0; continue; }
                if (direction<0 || (sample.held!=0 && direction!=0 && direction!=sample.held)) {
                    sample.Cancel(); neutral=false; continue;
                }
                sample.Update(direction);
            }
            return false;
        } finally {
            DirectReady=false;
            sample.Cancel();
            if (announced) Emit("{\"type\":\"status\",\"channel\":\"direct-input\",\"ok\":false}");
            if (events!=IntPtr.Zero) Marshal.FreeHGlobal(events);
            try { if (acquired) device.Unacquire(); }
            finally {
                try { if (notified) device.SetEventNotification(IntPtr.Zero); }
                finally {
                    try { if (device!=null) Marshal.ReleaseComObject(device); }
                    finally {
                        try { if (api!=null) Marshal.ReleaseComObject(api); }
                        finally { signal.Dispose(); }
                    }
                }
            }
        }
    }

    private static void RunDirectLoop() {
        while (!Stopping) {
            string path=Col02Path;
            // An independent shared HID file can fail even if DirectInput has
            // acquired this exact collection. Never require both to be open.
            if (BleOnline && Is011bConsumer(path) && MatchesTargetDevice(path)) {
                int epoch=Volatile.Read(ref directEpoch);
                long opened=Interlocked.Read(ref DirectAcquires);
                try {
                    RunDirectSession(path,epoch,0);
                    if (!Stopping && epoch==Volatile.Read(ref directEpoch) && opened==Interlocked.Read(ref DirectAcquires)) Interlocked.Increment(ref DirectErrors);
                } catch (Exception) { Interlocked.Increment(ref DirectErrors); }
            }
            if (directStop.WaitOne(3000)) break;
        }
    }
`
