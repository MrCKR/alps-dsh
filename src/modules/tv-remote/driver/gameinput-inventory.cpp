// Developer-only capability checks for the inbox GameInput and DirectInput APIs.
// No pairing, device writes, input hooks or DSH events. --shared is an
// explicit, bounded nonexclusive check only on the verified HID collection.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cfgmgr32.h>
#include <hidsdi.h>
#include <GameInput.h>
#define DIRECTINPUT_VERSION 0x0800
#include <dinput.h>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <cwctype>

struct Matches {
    std::atomic<unsigned> models{0}, consumer{0}, report2{0};
    void inspect(const GameInputDeviceInfo* info) {
        if (!info || info->vendorId!=0x18d1 || info->productId!=0x9450) return;
        ++models;
        if (info->revisionNumber!=0x011b || info->usage.page!=12 || info->usage.id!=1) return;
        ++consumer;
        if (!(info->supportedInput & GameInputKindRawDeviceReport) || !info->inputReportInfo) return;
        for (uint32_t i=0; i<info->inputReportCount; ++i) {
            const auto& report=info->inputReportInfo[i];
            if (report.kind==GameInputRawInputReport && report.id==2) { ++report2; break; }
        }
    }
};

static void CALLBACK enumerate(GameInputCallbackToken, void* context, IGameInputDevice* device,
                               uint64_t, GameInputDeviceStatus status, GameInputDeviceStatus) {
    if (device && (status & GameInputDeviceConnected))
        static_cast<Matches*>(context)->inspect(device->GetDeviceInfo());
}

static int run(IGameInput* input, const wchar_t* path) {
    // This is a device enumeration callback, not a keyboard or reading callback.
    static Matches connected;
    GameInputCallbackToken token{};
    const auto kinds=GameInputKindRawDeviceReport | GameInputKindController | GameInputKindUiNavigation;
    HRESULT result=input->RegisterDeviceCallback(nullptr,kinds,GameInputDeviceConnected,
        GameInputBlockingEnumeration,&connected,enumerate,&token);
    if (FAILED(result)) { std::printf("enumeration unavailable: 0x%08lX\n",(ULONG)result); return 32; }
    input->StopCallback(token);
    if (!input->UnregisterCallback(token,2000000)) return 33;
    std::printf("GameInput device enumeration: model=%u exact_consumer=%u raw_input_id2=%u\n",
        connected.models.load(),connected.consumer.load(),connected.report2.load());
    IGameInputDevice* specific=nullptr;
    result=input->FindDeviceFromPlatformString(path,&specific);
    Matches lookup;
    if (specific) {
        if (SUCCEEDED(result)) lookup.inspect(specific->GetDeviceInfo());
        specific->Release();
    }
    std::printf("Exact COL02 path lookup: HRESULT=0x%08lX exact_consumer=%u raw_input_id2=%u\n",
        (ULONG)result,lookup.consumer.load(),lookup.report2.load());
    return 0;
}

struct DirectMatches {
    IDirectInput8W* api;
    const wchar_t* path;
    bool shared;
    unsigned attached=0,consumer=0,candidate=0,matched=0,failed=0,axes=0,buttons=0;
};

// Only allow the fourteen Consumer selectors measured on the paired 011B.
static constexpr WORD usages[]={0x42,0x43,0x44,0x45,0x41,0x224,0x223,0xe2,0xe9,0xea,0x77,0x78,0x19e,0x189};
struct DirectLayout {
    DIOBJECTDATAFORMAT format[ARRAYSIZE(usages)]{};
    unsigned matched=0, duplicate=0;
};

static BOOL CALLBACK inspectObject(LPCDIDEVICEOBJECTINSTANCEW info, LPVOID ctx) {
    auto& layout=*static_cast<DirectLayout*>(ctx);
    if (info->wUsagePage!=12 || info->wReportId!=2 || !(info->dwType&DIDFT_BUTTON)) return DIENUM_CONTINUE;
    for (DWORD i=0;i<ARRAYSIZE(usages);++i) {
        if (info->wUsage!=usages[i]) continue;
        if (layout.format[i].dwType) { ++layout.duplicate; break; }
        layout.format[i]={nullptr,i,info->dwType,0};
        ++layout.matched;
        std::printf("Consumer id2 usage=%04X object=%08lX\n",(unsigned)info->wUsage,info->dwType);
        break;
    }
    return DIENUM_CONTINUE;
}

