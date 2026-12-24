/* Windows SDK console test. Default: offline. Descriptor replay: zero data
 * access. Explicit --listen: shared reads only on the verified Consumer
 * Control collection. Never register for keyboard/mouse input. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cfgmgr32.h>
#include <hidsdi.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <wchar.h>
#include <wctype.h>
#include "report2.h"
#include "live-read.h"

static const struct { const char *name; uint8_t value[2]; USAGE expected; } samples[] = {
    {"Up", {0x42,0}, 66}, {"Down", {0x43,0}, 67},
    {"Left", {0x44,0}, 68}, {"Right", {0x45,0}, 69},
    {"OK", {0x41,0}, 65}, {"Back", {0x24,2}, 548},
    {"Home", {0x23,2}, 547}, {"Mute", {0xe2,0}, 226},
    {"Volume+", {0xe9,0}, 233}, {"Volume-", {0xea,0}, 234},
    {"YouTube", {0x77,0}, 119}, {"Netflix", {0x78,0}, 120},
    {"Power", {0x9e,1}, 414}, {"Input", {0x89,1}, 393}
};

static int offline(void)
{
    uint8_t out[4] = {0xAA,0xBB,0xCC,0xDD};
    const uint8_t input[] = {0x42,0,1,0};
    if (tvr_report2_to_hid(1,1,input,2,out,4) || tvr_report2_to_hid(2,2,input,2,out,4) ||
        tvr_report2_to_hid(2,1,input,0,out,4) || tvr_report2_to_hid(2,1,input,1,out,4) ||
        tvr_report2_to_hid(2,1,input,3,out,4) || tvr_report2_to_hid(2,1,input,4,out,4) ||
        tvr_report2_to_hid(2,1,input,2,out,3) || tvr_report2_to_hid(2,1,NULL,2,out,4) ||
        tvr_report2_to_hid(2,1,input,2,NULL,4) || memcmp(out,"\xAA\xBB\xCC\xDD",4)) return 1;
    unsigned accepted = 0;
    for (unsigned u=0; u<=0xffff; ++u) {
        uint8_t v[3] = {(uint8_t)u, (uint8_t)(u >> 8), 0};
        int known = u == 0;
        for (size_t i=0; i<ARRAYSIZE(samples); ++i) known |= samples[i].expected == u;
        for (size_t n=2; n<=3; ++n) {
            memset(out,0xFF,sizeof(out));
            if (tvr_report2_to_hid(2,1,v,n,out,sizeof(out)) != known) return 1;
            if (known && (out[0]!=2 || memcmp(out+1,v,3))) return 1;
            if (!known && memcmp(out,"\xff\xff\xff\xff",4)) return 1;
        }
        accepted += (unsigned)known;
    }
    if (accepted != 15 || !tvr_test_edges()) return 1;
    puts("offline: 65536 values x 2 lengths; accepted 14 target usages + explicit release");
    return 0;
}

/* Use Windows' own encoder to distinguish real fields from padding. These
 * are input buffers in this process only, never reports written to a device.
 * The mask is limited to fields we exercised; it is not a raw Report Map. */
