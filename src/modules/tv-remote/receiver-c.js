// Optional 011B input path, embedded in the existing helper. No registry
// changes, elevation, adapter operations, packet files, or third-party tools.
// ETW has no peer selector for 402. Filter by ID and wire length first;
// 263 is only a second view of our own outbound, random 31-byte marker.
export const RECEIVER_C_CS = String.raw`
    public static class ReceiverC {
        private static readonly Guid Provider=new Guid("8a1f9517-3a8c-4a9e-a018-4f17a200f277");
        private static readonly object gate=new object();
        private static readonly object lifecycle=new object();
        private static readonly Callback callback=Receive;
        private static readonly AutoResetEvent changed=new AutoResetEvent(false);
        private static Thread worker;
        private static volatile bool enabled, listening;
        private static volatile int revision;
        private static int epoch=-1;
        private static string boundPath;
        private static ushort handle,held;
        private static long since,issued,attached,opened;
        private static int attempts;
        private static bool requestFailed;
        public static long Requests,Matched263,Matched402,QueryFailures;
        private static byte[] marker;
        private static string lastState="off";
        public static long Packets,Short,Malformed,Unknown,Downs;
        public static bool Listening {get{return listening;}}
        public static bool Bound {get{lock(gate){return handle!=0;}}}
        public static bool Enabled {get{return enabled;}}

        private static bool Eligible() {
            string path=Col02Path;
            return !Stopping && enabled && BleOnline && TargetRevision=="011B" &&
                MatchesTargetDevice(path) && Is011bConsumer(path);
        }
        private static void State(string state) {
            if(lastState==state) return;
            lastState=state;
            Emit("{\"type\":\"receiver-c\",\"state\":\""+state+"\"}");
        }
        private static void Cancel(bool pending) {
            if(held!=0 || pending) Emit("{\"type\":\"remote-402-cancel\",\"receiver\":\"selected-c\"}");
            held=0;
        }
        private static void Reset(string state) {
            marker=null;issued=0;attached=0;epoch=-1;boundPath=null;attempts=0;
            if(handle!=0) Cancel(true);
            handle=0;
            State(state);
        }
        public static void Invalidate() {
            lock(gate) {
                ++revision;
                Reset(enabled?"waiting":"off");
            }
            changed.Set();
        }
        public static void SetEnabled(bool value) {
            lock(lifecycle) {
                if(value && (TargetRevision!="011B" || IntPtr.Size!=8 || Stopping)) {
                    lock(gate) State("unavailable");
                    return;
                }
                if(enabled==value && (!value || (worker!=null && worker.IsAlive))) return;
                enabled=value;
                Invalidate();
                if(!value) {
                    if(worker!=null && worker.IsAlive) worker.Join(1800);
                    return;
                }
                if(worker!=null && worker.IsAlive) return;
                worker=new Thread(Run);worker.IsBackground=true;worker.Start();
            }
        }
        // Request a new UUID from the *selected* WinRT device. Its outbound
        // ATT request is the only evidence accepted for handle ownership.
        public static Guid RequestMarker() {
            lock(gate) {
                if(!Eligible() || !listening || handle!=0 || (issued!=0 && AgeMs(issued)<8000)) return Guid.Empty;
                Guid id=Guid.NewGuid();string hex=id.ToString("N");
                marker=new byte[16];
                for(int i=0;i<16;i++) marker[i]=Convert.ToByte(hex.Substring(30-i*2,2),16);
                epoch=Volatile.Read(ref BleEpoch);boundPath=Col02Path;
                requestFailed=false;issued=Stopwatch.GetTimestamp();Interlocked.Increment(ref Requests);
                if(++attempts==1) State("binding");
                return id;
            }
        }
        public static void QueryFailed(Guid request) {
            lock(gate) {
                if(marker==null || handle!=0 || !enabled) return;
                string hex=request.ToString("N");
                for(int i=0;i<16;i++) if(marker[i]!=Convert.ToByte(hex.Substring(30-i*2,2),16)) return;
                if(requestFailed) return;
                requestFailed=true;Interlocked.Increment(ref QueryFailures);
                State("queryFailed");
            }
        }
        public static void Tick() {
            lock(gate) {
                if(!enabled) return;
                if(epoch>=0 && (epoch!=Volatile.Read(ref BleEpoch) || boundPath!=Col02Path || !Eligible())) {
                    Reset("waiting");return;
                }
                if(handle==0 && marker==null && issued==0 && listening && AgeMs(opened)>6000) State("deferred");
                if(marker!=null && AgeMs(issued)>5000) {marker=null;if(!requestFailed) State("unbound");}
                if(held!=0 && AgeMs(since)>10000) Cancel(true);
            }
        }
        private static void MatchMarker(IntPtr a,int lease,long stamp,int source) {
            lock(gate) {
                if(!listening || !Eligible() || lease!=revision || epoch!=Volatile.Read(ref BleEpoch) || boundPath!=Col02Path ||
                   marker==null || stamp<issued || AgeMs(issued)>5000 || handle!=0 || Marshal.ReadInt16(a,2)!=27 ||
                   Marshal.ReadInt16(a,4)!=23 || Marshal.ReadInt16(a,6)!=4 || Marshal.ReadByte(a,8)!=6 ||
                   Marshal.ReadInt16(a,9)!=1 || Marshal.ReadInt16(a,11)!=-1 || Marshal.ReadInt16(a,13)!=0x2800) return;
                for(int i=0;i<16;i++) if(Marshal.ReadByte(a,15+i)!=marker[i]) return;
                ushort h=(ushort)(Marshal.ReadInt16(a,0)&0xFFF);
                if(h==0 || h>0xEFF) return;
                if(source==263) Interlocked.Increment(ref Matched263);else Interlocked.Increment(ref Matched402);
                marker=null;handle=h;attached=stamp;State("bound");
            }
        }
        private static void Decode(IntPtr data,int bytes,int lease,long stamp) {
            if(data==IntPtr.Zero || bytes<14 || bytes>39 || !Eligible()) return;
            int n=Marshal.ReadInt32(data,4);
            if(n!=bytes-8) return;
            int type=Marshal.ReadByte(data,3);
            IntPtr a=IntPtr.Add(data,8);
            if(type==4) { if(n==31) MatchMarker(a,lease,stamp,402);return; }
            lock(gate) {
                if(!listening || !enabled || !BleOnline || lease!=revision || epoch!=Volatile.Read(ref BleEpoch) || boundPath!=Col02Path) return;
                if(handle==0 || stamp<attached) return;
                if(type==2) {
                    if(n==6 && Marshal.ReadByte(a,0)==5 && Marshal.ReadByte(a,1)==4 && Marshal.ReadByte(a,2)==0 &&
                       (Marshal.ReadInt16(a,3)&0xFFF)==handle) Reset("waiting");
                    return;
                }
                if(type!=3 || (n!=11 && n!=13 && n!=14)) return;
                ushort flags=(ushort)Marshal.ReadInt16(a,0);
                if((flags&0xFFF)!=handle || (flags&0xD000)!=0 || Marshal.ReadInt16(a,6)!=4 ||
                   (Marshal.ReadByte(a,8)!=0x1B && Marshal.ReadByte(a,8)!=0x1D) || Marshal.ReadInt16(a,9)!=43) return;
                Interlocked.Increment(ref Packets);
                int att=(ushort)Marshal.ReadInt16(a,4);
                if(n==11 && (att==5 || att==6)) {
                    Interlocked.Increment(ref Short);Cancel(true);State("headers");return;
                }
                if(n<13 || att!=n-8 || Marshal.ReadInt16(a,2)!=n-4) {
                    Interlocked.Increment(ref Malformed);Cancel(true);return;
                }
                ushort usage=(ushort)Marshal.ReadInt16(a,11);
                if((n==14 && Marshal.ReadByte(a,13)!=0) || (usage!=0 && Array.IndexOf(directUsages,usage)<0)) {
                    Interlocked.Increment(ref Unknown);Cancel(true);return;
                }
                if(usage==held) return;
                if(usage!=0 && held!=0) Cancel(true);
                ushort code=usage==0?held:usage;
                held=usage;
                if(held!=0) {since=Stopwatch.GetTimestamp();Interlocked.Increment(ref Downs);}
                Interlocked.Exchange(ref LastConsumerReport,Stopwatch.GetTimestamp());
                Interlocked.Increment(ref MatchedRawFrames);
                State("receiving");
                Emit(string.Format("{{\"type\":\"key\",\"source\":\"bth-402\",\"receiver\":\"selected-c\",\"stream\":402,\"edge\":\"{0}\",\"page\":12,\"usage\":{1},\"dshForeground\":{2},\"ts\":{3}}}",
                    usage==0?"up":"down",code,!ProbeOnly && IsDshForeground()?"true":"false",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            }
        }

        [StructLayout(LayoutKind.Sequential)] private struct Filter { public ulong Ptr;public uint Size,Type; }
        [StructLayout(LayoutKind.Sequential)] private struct Parameters {
            public uint Version,Property,Flags;public Guid Source;public IntPtr Filters;public uint Count;
        }
        [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] private struct Predicate {
            [MarshalAs(UnmanagedType.LPWStr)] public string Field;
            public ushort Op;
            [MarshalAs(UnmanagedType.LPWStr)] public string Value;
        }
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void Callback(IntPtr record);
        [DllImport("sechost.dll",ExactSpelling=true,CharSet=CharSet.Unicode)] private static extern uint StartTraceW(out ulong session,string name,IntPtr props);
        [DllImport("sechost.dll",ExactSpelling=true)] private static extern uint ControlTraceW(ulong session,IntPtr name,IntPtr props,uint op);
        [DllImport("sechost.dll",ExactSpelling=true)] private static extern uint EnableTraceEx2(ulong session,ref Guid provider,uint op,byte level,ulong any,ulong all,uint timeout,ref Parameters parameters);
        [DllImport("sechost.dll",ExactSpelling=true)] private static extern ulong OpenTraceW(IntPtr log);
        [DllImport("sechost.dll",ExactSpelling=true)] private static extern uint ProcessTrace([In] ulong[] handles,uint count,IntPtr start,IntPtr end);
        [DllImport("sechost.dll",ExactSpelling=true)] private static extern uint CloseTrace(ulong handle);
        [DllImport("tdh.dll")] private static extern uint TdhEnumerateManifestProviderEvents(ref Guid provider,IntPtr buffer,ref uint size);
        [DllImport("tdh.dll")] private static extern uint TdhCreatePayloadFilter(ref Guid provider,IntPtr descriptor,byte matchAny,uint count,[In] Predicate[] terms,out IntPtr result);
        [DllImport("tdh.dll")] private static extern uint TdhDeletePayloadFilter(ref IntPtr filter);
        [DllImport("tdh.dll")] private static extern uint TdhAggregatePayloadFilters(uint count,[In] IntPtr[] filters,IntPtr all,out Filter descriptor);
        [DllImport("tdh.dll")] private static extern uint TdhCleanupPayloadEventFilterDescriptor(ref Filter descriptor);

        // Filter before delivery by manifest ID and length. This is not an
        // address filter: the connection must still be checked in Decode.
        private static uint Configure(ulong session,bool prepareOnly) {
            Guid provider=Provider;
            IntPtr table=IntPtr.Zero,ids=IntPtr.Zero,descriptors=IntPtr.Zero,payload=IntPtr.Zero,outbound=IntPtr.Zero;
            Filter aggregate=new Filter();bool allocated=false;
            try {
                uint size=0;
                if(TdhEnumerateManifestProviderEvents(ref provider,IntPtr.Zero,ref size)!=122 || size<8 || size>1048576) return 13;
                table=Marshal.AllocHGlobal((int)size);
                uint used=size;
                if(TdhEnumerateManifestProviderEvents(ref provider,table,ref used)!=0 || used<8 || used>size) return 13;
                int count=Marshal.ReadInt32(table);
                if(count<1 || count>(used-8)/16) return 13;
                IntPtr evt=IntPtr.Zero,probe=IntPtr.Zero;
                for(int i=0;i<count;i++) {
                    IntPtr d=IntPtr.Add(table,8+16*i);
                    if(Marshal.ReadInt16(d)==402 && Marshal.ReadByte(d,2)==0) {
                        if(evt!=IntPtr.Zero || (ulong)Marshal.ReadInt64(d,8)!=0x8000000000000000UL) return 13;
                        evt=d;
                    }
                    if(Marshal.ReadInt16(d)==263 && Marshal.ReadByte(d,2)==0) {
                        if(probe!=IntPtr.Zero || (ulong)Marshal.ReadInt64(d,8)!=0x4000000000000000UL) return 13;
                        probe=d;
                    }
                }
                if(evt==IntPtr.Zero || probe==IntPtr.Zero) return 13;
                string[] lengths={"6","11","13","14","31"};
                Predicate[] terms=Array.ConvertAll(lengths,delegate(string len){return new Predicate{Field="BIP_DataLen",Op=0,Value=len};});
                uint status=TdhCreatePayloadFilter(ref provider,evt,1,(uint)terms.Length,terms,out payload);
                if(status!=0 || payload==IntPtr.Zero) return status==0?13u:status;
                var outgoing=new Predicate[]{new Predicate{Field="Data_Length",Op=0,Value="31"},new Predicate{Field="SentStatus",Op=0,Value="1"}};
                status=TdhCreatePayloadFilter(ref provider,probe,0,2,outgoing,out outbound);
                if(status!=0 || outbound==IntPtr.Zero) return status==0?13u:status;
                status=TdhAggregatePayloadFilters(2,new IntPtr[]{payload,outbound},IntPtr.Zero,out aggregate);
                if(status!=0) return status;
                allocated=true;
                if(aggregate.Ptr==0 || aggregate.Size==0 || aggregate.Type!=0x80000100u) return 13;
                ids=Marshal.AllocHGlobal(8);
                Marshal.Copy(new short[]{1,2,263,402},0,ids,4);
                descriptors=Marshal.AllocHGlobal(32);
                Marshal.StructureToPtr(new Filter{Ptr=(ulong)ids.ToInt64(),Size=8,Type=0x80000200u},descriptors,false);
                Marshal.StructureToPtr(aggregate,IntPtr.Add(descriptors,16),false);
                var p=new Parameters{Version=2,Filters=descriptors,Count=2};
                if(prepareOnly) return 0;
                return EnableTraceEx2(session,ref provider,1,4,0xC000000000000000UL,0UL,2000,ref p);
            } finally {
                if(descriptors!=IntPtr.Zero) Marshal.FreeHGlobal(descriptors);
                if(ids!=IntPtr.Zero) Marshal.FreeHGlobal(ids);
                if(allocated) TdhCleanupPayloadEventFilterDescriptor(ref aggregate);
                if(outbound!=IntPtr.Zero) TdhDeletePayloadFilter(ref outbound);
                if(payload!=IntPtr.Zero) TdhDeletePayloadFilter(ref payload);
                if(table!=IntPtr.Zero) Marshal.FreeHGlobal(table);
            }
        }

        private static void Receive(IntPtr record) {
            try {
                if(!listening || !enabled || Stopping || record==IntPtr.Zero) return;
                // EVENT_RECORD x64 offsets from evntcons.h. Omit events from
                // older sessions/epochs and do not marshal the packet body.
                int id=Marshal.ReadInt16(record,40);
                if((id!=263 && id!=402) || Marshal.ReadByte(record,42)!=0 ||
                   (Guid)Marshal.PtrToStructure(IntPtr.Add(record,24),typeof(Guid))!=Provider) return;
                int lease=revision;
                long stamp=Marshal.ReadInt64(record,16);
                if(stamp<=0 || AgeMs(stamp)<-50) return;
                IntPtr data=Marshal.ReadIntPtr(record,96);
                int bytes=(ushort)Marshal.ReadInt16(record,86);
                if(data==IntPtr.Zero) return;
                if(id==263) {
                    if(bytes==48 && Marshal.ReadByte(data,0)==1 && Marshal.ReadInt16(data,15)==31)
                        MatchMarker(IntPtr.Add(data,17),lease,stamp,263);
                    return;
                }
                if(AgeMs(stamp)>450 && bytes>=14 && Marshal.ReadByte(data,3)==3) {
                    lock(gate) { if(handle!=0 && (Marshal.ReadInt16(data,8)&0xFFF)==handle) Cancel(true); }
                    return;
                }
                Decode(data,bytes,lease,stamp);
            } catch { lock(gate) Cancel(true); }
        }
        private static IntPtr Properties() {
            IntPtr p=Marshal.AllocHGlobal(1024);
            Marshal.Copy(new byte[1024],0,p,1024);
            Marshal.WriteInt32(p,0,1024);Marshal.WriteInt32(p,40,1);Marshal.WriteInt32(p,44,0x20000);
            Marshal.WriteInt32(p,48,4);Marshal.WriteInt32(p,52,4);Marshal.WriteInt32(p,56,16);
            Marshal.WriteInt32(p,64,0x100);Marshal.WriteInt32(p,68,1);Marshal.WriteInt32(p,116,120);
            return p;
        }
        private static void Run() {
            try {
                while(enabled && !Stopping) {
                    if(!Eligible()) { changed.WaitOne(600);continue; }
                    int lease=revision;
                    string failure=Listen(lease);
                    if(failure!=null) {lock(gate) Reset(failure);break;}
                }
            } catch {lock(gate) Reset("unavailable");}
        }
        private static string Listen(int lease) {
            string nameText="AlpsDsh-Remote402-"+Guid.NewGuid().ToString("N");
            IntPtr props=Properties(),name=IntPtr.Zero,log=IntPtr.Zero;
            ulong session=0,reader=0;Thread thread=null;
            bool owns=false;
            try {
                uint status=StartTraceW(out session,nameText,props);
                if(status!=0) return status==5?"denied":"unavailable";
                owns=true;
                Emit("{\"type\":\"c-owned\",\"name\":\""+nameText+"\"}");
                status=Configure(session,false);
                if(status!=0) return status==5?"denied":"unavailable";
                name=Marshal.StringToHGlobalUni(nameText);log=Marshal.AllocHGlobal(512);
                Marshal.Copy(new byte[512],0,log,512);
                Marshal.WriteIntPtr(log,8,name);
                Marshal.WriteInt32(log,28,0x10001100); // EVENT_RECORD | RAW_TIMESTAMP | REAL_TIME
                Marshal.WriteIntPtr(log,424,Marshal.GetFunctionPointerForDelegate(callback));
                reader=OpenTraceW(log);
                if(reader==0 || reader==ulong.MaxValue) return "unavailable";
                thread=new Thread(delegate(){ProcessTrace(new ulong[]{reader},1,IntPtr.Zero,IntPtr.Zero);});
                thread.IsBackground=true;thread.Start();
                lock(gate) {
                    if(!Eligible() || revision!=lease) return null;
                    opened=Stopwatch.GetTimestamp();listening=true;State("binding");
                }
                while(Eligible() && lease==revision) {
                    if(!thread.IsAlive) return "unavailable";
                    if(changed.WaitOne(40)) continue;
                    if(ControlTraceW(session,IntPtr.Zero,props,3)!=0) return "unavailable";
                    // EVENT_TRACE_PROPERTIES x64: events lost or real-time
                    // buffers lost invalidate ownership, not just the last key.
                    if(Marshal.ReadInt32(props,88)!=0 || Marshal.ReadInt32(props,100)!=0) {
                        Invalidate();return null;
                    }
                    Tick();
                }
                return null;
            } finally {
                lock(gate) {listening=false;Reset(enabled?"waiting":"off");}
                if(owns) {
                    uint stopped=ControlTraceW(session,IntPtr.Zero,props,1);
                    if(stopped==0 || stopped==4201) Emit("{\"type\":\"c-release\",\"name\":\""+nameText+"\"}");
                    else lock(gate) State("cleanup");
                }
                if(reader!=0 && reader!=ulong.MaxValue) CloseTrace(reader);
                if(thread!=null && thread.IsAlive) thread.Join();
                if(log!=IntPtr.Zero) Marshal.FreeHGlobal(log);
                if(name!=IntPtr.Zero) Marshal.FreeHGlobal(name);
                Marshal.FreeHGlobal(props);
            }
        }
    }
`