static bool checkShared(IDirectInputDevice8W* device, bool needsPoll) {
    // This object format has only the fourteen approved 011B usages. Windows
    // routes input to other consumers normally. Never acquire a generic device.
    HRESULT hr=device->SetCooperativeLevel(nullptr,DISCL_BACKGROUND|DISCL_NONEXCLUSIVE);
    std::printf("Shared cooperative mode HRESULT=0x%08lX\n",(ULONG)hr);
    if (FAILED(hr)) return false;
    DIPROPDWORD buffer{{sizeof(DIPROPDWORD),sizeof(DIPROPHEADER),0,DIPH_DEVICE},64};
    hr=device->SetProperty(DIPROP_BUFFERSIZE,&buffer.diph);
    if (FAILED(hr)) { std::printf("buffer HRESULT=0x%08lX\n",(ULONG)hr); return false; }
    HANDLE signal=CreateEventW(nullptr,FALSE,FALSE,nullptr);
    if (!signal) return false;
    hr=device->SetEventNotification(signal);
    std::printf("Notify HRESULT=0x%08lX\n",(ULONG)hr);
    if (SUCCEEDED(hr)) hr=device->Acquire();
    std::printf("Shared acquisition HRESULT=0x%08lX\n",(ULONG)hr);
    if (SUCCEEDED(hr)) {
        DIDEVICEOBJECTDATA events[64]{};
        unsigned pairs=0, down=0, orphan=0;
        unsigned validStates=0, activeStates=0;
        DWORD held=MAXDWORD;
        const ULONGLONG start=GetTickCount64();
        const HRESULT pollStatus=device->Poll();
        std::printf("Initial poll HRESULT=0x%08lX no_effect=%u\n",(ULONG)pollStatus,pollStatus==DI_NOEFFECT ? 1u:0u);
        do {
            if (needsPoll && FAILED(hr=device->Poll())) break;
            BYTE state[16]={};
            hr=device->GetDeviceState(sizeof(state),state);
            if (FAILED(hr)) break;
            ++validStates;
            for (size_t i=0;i<ARRAYSIZE(usages);++i) {
                if ((state[i]&0x80)!=0) { ++activeStates; break; }
            }
            DWORD count=ARRAYSIZE(events);
            hr=device->GetDeviceData(sizeof(DIDEVICEOBJECTDATA),events,&count,0);
            if (hr!=DI_OK || count>ARRAYSIZE(events)) break;
            for (DWORD i=0;i<count;i++) {
                const auto& e=events[i];
                if (e.dwOfs>=ARRAYSIZE(usages)) { hr=E_UNEXPECTED; break; }
                if (e.dwData&0x80) {
                    if (held!=e.dwOfs) { ++down; held=e.dwOfs; }
                } else if (held==e.dwOfs) { ++pairs; held=MAXDWORD; }
                else ++orphan;
            }
            if (hr!=DI_OK || pairs>=4 || GetTickCount64()-start>=3000) break;
            const DWORD wait=WaitForSingleObject(signal,100);
            if (wait!=WAIT_OBJECT_0 && wait!=WAIT_TIMEOUT) { hr=E_FAIL; break; }
        } while (true);
        std::printf("Selected DirectInput buffer: status=0x%08lX downs=%u pairs=%u orphan=%u incomplete=%u\n",
            (ULONG)hr,down,pairs,orphan,held==MAXDWORD?0u:1u);
        std::printf("Selected DirectInput immediate state: reads=%u nonzero=%u\n",validStates,activeStates);
        device->Unacquire();
    }
    device->SetEventNotification(nullptr);
    CloseHandle(signal);
    return hr==DI_OK;
}