static int describe_layout(PHIDP_PREPARSED_DATA pp, const HIDP_CAPS *caps)
{
    HIDP_BUTTON_CAPS entries[16]={0};
    USHORT count=caps->NumberInputButtonCaps;
    if (count==0 || count>ARRAYSIZE(entries) ||
        HidP_GetButtonCaps(HidP_Input,entries,&count,pp)!=HIDP_STATUS_SUCCESS) return 16;
    uint8_t base[4]={0};
    if (HidP_InitializeReportForID(HidP_Input,2,pp,(PCHAR)base,4)!=HIDP_STATUS_SUCCESS ||
        base[0]!=2) return 17;
    for (USHORT i=0; i<count; ++i) {
        const HIDP_BUTTON_CAPS *c=&entries[i];
        if (c->ReportID!=2) continue;
        unsigned lo=c->IsRange ? c->Range.UsageMin : c->NotRange.Usage;
        unsigned hi=c->IsRange ? c->Range.UsageMax : c->NotRange.Usage;
        printf("Report 2: page=%04X usages=%04X..%04X",(unsigned)c->UsagePage,lo,hi);
        if ((c->UsagePage!=12 && c->UsagePage!=9) || lo>hi || hi-lo>1024) {
            puts(" (not exercised)");
            continue;
        }
        uint8_t mask[3]={0};
        uint8_t button_values[10]={0};
        unsigned verified=0;
        for (unsigned u=lo; u<=hi; ++u) {
            if (!u) continue; /* Usage 0 denotes no selection. */
            uint8_t frame[4];
            memcpy(frame,base,sizeof(frame));
            USAGE key=(USAGE)u;
            ULONG n=1;
            NTSTATUS status=HidP_SetUsages(HidP_Input,c->UsagePage,c->LinkCollection,&key,&n,pp,(PCHAR)frame,4);
            if (status!=HIDP_STATUS_SUCCESS || n!=1 || frame[0]!=2) continue;
            USAGE readback[16]={0};
            n=ARRAYSIZE(readback);
            status=HidP_GetUsages(HidP_Input,c->UsagePage,c->LinkCollection,readback,&n,pp,(PCHAR)frame,4);
            if (status!=HIDP_STATUS_SUCCESS || n!=1 || readback[0]!=u) continue;
            ++verified;
            if (c->UsagePage==9 && u<=ARRAYSIZE(button_values)) button_values[u-1]=frame[3];
            for (size_t j=0; j<ARRAYSIZE(mask); ++j) mask[j]|=(uint8_t)(frame[j+1]^base[j+1]);
        }
        printf(" roundtrips=%u payload_mask=%02X-%02X-%02X\n",verified,mask[0],mask[1],mask[2]);
        if (c->UsagePage==9 && lo==1 && hi==10 && verified==10) {
            printf("Button 1..10: payload[2]=");
            for (size_t j=0;j<ARRAYSIZE(button_values);++j) printf("%02X%s",button_values[j],j==9 ? "\n" : "-");
        }
    }
    return 0;
}

/* The spare byte in the measured two-byte samples is not universally
 * padding. Prove that a nonzero Button survives setting a Consumer usage,
 * and that releasing the Consumer alone does not release that Button. */
static int check_selectors(PHIDP_PREPARSED_DATA pp)
{
    unsigned combinations=0;
    for (unsigned button=0; button<=10; ++button) {
        uint8_t base[4]={0};
        if (HidP_InitializeReportForID(HidP_Input,2,pp,(PCHAR)base,4)!=HIDP_STATUS_SUCCESS) return 18;
        USAGE index=(USAGE)button;
        ULONG n=1;
        if (button && (HidP_SetUsages(HidP_Input,9,0,&index,&n,pp,(PCHAR)base,4)!=HIDP_STATUS_SUCCESS || n!=1)) return 19;
        if (base[0]!=2 || base[1] || base[2] || base[3]!=button) return 20;
        for (size_t i=0; i<ARRAYSIZE(samples); ++i) {
            uint8_t encoded[4];
            memcpy(encoded,base,4);
            USAGE usage=samples[i].expected;
            n=1;
            if (HidP_SetUsages(HidP_Input,12,0,&usage,&n,pp,(PCHAR)encoded,4)!=HIDP_STATUS_SUCCESS ||
                n!=1 || encoded[0]!=2 || memcmp(encoded+1,samples[i].value,2) || encoded[3]!=button) return 21;
            USAGE decoded[16]={0};
            n=ARRAYSIZE(decoded);
            if (HidP_GetUsages(HidP_Input,9,0,decoded,&n,pp,(PCHAR)encoded,4)!=HIDP_STATUS_SUCCESS ||
                (button ? n!=1 || decoded[0]!=button : n!=0)) return 22;
            n=1;
            usage=samples[i].expected;
            if (HidP_UnsetUsages(HidP_Input,12,0,&usage,&n,pp,(PCHAR)encoded,4)!=HIDP_STATUS_SUCCESS ||
                n!=1 || memcmp(encoded,base,4)) return 23;
            ++combinations;
        }
    }
    printf("local buffers only: consumer/button independence=%u/154\n",combinations);
    return 0;
}

