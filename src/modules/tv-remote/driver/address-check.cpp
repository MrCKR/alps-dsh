// One-shot feasibility check only, outside the production bundle. No packet
// bytes, key events, addresses, audio, ETL files or OS configuration writes.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <evntrace.h>
#include <evntcons.h>
#include <tdh.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.Devices.Enumeration.h>
#include <winrt/Windows.Devices.Bluetooth.h>
#include <winrt/Windows.Devices.Bluetooth.GenericAttributeProfile.h>
#include <atomic>
#include <array>
#include <chrono>
#include <cwctype>
#include <cstdio>
#include <thread>
#include <vector>
#include <string>

namespace bt=winrt::Windows::Devices::Bluetooth;
namespace gatt=bt::GenericAttributeProfile;
using namespace std::chrono_literals;
static GUID provider{0x8a1f9517,0x3a8c,0x4a9e,{0xa0,0x18,0x4f,0x17,0xa2,0x00,0xf2,0x77}};
static constexpr ULONGLONG category=0x2000000000000000ULL;
static constexpr USHORT ids[]={247,267};
static constexpr PCWSTR addressFields[]={L"BtAddress",L"bthAddr"};

static bool defaultPolicy() {
    const wchar_t* path=L"SYSTEM\\CurrentControlSet\\Services\\BthPort\\Parameters";
    for (auto key:{L"EtwLogSensitiveData",L"MaxEtwBytes",L"EtwDropLargeEvents"}) {
        DWORD size=0;
        if (RegGetValueW(HKEY_LOCAL_MACHINE,path,key,RRF_RT_ANY,nullptr,nullptr,&size)!=ERROR_FILE_NOT_FOUND) return false;
    }
    return true;
}

static ULONGLONG selectedAddress() {
    wchar_t instance[256]={};
    constexpr wchar_t prefix[]=L"HID\\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0218D1_PID&9450_REV&011B_";
    constexpr size_t p=ARRAYSIZE(prefix)-1;
    DWORD n=GetEnvironmentVariableW(L"TVR_CONSUMER_INSTANCE",instance,ARRAYSIZE(instance));
    if (n<=p+19 || n>=ARRAYSIZE(instance) || _wcsnicmp(instance,prefix,p) || _wcsnicmp(instance+p+12,L"&COL02\\",7)) return 0;
    for(size_t i=p;i<p+12;i++) if(!iswxdigit(instance[i])) return 0;
    instance[p+12]=0;
    return wcstoull(instance+p,nullptr,16);
}

struct Conditions {
    EVENT_FILTER_DESCRIPTOR payload{};
    PVOID simple[2]{};
    bool created=false;
    ~Conditions(){ if(created) TdhCleanupPayloadEventFilterDescriptor(&payload); for(auto& item:simple) if(item) TdhDeletePayloadFilter(&item); }
    ULONG prepare(ULONGLONG target){
        ULONG size=0;
        ULONG status=TdhEnumerateManifestProviderEvents(&provider,nullptr,&size);
        if(status!=ERROR_INSUFFICIENT_BUFFER || size<8 || size>1048576) return ERROR_INVALID_DATA;
        std::vector<BYTE> memory(size);
        auto info=reinterpret_cast<PROVIDER_EVENT_INFO*>(memory.data());
        status=TdhEnumerateManifestProviderEvents(&provider,info,&size);
        if(status || size<8 || size>memory.size() || info->NumberOfEvents>(size-8)/sizeof(EVENT_DESCRIPTOR)) return ERROR_INVALID_DATA;
        auto value=std::to_wstring(target);
        for(unsigned i=0;i<2;i++){
            EVENT_DESCRIPTOR* desc=nullptr;
            for(ULONG j=0;j<info->NumberOfEvents;j++){
                auto& ev=info->EventDescriptorsArray[j];
                if(ev.Id!=ids[i] || ev.Version!=0) continue;
                if(desc || ev.Keyword!=category) return ERROR_INVALID_DATA;
                desc=&ev;
            }
            if(!desc) return ERROR_NOT_FOUND;
            std::wstring field=addressFields[i];
            PAYLOAD_FILTER_PREDICATE predicate{field.data(),PAYLOADFIELD_EQ,value.data()};
            status=TdhCreatePayloadFilter(&provider,desc,FALSE,1,&predicate,&simple[i]);
            if(status || !simple[i]) return status ? status : ERROR_INVALID_DATA;
        }
        BOOLEAN requireAll[2]={TRUE,TRUE};
        status=TdhAggregatePayloadFilters(2,simple,requireAll,&payload);
        created=status==ERROR_SUCCESS;
        if(!created || payload.Type!=EVENT_FILTER_TYPE_PAYLOAD || !payload.Ptr || !payload.Size) return status ? status : ERROR_INVALID_DATA;
        return ERROR_SUCCESS;
    }
};

