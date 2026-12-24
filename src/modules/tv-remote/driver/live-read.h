/* Finite, opt-in ReadFile experiment. Only 011B Report 2 is classified.
 * Do not use snapshots, issue control transfers, or emit application actions. */
#ifndef TVR_LIVE_READ_H
#define TVR_LIVE_READ_H

typedef struct {
    unsigned full, short_id, unexpected, downs, pairs, orphan, interrupted;
    unsigned held;
} TvrReads;

static void tvr_observe(TvrReads *s, const uint8_t *buf, DWORD bytes, int verbose)
{
    uint8_t hid[4];
    if ((bytes!=3 && bytes!=4) || buf[0]!=2 ||
        !tvr_report2_to_hid(2,1,buf+1,bytes-1,hid,sizeof(hid))) {
        ++s->unexpected;
        if (s->held) ++s->interrupted;
        s->held=0;
        return;
    }
    if (bytes==3) ++s->short_id; else ++s->full;
    unsigned u=((unsigned)hid[2]<<8)|hid[1];
    if (!u && !s->held) { ++s->orphan; return; }
    if (u==s->held) return;
    if (u) {
        if (s->held) ++s->interrupted;
        ++s->downs;
    } else ++s->pairs;
    if (verbose) {
        printf("live: %s usage=0x%04X bytes=%lu\n",u ? "down" : "up",u ? u : s->held,bytes);
        fflush(stdout);
    }
    s->held=u;
}

static int tvr_test_edges(void)
{
    TvrReads s={0};
    const uint8_t up[]={2,0x42,0,0}, ok[]={2,0x41,0,0}, zero[]={2,0,0,0};
    const uint8_t other[]={1,0x42,0,0}, bad[]={2,0x42,0,1};
    tvr_observe(&s,up,3,0);
    tvr_observe(&s,up,4,0);
    tvr_observe(&s,zero,4,0);
    tvr_observe(&s,zero,3,0);
    tvr_observe(&s,ok,4,0);
    tvr_observe(&s,zero,0,0);
    tvr_observe(&s,zero,4,0);
    tvr_observe(&s,other,4,0);
    tvr_observe(&s,bad,4,0);
    tvr_observe(&s,up,2,0);
    tvr_observe(&s,ok,3,0);
    tvr_observe(&s,zero,3,0);
    return s.full==4 && s.short_id==4 && s.unexpected==4 && s.pairs==2 &&
           s.downs==3 && s.orphan==2 && s.interrupted==1 && !s.held;
}

static int tvr_listen(HANDLE device, DWORD seconds)
{
    TvrReads s={0};
    HANDLE stop=CreateEventW(NULL,TRUE,FALSE,L"Local\\AlpsTvRemote011bStop");
    if (!stop) return 12;
    if (GetLastError()==ERROR_ALREADY_EXISTS) { CloseHandle(stop); return 13; }
    HANDLE done=CreateEventW(NULL,TRUE,FALSE,NULL);
    if (!done) { CloseHandle(stop); return 14; }
    HANDLE events[]={done,stop};
    const ULONGLONG start=GetTickCount64(), deadline=start+1000ULL*seconds;
    DWORD error=0;
    unsigned reads=0, pending=0, cancelled=0;
    const char *reason="deadline";
    printf("COL02 live start utc=%lld duration=%lus; no polling or writes\n",(long long)time(NULL),seconds);
    fflush(stdout);
    while (reads<256) {
        ULONGLONG now=GetTickCount64();
        if (now>=deadline) break;
        if (WaitForSingleObject(stop,0)==WAIT_OBJECT_0) { reason="requested"; break; }
        OVERLAPPED io={0};
        io.hEvent=done;
        if (!ResetEvent(done)) { error=GetLastError(); break; }
        uint8_t data[4]={0};
        DWORD count=0;
        if (!ReadFile(device,data,sizeof(data),&count,&io)) {
            DWORD status=GetLastError();
            if (status!=ERROR_IO_PENDING) { error=status; break; }
            ++pending;
            if (pending==1) { puts("COL02 read queued"); fflush(stdout); }
            DWORD wait=WaitForMultipleObjects(ARRAYSIZE(events),events,FALSE,(DWORD)(deadline-now));
            if (wait!=WAIT_OBJECT_0) {
                reason=wait==WAIT_OBJECT_0+1 ? "requested" : "deadline";
                if (wait==WAIT_FAILED) error=GetLastError();
                /* Drain even a completion racing with cancellation before reuse. */
                CancelIoEx(device,&io);
                if (!GetOverlappedResult(device,&io,&count,TRUE)) {
                    DWORD result=GetLastError();
                    if (result==ERROR_OPERATION_ABORTED) ++cancelled;
                    else error=result;
                    break;
                }
            } else if (!GetOverlappedResult(device,&io,&count,FALSE)) {
                error=GetLastError(); break;
            }
        }
        ++reads;
        tvr_observe(&s,data,count,1);
        if (count==0) { reason="empty"; break; }
        if (s.pairs>=4) { reason="four-pairs"; break; }
    }
    CloseHandle(done);
    CloseHandle(stop);
    printf("COL02 live end utc=%lld elapsed=%llums reason=%s queued=%u cancelled=%u reads=%u short=%u full=%u unexpected=%u downs=%u pairs=%u orphan=%u interrupted=%u incomplete=%u win32=%lu\n",
           (long long)time(NULL),GetTickCount64()-start,error ? "io-error" : reads>=256 ? "limit" : reason,
           pending,cancelled,reads,s.short_id,s.full,s.unexpected,s.downs,s.pairs,s.orphan,
           s.interrupted,s.held!=0 ? 1u : 0u,error);
    return error ? 15 : 0;
}
#endif