static int replay(PHIDP_PREPARSED_DATA pp)
{
    HIDP_CAPS caps;
    if (HidP_GetCaps(pp,&caps)!=HIDP_STATUS_SUCCESS || caps.UsagePage!=12 ||
        caps.Usage!=1 || caps.InputReportByteLength!=4) return 2;
    puts("descriptor: Consumer Control 000C/0001, InputReportByteLength=4");
    int layout=describe_layout(pp,&caps);
    if (layout) return layout;
    unsigned presses=0, releases=0, short_rejected=0, roundtrips=0;
    for (size_t i=0; i<ARRAYSIZE(samples); ++i) {
        /* Independent oracle: ask the HID parser to encode each logical
         * control using this collection's descriptor. This changes a local
         * byte array only; no output/feature report is sent to the device. */
        uint8_t encoded[4]={0};
        if (HidP_InitializeReportForID(HidP_Input,2,pp,(PCHAR)encoded,4)!=HIDP_STATUS_SUCCESS) return 10;
        for (int up=0; up<=1; ++up) {
            const uint8_t zero[]={0,0};
            const uint8_t *v=up ? zero : samples[i].value;
            const USAGE expected=up ? 0 : samples[i].expected;
            uint8_t frame[4];
            if (!tvr_report2_to_hid(2,1,v,2,frame,sizeof(frame))) return 3;
            USAGE key=samples[i].expected;
            ULONG one=1;
            NTSTATUS write_status=up
                ? HidP_UnsetUsages(HidP_Input,12,0,&key,&one,pp,(PCHAR)encoded,4)
                : HidP_SetUsages(HidP_Input,12,0,&key,&one,pp,(PCHAR)encoded,4);
            if (write_status!=HIDP_STATUS_SUCCESS || one!=1 || memcmp(encoded,frame,4)) {
                printf("encoding mismatch: %s up=%d status=0x%08lx encoded=%02x-%02x-%02x-%02x\n",
                       samples[i].name,up,(ULONG)write_status,encoded[0],encoded[1],encoded[2],encoded[3]);
                return 11;
            }
            ++roundtrips;
            USAGE usages[16]={0};
            ULONG count=ARRAYSIZE(usages);
            NTSTATUS st=HidP_GetUsages(HidP_Input,12,0,usages,&count,pp,(PCHAR)frame,3);
            if (st==HIDP_STATUS_INVALID_REPORT_LENGTH) ++short_rejected;
            count=ARRAYSIZE(usages);
            NTSTATUS full=HidP_GetUsages(HidP_Input,12,0,usages,&count,pp,(PCHAR)frame,4);
            int ok=full==HIDP_STATUS_SUCCESS && (up ? count==0 : count==1 && usages[0]==expected);
            ULONG buttons=ARRAYSIZE(usages);
            NTSTATUS btn=HidP_GetUsages(HidP_Input,9,0,usages,&buttons,pp,(PCHAR)frame,4);
            if (!ok || btn!=HIDP_STATUS_SUCCESS || buttons!=0) {
                printf("mismatch: %s up=%d short=0x%08lx full=0x%08lx consumer=%lu buttons=%lu\n",
                       samples[i].name,up,(ULONG)st,(ULONG)full,count,buttons);
                return 4;
            }
            if (up) ++releases; else ++presses;
        }
    }
    printf("descriptor replay ONLY: short_invalid_length=%u/28 padded_presses=%u/14 releases=%u/14 extra_buttons=0 encoded_matches=%u/28\n",
           short_rejected,presses,releases,roundtrips);
    return check_selectors(pp);
}

/* Initialise local buffers against the selected collection's preparsed data.
 * This does NOT transfer any reports, including Output or Feature reports. */
static int inventory(PHIDP_PREPARSED_DATA pp, unsigned collection)
{
    HIDP_CAPS caps={0};
    if (HidP_GetCaps(pp,&caps)!=HIDP_STATUS_SUCCESS) return 40;
    const USHORT sizes[]={caps.InputReportByteLength,caps.OutputReportByteLength,caps.FeatureReportByteLength};
    const char *names[]={"Input","Output","Feature"};
    printf("COL%02u %04X:%04X",collection,(unsigned)caps.UsagePage,(unsigned)caps.Usage);
    for (unsigned k=0;k<ARRAYSIZE(sizes);++k) {
        if (!sizes[k]) continue;
        char report[512];
        if (sizes[k]>sizeof(report)) return 41;
        for (unsigned id=0;id<=255;++id) {
            memset(report,0,sizeof(report));
            NTSTATUS result=HidP_InitializeReportForID((HIDP_REPORT_TYPE)k,(UCHAR)id,pp,report,sizes[k]);
            if (result==HIDP_STATUS_SUCCESS) {
                if ((UCHAR)report[0]!=id) return 42;
                printf(" %s=%02X(maxWithID=%u)",names[k],id,(unsigned)sizes[k]);
            } else if (result!=HIDP_STATUS_REPORT_DOES_NOT_EXIST && result!=HIDP_STATUS_INCOMPATIBLE_REPORT_ID) {
                printf(" %s=%02X unexpected status=%08lX\n",names[k],id,(ULONG)result);
                return 43;
            }
        }
    }
    puts("");
    return 0;
}