struct Count {
    ULONGLONG target=0;
    std::atomic<unsigned> transfers{0},sends{0},inBytes{0},bad{0},unknown{0};
    template<class T> static bool number(PEVENT_RECORD event,PCWSTR field,T& out){
        PROPERTY_DATA_DESCRIPTOR d{};d.PropertyName=reinterpret_cast<ULONGLONG>(field);d.ArrayIndex=ULONG_MAX;
        ULONG bytes=0;
        return TdhGetPropertySize(event,0,nullptr,1,&d,&bytes)==0 && bytes==sizeof(out) &&
            TdhGetProperty(event,0,nullptr,1,&d,bytes,reinterpret_cast<PBYTE>(&out))==0;
    }
    static void WINAPI receive(PEVENT_RECORD event){
        if(!event || event->EventHeader.ProviderId!=provider || !event->UserContext) return;
        auto& self=*static_cast<Count*>(event->UserContext);
        if(self.bad.load()) return;
        const auto& d=event->EventHeader.EventDescriptor;
        if(d.Version!=0 || (d.Id!=ids[0] && d.Id!=ids[1])) {++self.bad; return;}
        ULONGLONG address=0;
        if(!number(event,addressFields[d.Id==ids[0]?0:1],address) || address!=self.target){++self.bad;return;}
        if(d.Id==267){++self.sends;return;}
        ++self.transfers;
        ULONG flags=0, prefix=0;
        if(!number(event,L"TransferFlags",flags) || !number(event,L"BufferStartSize",prefix)){++self.unknown;return;}
        // ACL_TRANSFER_DIRECTION_IN. A length is only a candidate, not a key.
        if((flags&1u) && prefix>=5) ++self.inBytes;
    }
};

struct OwnedSession {
    alignas(EVENT_TRACE_PROPERTIES) BYTE storage[1024]{};
    EVENT_TRACE_PROPERTIES* props=reinterpret_cast<EVENT_TRACE_PROPERTIES*>(storage);
    TRACEHANDLE control=0,read=INVALID_PROCESSTRACE_HANDLE;
    std::thread reader;
    ULONG processResult=ERROR_IO_PENDING;
    ULONG stop(){
        ULONG result=0;
        if(control){
            result=ControlTraceW(control,nullptr,props,EVENT_TRACE_CONTROL_STOP);
            if(!result || result==ERROR_WMI_INSTANCE_NOT_FOUND) control=0;
        }
        if(read!=INVALID_PROCESSTRACE_HANDLE) { CloseTrace(read); }
        if(reader.joinable()) reader.join();
        read=INVALID_PROCESSTRACE_HANDLE;
        return result;
    }
    ~OwnedSession(){stop();}
};

