using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;

public sealed class MiniCodeT2Job : IDisposable
{
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public Limits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int length, out int needed);
    IntPtr handle;
    public MiniCodeT2Job() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        var limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000;
        int size = Marshal.SizeOf(typeof(ExtendedLimits)); IntPtr data = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limits, data, false);
            if (!SetInformationJobObject(handle, 9, data, (uint)size)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } catch { Dispose(); throw; } finally { Marshal.FreeHGlobal(data); }
    }
    public void Assign(IntPtr process) {
        if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public void RequireMember(IntPtr process) {
        bool member;
        if (!IsProcessInJob(process, handle, out member)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!member) throw new InvalidOperationException("PROCESS_NOT_IN_OWNED_JOB");
    }
    public static IntPtr ObserveProcess(int pid) {
        IntPtr process = OpenProcess(0x101000, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        return process;
    }
    public int Active {
        get {
            IntPtr data = Marshal.AllocHGlobal(48);
            try {
                if (!QueryInformationJobObject(handle, 1, data, 48, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
                return Marshal.ReadInt32(data, 40);
            } finally { Marshal.FreeHGlobal(data); }
        }
    }
    public void Terminate() {
        if (!TerminateJobObject(handle, 124)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public void Dispose() { if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; } }
    static IntPtr Info(IntPtr token, int kind) {
        int size; GetTokenInformation(token, kind, IntPtr.Zero, 0, out size);
        if (size < 1) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr data = Marshal.AllocHGlobal(size);
        if (!GetTokenInformation(token, kind, data, size, out size)) {
            int error = Marshal.GetLastWin32Error(); Marshal.FreeHGlobal(data); throw new Win32Exception(error);
        }
        return data;
    }
    public static string[] Token(IntPtr process) {
        IntPtr token;
        if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            string sid; using (var identity = new WindowsIdentity(token)) { sid = identity.User.Value; }
            IntPtr elevation = Info(token, 20), integrity = IntPtr.Zero, session = IntPtr.Zero;
            try {
                integrity = Info(token, 25); session = Info(token, 12);
                return new string[] { sid, Marshal.ReadInt32(elevation).ToString(),
                    new SecurityIdentifier(Marshal.ReadIntPtr(integrity)).Value, Marshal.ReadInt32(session).ToString() };
            } finally {
                Marshal.FreeHGlobal(elevation);
                if (integrity != IntPtr.Zero) Marshal.FreeHGlobal(integrity);
                if (session != IntPtr.Zero) Marshal.FreeHGlobal(session);
            }
        } finally { CloseHandle(token); }
    }
}