static int descriptor(wchar_t *instance, DWORD seconds, int metadata)
{
    static const wchar_t prefix[]=L"HID\\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0218D1_PID&9450_REV&011B_";
    size_t p=ARRAYSIZE(prefix)-1;
    if (!instance || wcslen(instance)<=p+19 || _wcsnicmp(instance,prefix,p) ||
        _wcsnicmp(instance+p+12,L"&COL0",5) || instance[p+18]!=L'\\') return 5;
    const unsigned collection=(unsigned)(instance[p+17]-L'0');
    if (collection<1 || collection>5 || (metadata && seconds) || (!metadata && collection!=2)) return 5;
    for (size_t i=p; i<p+12; i++) if (!iswxdigit(instance[i])) return 5;
    GUID hid;
    HidD_GetHidGuid(&hid);
    WCHAR path[2048]={0};
    if (CM_Get_Device_Interface_ListW(&hid,instance,path,ARRAYSIZE(path),CM_GET_DEVICE_INTERFACE_LIST_PRESENT)!=CR_SUCCESS ||
        !path[0] || wcsnlen(path,ARRAYSIZE(path))>=ARRAYSIZE(path)-1 || path[wcslen(path)+1]) return 6;
    HANDLE h=CreateFileW(path,seconds ? GENERIC_READ : 0,FILE_SHARE_READ|FILE_SHARE_WRITE,NULL,OPEN_EXISTING,
                         seconds ? FILE_FLAG_OVERLAPPED : 0,NULL);
    if (h==INVALID_HANDLE_VALUE) {
        fprintf(stderr,"COL%02u open failed: win32=%lu\n",collection,GetLastError());
        return 7;
    }
    HIDD_ATTRIBUTES id={0};
    id.Size=sizeof(id);
    PHIDP_PREPARSED_DATA pp=NULL;
    int rc=8;
    if (HidD_GetAttributes(h,&id) && id.VendorID==0x18d1 && id.ProductID==0x9450 &&
        id.VersionNumber==0x011b && HidD_GetPreparsedData(h,&pp)) {
        HIDP_CAPS caps;
        if (metadata) rc=inventory(pp,collection);
        else if (!seconds) rc=replay(pp);
        else if (HidP_GetCaps(pp,&caps)==HIDP_STATUS_SUCCESS && caps.UsagePage==12 &&
                 caps.Usage==1 && caps.InputReportByteLength==4) rc=tvr_listen(h,seconds);
        HidD_FreePreparsedData(pp);
    }
    CloseHandle(h);
    return rc;
}

int wmain(int argc, wchar_t **argv)
{
    int rc=offline();
    DWORD seconds=0;
    if (argc==3 && !wcscmp(argv[1],L"--listen")) {
        wchar_t *end=NULL;
        seconds=wcstoul(argv[2],&end,10);
        if (!seconds || seconds>900 || !end || *end) return 9;
    }
    const int metadata=argc==2 && !wcscmp(argv[1],L"--report-ids");
    if (!rc && (seconds || metadata || (argc==2 && !wcscmp(argv[1],L"--descriptor")))) {
        wchar_t instance[MAX_DEVICE_ID_LEN];
        DWORD size=GetEnvironmentVariableW(L"TVR_CONSUMER_INSTANCE",instance,ARRAYSIZE(instance));
        rc=(!size || size>=ARRAYSIZE(instance)) ? 5 : descriptor(instance,seconds,metadata);
    } else if (argc!=1) rc=9;
    if (rc) fprintf(stderr,"Report 2 check failed at gate %d\n",rc);
    return rc;
}