static int check(bool physical){
    const auto address=selectedAddress();
    if(!address || !defaultPolicy()) return 10;
    auto op=bt::BluetoothLEDevice::FromBluetoothAddressAsync(address);
    if(op.wait_for(4s)!=winrt::Windows::Foundation::AsyncStatus::Completed) {op.Cancel();return 11;}
    auto device=op.GetResults();
    if(!device || device.BluetoothAddress()!=address || !device.DeviceInformation().Pairing().IsPaired() || device.ConnectionStatus()!=bt::BluetoothConnectionStatus::Connected) return 12;
    Conditions conditions;
    ULONG status=conditions.prepare(address);
    std::printf("Address predicates: status=%lu\n",status);
    if(status) return 13;
    std::wstring name=L"AlpsTvrAddress-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(GetTickCount64());
    Count counts;counts.target=address;
    OwnedSession owner;
    auto props=owner.props;
    props->Wnode.BufferSize=sizeof(owner.storage); props->Wnode.Flags=WNODE_FLAG_TRACED_GUID;
    props->Wnode.ClientContext=1;props->LogFileMode=EVENT_TRACE_REAL_TIME_MODE;
    props->LoggerNameOffset=sizeof(EVENT_TRACE_PROPERTIES);props->FlushTimer=1;
    TRACEHANDLE one=0;
    status=StartTraceW(&one,name.c_str(),props);
    if(status){std::printf("Session unavailable=%lu\n",status);return 14;}
    owner.control=one;
    struct {BOOLEAN include;BYTE reserved;USHORT count;USHORT id[2];} allow{TRUE,0,2,{247,267}};
    EVENT_FILTER_DESCRIPTOR filters[2]={{reinterpret_cast<ULONGLONG>(&allow),sizeof(allow),EVENT_FILTER_TYPE_EVENT_ID},conditions.payload};
    ENABLE_TRACE_PARAMETERS params{};params.Version=ENABLE_TRACE_PARAMETERS_VERSION_2;params.EnableFilterDesc=filters;params.FilterDescCount=2;
    if(!defaultPolicy()) return 15;
    status=EnableTraceEx2(one,&provider,EVENT_CONTROL_CODE_ENABLE_PROVIDER,TRACE_LEVEL_INFORMATION,category,category,2000,&params);
    std::printf("Combined ID and address filters: status=%lu\n",status);
    if(status) return 16; // No wider retry, ever.
    EVENT_TRACE_LOGFILEW log{};log.LoggerName=name.data();log.Context=&counts;log.EventRecordCallback=Count::receive;
    log.ProcessTraceMode=PROCESS_TRACE_MODE_REAL_TIME|PROCESS_TRACE_MODE_EVENT_RECORD;
    owner.read=OpenTraceW(&log);
    if(owner.read==INVALID_PROCESSTRACE_HANDLE) return 17;
    owner.reader=std::thread([&owner]{owner.processResult=ProcessTrace(&owner.read,1,nullptr,nullptr);});
    // Read-only ATT round-trip on the selected device. No pairing, writes,
    // notification changes or reads of the protected HID service.
    auto query=device.GetGattServicesForUuidAsync(gatt::GattServiceUuids::Battery(),bt::BluetoothCacheMode::Uncached);
    bool response=false;
    int characteristicStatus=-1,readStatus=-1;
    bool gotBatteryByte=false;
    if(query.wait_for(4s)==winrt::Windows::Foundation::AsyncStatus::Completed){
        auto result=query.GetResults();
        response=result.Status()==gatt::GattCommunicationStatus::Success && result.Services().Size()==1;
        if(response && !counts.bad && defaultPolicy()) {
            auto chars=result.Services().GetAt(0).GetCharacteristicsForUuidAsync(gatt::GattCharacteristicUuids::BatteryLevel());
            if(chars.wait_for(3s)==winrt::Windows::Foundation::AsyncStatus::Completed){
                auto list=chars.GetResults();
                characteristicStatus=static_cast<int>(list.Status());
                if(list.Status()==gatt::GattCommunicationStatus::Success && list.Characteristics().Size()==1 && !counts.bad){
                    auto value=list.Characteristics().GetAt(0).ReadValueAsync(bt::BluetoothCacheMode::Uncached);
                    if(value.wait_for(3s)==winrt::Windows::Foundation::AsyncStatus::Completed){
                        auto answer=value.GetResults();
                        readStatus=static_cast<int>(answer.Status());
                        gotBatteryByte=answer.Status()==gatt::GattCommunicationStatus::Success && answer.Value() && answer.Value().Length()==1;
                    }else value.Cancel();
                }
            }else chars.Cancel();
        }
        for(const auto& item:result.Services()) item.Close();
    }else query.Cancel();
    HANDLE finish=physical ? CreateEventW(nullptr,TRUE,FALSE,L"Local\\AlpsTvrSelectedAddressStop") : nullptr;
    const bool canObserve=physical && finish && gotBatteryByte && !counts.bad && defaultPolicy();
    if(canObserve){std::puts("Selected remote verified; paired transfer counters ready");std::fflush(stdout);}
    auto start=GetTickCount64();
    while(!counts.bad && GetTickCount64()-start<(canObserve?300000ULL:1400ULL)) {
        if(canObserve && (!defaultPolicy() || device.ConnectionStatus()!=bt::BluetoothConnectionStatus::Connected ||
            !device.DeviceInformation().Pairing().IsPaired())) break;
        if(canObserve && counts.inBytes>=4) break;
        if(canObserve){ if(WaitForSingleObject(finish,250)!=WAIT_TIMEOUT) break; }
        else std::this_thread::sleep_for(250ms);
    }
    if(finish) CloseHandle(finish);
    const bool online=device.ConnectionStatus()==bt::BluetoothConnectionStatus::Connected;
    auto stopped=owner.stop();
    std::printf("Physical window=%u elapsedMs=%llu\n",canObserve?1u:0u,GetTickCount64()-start);
    std::printf("Battery control (no value logged): characteristic=%d read=%d oneByteReply=%u\n",characteristicStatus,readStatus,gotBatteryByte?1u:0u);
    std::printf("serviceReply=%u online=%u transfer247=%u send267=%u candidateInbound=%u scopeFault=%u unknown=%u stop=%lu process=%lu lost=%lu\n",
        response?1u:0u,online?1u:0u,counts.transfers.load(),counts.sends.load(),counts.inBytes.load(),counts.bad.load(),counts.unknown.load(),stopped,owner.processResult,props->EventsLost);
    return stopped || !online || !response || counts.bad || counts.unknown || props->EventsLost || owner.processResult ? 18:0;
}

int wmain(int argc,wchar_t** argv){
    if(argc!=1 && (argc!=2 || wcscmp(argv[1],L"--observe-selected"))) return 21;
    try {winrt::init_apartment(winrt::apartment_type::multi_threaded);return check(argc==2);}
    catch(const winrt::hresult_error& e){std::printf("WinRT error=%08X\n",static_cast<unsigned>(e.code().value));return 19;}
    catch(...){return 20;}
}