static bool checkObjects(IDirectInputDevice8W* device, bool shared) {
    DirectLayout layout{};
    if (FAILED(device->EnumObjects(inspectObject,&layout,DIDFT_BUTTON))) return false;
    std::printf("DirectInput8 target report 2 mapped=%u/14 duplicates=%u\n",layout.matched,layout.duplicate);
    if (layout.matched!=ARRAYSIZE(usages) || layout.duplicate) return !shared;
    DIDATAFORMAT format{sizeof(DIDATAFORMAT),sizeof(DIOBJECTDATAFORMAT),DIDF_ABSAXIS,16,ARRAYSIZE(usages),layout.format};
    const HRESULT hr=device->SetDataFormat(&format);
    std::printf("Local object format HRESULT=0x%08lX\n",(ULONG)hr);
    if (FAILED(hr)) return false;
    DIDEVCAPS caps{};
    caps.dwSize=sizeof(caps);
    if (FAILED(device->GetCapabilities(&caps))) return false;
    unsigned verified=0, polled=0;
    for (DWORD i=0;i<ARRAYSIZE(usages);++i) {
        DIDEVICEOBJECTINSTANCEW obj{};
        obj.dwSize=sizeof(obj);
        if (SUCCEEDED(device->GetObjectInfo(&obj,i,DIPH_BYOFFSET)) && obj.wUsagePage==12 && obj.wUsage==usages[i] && obj.wReportId==2) {
            ++verified;
            if (obj.dwFlags&DIDOI_POLLED) ++polled;
        }
    }
    std::printf("Format roundtrip: %u/14 correct usage and report\n",verified);
    const bool devicePoll=(caps.dwFlags&DIDC_POLLEDDEVICE)!=0;
    const bool formatPoll=(caps.dwFlags&DIDC_POLLEDDATAFORMAT)!=0;
    std::printf("Polling required: device=%u format=%u objects=%u/14\n",devicePoll?1u:0u,formatPoll?1u:0u,polled);
    return verified==ARRAYSIZE(usages) && (!shared || checkShared(device,devicePoll || formatPoll || polled!=0));
}

static BOOL CALLBACK inspectDirect(LPCDIDEVICEINSTANCEW info, LPVOID ctx) {
    auto& matches=*static_cast<DirectMatches*>(ctx);
    ++matches.attached;
    if (info->wUsagePage!=0x0c || info->wUsage!=1) return DIENUM_CONTINUE;
    ++matches.consumer;
    if (LOWORD(info->guidProduct.Data1)!=0x18d1 || HIWORD(info->guidProduct.Data1)!=0x9450) return DIENUM_CONTINUE;
    ++matches.candidate;
    IDirectInputDevice8W* device=nullptr;
    if (FAILED(matches.api->CreateDevice(info->guidInstance,&device,nullptr)) || !device) {
        ++matches.failed;
        return DIENUM_CONTINUE;
    }
    DIPROPGUIDANDPATH property{};
    property.diph.dwSize=sizeof(property);
    property.diph.dwHeaderSize=sizeof(property.diph);
    property.diph.dwHow=DIPH_DEVICE;
    if (FAILED(device->GetProperty(DIPROP_GUIDANDPATH,&property.diph))) ++matches.failed;
    else if (!_wcsicmp(property.wszPath,matches.path)) {
        ++matches.matched;
        DIDEVCAPS caps{};
        caps.dwSize=sizeof(caps);
        if (FAILED(device->GetCapabilities(&caps))) ++matches.failed;
        else { matches.axes=caps.dwAxes; matches.buttons=caps.dwButtons; }
        if (!checkObjects(device,matches.shared)) ++matches.failed;
    }
    device->Release();
    return DIENUM_CONTINUE;
}

