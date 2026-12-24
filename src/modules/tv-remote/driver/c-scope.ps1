# Read-only, offline manifest inquiry. No event records, sessions, registry,
# PnP operations, connections, device addresses, or filesystem outputs.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Initialize-ScopeMetadata {
    if ('TvrScopeMetadata' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class TvrScopeMetadata {
    private static readonly Guid Provider = new Guid("8a1f9517-3a8c-4a9e-a018-4f17a200f277");

    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    private struct Predicate {
        [MarshalAs(UnmanagedType.LPWStr)] public string Field;
        public ushort Op;
        [MarshalAs(UnmanagedType.LPWStr)] public string Value;
    }
    [DllImport("tdh.dll",ExactSpelling=true)]
    private static extern uint TdhEnumerateProviderFilters(ref Guid provider, uint count,
        IntPtr context, out uint filters, IntPtr buffer, ref uint size);
    [DllImport("tdh.dll",ExactSpelling=true)]
    private static extern uint TdhEnumerateManifestProviderEvents(ref Guid provider, IntPtr buffer, ref uint size);
    [DllImport("tdh.dll",ExactSpelling=true)]
    private static extern uint TdhCreatePayloadFilter(ref Guid provider, IntPtr descriptor, byte matchAny,
        uint count, ref Predicate predicate, out IntPtr filter);
    [DllImport("tdh.dll",ExactSpelling=true)]
    private static extern uint TdhDeletePayloadFilter(ref IntPtr filter);

    // Return status separately: an unqueryable provider is not "zero filters".
    public static uint[] CustomFilterCounts() {
        Guid id=Provider;
        uint count=0, size=0;
        uint rc=TdhEnumerateProviderFilters(ref id,0,IntPtr.Zero,out count,IntPtr.Zero,ref size);
        if (rc!=122 || size==0) return new uint[] {rc,count,size};
        if (size>1024*1024) throw new InvalidOperationException("unexpected provider filter table size");
        IntPtr p=Marshal.AllocHGlobal((int)size);
        try {
            rc=TdhEnumerateProviderFilters(ref id,0,IntPtr.Zero,out count,p,ref size);
            return new uint[] {rc,count,size};
        } finally { Marshal.FreeHGlobal(p); }
    }

    // Compile and immediately free a metadata-only predicate with a dummy
    // constant. Never apply or aggregate the resulting predicate anywhere.
    public static uint CheckField(ushort eventId, string field) {
        Guid id=Provider;
        uint size=0;
        uint rc=TdhEnumerateManifestProviderEvents(ref id,IntPtr.Zero,ref size);
        if (rc!=122 || size<8 || size>4*1024*1024) throw new InvalidOperationException("manifest sizing: "+rc);
        IntPtr buffer=Marshal.AllocHGlobal((int)size);
        try {
            uint available=size;
            rc=TdhEnumerateManifestProviderEvents(ref id,buffer,ref available);
            if (rc!=0 || available<8 || available>size) throw new InvalidOperationException("manifest read: "+rc);
            int n=Marshal.ReadInt32(buffer);
            if (n<1 || n>(available-8)/16) throw new InvalidOperationException("manifest bounds");
            IntPtr found=IntPtr.Zero;
            for (int i=0;i<n;i++) {
                IntPtr descriptor=IntPtr.Add(buffer,8+16*i);
                if ((ushort)Marshal.ReadInt16(descriptor)!=eventId || Marshal.ReadByte(descriptor,2)!=0) continue;
                if (found!=IntPtr.Zero) throw new InvalidOperationException("ambiguous event descriptor");
                found=descriptor;
            }
            if (found==IntPtr.Zero) throw new InvalidOperationException("missing manifest event "+eventId);
            var predicate=new Predicate {Field=field,Op=0,Value="1"};
            IntPtr filter;
            rc=TdhCreatePayloadFilter(ref id,found,0,1,ref predicate,out filter);
            if (rc==0) {
                if (filter==IntPtr.Zero || TdhDeletePayloadFilter(ref filter)!=0) throw new InvalidOperationException("metadata cleanup failed");
            }
            return rc;
        } finally {Marshal.FreeHGlobal(buffer);}
    }
}
'@
}

function Get-ScopeMetadata {
    $provider=Get-WinEvent -ListProvider 'Microsoft-Windows-BTH-BTHPORT'
    if ($provider.Id -ne [guid]'8a1f9517-3a8c-4a9e-a018-4f17a200f277') { throw 'Unexpected provider identity' }
    Initialize-ScopeMetadata
    $filters=[TvrScopeMetadata]::CustomFilterCounts()
    $rows=@(foreach ($id in 247,263,264,267,302,402) {
        $events=@($provider.Events | Where-Object { $_.Id -eq $id -and $_.Version -eq 0 })
        if ($events.Count -ne 1 -or !$events[0].Template) { throw "Unknown event schema for $id" }
        $event=$events[0]
        $columns=([xml]$event.Template).template.data
        $fields=@($columns | ForEach-Object { $_.name + ':' + $_.inType })
        $binary=@($columns | Where-Object { $_.inType -eq 'win:Binary' } | ForEach-Object { $_.name })
        $control=if ($id -eq 402) { 'BIP_Type' } else { 'SentStatus' }
        [pscustomobject]@{
            id=$id; version=$event.Version; description=$event.Description
            fields=$fields; keyword=@($event.Keywords | ForEach-Object { '0x{0:X16}' -f $_.Value })
            positive=[TvrScopeMetadata]::CheckField($id,$control)
            missing=[TvrScopeMetadata]::CheckField($id,'TvrNonexistentField')
            address=[TvrScopeMetadata]::CheckField($id,'BtAddress')
            altAddress=[TvrScopeMetadata]::CheckField($id,'bthAddr')
            connection=[TvrScopeMetadata]::CheckField($id,'Connection_Handle')
            binaryField=if ($binary.Count) {$binary[0]} else {$null}
            binaryEq=if ($binary.Count) {[TvrScopeMetadata]::CheckField($id,$binary[0])} else {$null}
        }
    })
    [pscustomobject]@{
        version=[Environment]::OSVersion.Version.ToString()
        provider=$provider.Name
        fileVersion=(Get-Item -LiteralPath (Join-Path ([Environment]::SystemDirectory) 'drivers\bthport.sys')).VersionInfo.FileVersion
        filters=[pscustomobject]@{status=$filters[0];count=if ($filters[0] -eq 0){$filters[1]}else{$null};bytes=$filters[2]}
        events=$rows
    }
}

if ($MyInvocation.InvocationName -ne '.') { Get-ScopeMetadata | ConvertTo-Json -Depth 6 -Compress }