static int inspectDirectInput(const wchar_t* path, bool shared) {
    HMODULE library=LoadLibraryExW(L"dinput8.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!library) return 34;
    FARPROC symbol=GetProcAddress(library,"DirectInput8Create");
    if (!symbol) return 35;
    decltype(&DirectInput8Create) create=nullptr;
    static_assert(sizeof(create)==sizeof(symbol));
    std::memcpy(&create,&symbol,sizeof(create));
    IDirectInput8W* api=nullptr;
    HRESULT status=create(GetModuleHandleW(nullptr),DIRECTINPUT_VERSION,IID_IDirectInput8W,
        reinterpret_cast<void**>(&api),nullptr);
    if (FAILED(status) || !api) { std::printf("DirectInput8Create HRESULT=0x%08lX\n",(ULONG)status); return 36; }
    DirectMatches matches{api,path,shared};
    status=api->EnumDevices(DI8DEVCLASS_ALL,inspectDirect,&matches,DIEDFL_ATTACHEDONLY);
    api->Release();
    std::printf("DirectInput8 HRESULT=0x%08lX attached=%u consumer_collections=%u model_consumer=%u exact_path=%u errors=%u\n",
        (ULONG)status,matches.attached,matches.consumer,matches.candidate,matches.matched,matches.failed);
    if (matches.matched) std::printf("Exact target axes=%u buttons=%u\n",matches.axes,matches.buttons);
    return FAILED(status) || matches.failed || (shared && matches.matched!=1) ? 37 : 0;
}

int wmain(int argc, wchar_t** argv) {
    if (argc!=2 || (wcscmp(argv[1],L"--direct") && wcscmp(argv[1],L"--game") && wcscmp(argv[1],L"--shared"))) return 24;
    wchar_t instance[MAX_DEVICE_ID_LEN]={}, path[2048]={};
    constexpr wchar_t prefix[]=L"HID\\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0218D1_PID&9450_REV&011B_";
    constexpr size_t n=ARRAYSIZE(prefix)-1;
    const DWORD len=GetEnvironmentVariableW(L"TVR_CONSUMER_INSTANCE",instance,ARRAYSIZE(instance));
    if (len<=n+19 || len>=ARRAYSIZE(instance) || _wcsnicmp(instance,prefix,n) ||
        _wcsnicmp(instance+n+12,L"&COL02\\",7)) return 25;
    for(size_t i=n;i<n+12;i++) if (!iswxdigit(instance[i])) return 25;
    GUID hid{};
    HidD_GetHidGuid(&hid);
    if (CM_Get_Device_Interface_ListW(&hid,instance,path,ARRAYSIZE(path),CM_GET_DEVICE_INTERFACE_LIST_PRESENT)!=CR_SUCCESS ||
        !path[0] || wcsnlen(path,ARRAYSIZE(path))>=ARRAYSIZE(path)-1 || path[wcslen(path)+1]) return 26;
    HANDLE device=CreateFileW(path,0,FILE_SHARE_READ|FILE_SHARE_WRITE,nullptr,OPEN_EXISTING,0,nullptr);
    if (device==INVALID_HANDLE_VALUE) return 27;
    HIDD_ATTRIBUTES identity{}; identity.Size=sizeof(identity);
    PHIDP_PREPARSED_DATA pp=nullptr;
    HIDP_CAPS caps{};
    bool ok=HidD_GetAttributes(device,&identity) && identity.VendorID==0x18d1 && identity.ProductID==0x9450 &&
        identity.VersionNumber==0x011b && HidD_GetPreparsedData(device,&pp) &&
        HidP_GetCaps(pp,&caps)==HIDP_STATUS_SUCCESS && caps.UsagePage==12 && caps.Usage==1 && caps.InputReportByteLength==4;
    if (pp) HidD_FreePreparsedData(pp);
    CloseHandle(device);
    if (!ok) return 28;
    std::puts("Control: COL02 live, VID/PID/revision and HID 000C:0001 matched; length=4");
    if (wcscmp(argv[1],L"--game")) return inspectDirectInput(path,!wcscmp(argv[1],L"--shared"));
    HMODULE library=LoadLibraryExW(L"GameInput.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!library) return 29;
    FARPROC symbol=GetProcAddress(library,"GameInputCreate");
    if (!symbol) return 30;
    decltype(&GameInputCreate) create=nullptr;
    static_assert(sizeof(create)==sizeof(symbol));
    std::memcpy(&create,&symbol,sizeof(create));
    IGameInput* input=nullptr;
    const HRESULT result=create(&input);
    if (FAILED(result) || !input) { std::printf("GameInputCreate: 0x%08lX\n",(ULONG)result); return 31; }
    const int rc=run(input,path);
    input->Release();
    return rc;
}
