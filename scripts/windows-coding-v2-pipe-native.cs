using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class MiniCodeTestPipe
{
    const int Maximum = 262144;
    const int ExecutorRights = 0x12019b;
    const int OwnerRights = 0x1f01ff;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    public static void Diagnostic(string phase, Exception error)
    {
        try {
            string native = "-";
            string code = "NONE";
            if (error != null) {
                string prefix = error.Message.Split(':')[0];
                if (Array.IndexOf(new string[] { "PIPE_NAME_REJECTED", "IPC_FRAME_TOO_LARGE", "PIPE_SECURITY_READ_FAILED", "PIPE_DACL_REJECTED",
                    "PIPE_IMPERSONATION_FAILED", "PIPE_PEER_IDENTITY_REJECTED", "REVIEWER_PROCESS_SID_REJECTED", "PIPE_DACL_BUILD_FAILED",
                    "PIPE_CREATE_FAILED", "PIPE_UNAVAILABLE", "PIPE_CONNECT_DENIED", "IPC_FRAME_REJECTED" }, prefix) >= 0) code = prefix;
            }
            var win32 = error as Win32Exception;
            if (win32 != null) native = win32.NativeErrorCode.ToString(System.Globalization.CultureInfo.InvariantCulture);
            else if (error != null) {
                var match = System.Text.RegularExpressions.Regex.Match(error.Message, @"^[A-Z_]+:(-?\d+)$");
                if (match.Success) native = match.Groups[1].Value;
            }
            Console.Error.WriteLine("MCPIPE\t" + phase + "\t" + System.Diagnostics.Process.GetCurrentProcess().Id
                + "\t" + (error == null ? "NONE" : error.GetType().FullName) + "\t" + (error == null ? 0 : error.HResult) + "\t" + native + "\t" + code);
            Console.Error.Flush();
        } catch { }
    }
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode, uint instances, uint output, uint input, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafePipeHandle CreateFile(string name, uint access, uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WaitNamedPipe(string name, uint timeout);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateNamedPipeClient(SafePipeHandle handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool RevertToSelf();
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateAnonymousToken(IntPtr thread);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetKernelObjectSecurity(SafePipeHandle handle, uint information, byte[] descriptor, uint size, out uint needed);

    static Exception NativeError(string name) { return new InvalidOperationException(name + ":" + new Win32Exception(Marshal.GetLastWin32Error()).NativeErrorCode); }
    static string PipePath(string name)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(name, @"^\\\\[.?]\\pipe\\minicode-[A-Za-z0-9_.-]{1,90}$")) throw new InvalidOperationException("PIPE_NAME_REJECTED");
        return @"\\.\pipe\" + name.Substring(9);
    }
    static string ReadFrame(Stream stream)
    {
        using (var bytes = new MemoryStream()) {
            while (true) {
                int value = stream.ReadByte();
                if (value < 0) throw new EndOfStreamException();
                if (value == 10) return Utf8.GetString(bytes.ToArray());
                if (bytes.Length >= Maximum) throw new InvalidOperationException("IPC_FRAME_TOO_LARGE");
                bytes.WriteByte((byte)value);
            }
        }
    }
    static void WriteFrame(Stream stream, string text)
    {
        byte[] bytes = Utf8.GetBytes(text + "\n");
        if (bytes.Length > Maximum + 1) throw new InvalidOperationException("IPC_FRAME_TOO_LARGE");
        stream.Write(bytes, 0, bytes.Length); stream.Flush();
    }
    static string Descriptor(SafePipeHandle handle, string reviewer, string executor)
    {
        uint needed;
        GetKernelObjectSecurity(handle, 7, null, 0, out needed);
        if (needed == 0 || needed > 65536) throw NativeError("PIPE_SECURITY_READ_FAILED");
        var bytes = new byte[needed];
        if (!GetKernelObjectSecurity(handle, 7, bytes, needed, out needed)) throw NativeError("PIPE_SECURITY_READ_FAILED");
        var descriptor = new RawSecurityDescriptor(bytes, 0);
        if (descriptor.Owner.Value != reviewer || (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0
            || descriptor.DiscretionaryAcl == null || descriptor.DiscretionaryAcl.Count != 2) throw new InvalidOperationException("PIPE_DACL_REJECTED");
        var first = descriptor.DiscretionaryAcl[0] as CommonAce;
        var second = descriptor.DiscretionaryAcl[1] as CommonAce;
        if (first == null || second == null || first.AceQualifier != AceQualifier.AccessAllowed || second.AceQualifier != AceQualifier.AccessAllowed
            || first.SecurityIdentifier.Value != reviewer || first.AccessMask != OwnerRights || second.SecurityIdentifier.Value != executor
            || second.AccessMask != ExecutorRights || first.AceFlags != AceFlags.None || second.AceFlags != AceFlags.None) throw new InvalidOperationException("PIPE_DACL_REJECTED");
        return descriptor.GetSddlForm(AccessControlSections.Owner | AccessControlSections.Access);
    }
    static string Peer(SafePipeHandle handle)
    {
        if (!ImpersonateNamedPipeClient(handle)) throw NativeError("PIPE_IMPERSONATION_FAILED");
        try {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent(true)) {
                if (identity == null || identity.User == null || identity.IsAnonymous || !identity.IsAuthenticated
                    || identity.ImpersonationLevel < TokenImpersonationLevel.Identification) throw new InvalidOperationException("PIPE_TOKEN_REJECTED");
                return identity.User.Value;
            }
        } finally {
            if (!RevertToSelf()) Environment.FailFast("PIPE_REVERT_FAILED");
        }
    }
    public static void Server(string pipeName, string reviewer, string executor, int parentPid)
    {
        Diagnostic("SERVER_ENTER", null);
        if (WindowsIdentity.GetCurrent().User.Value != reviewer) throw new InvalidOperationException("REVIEWER_PROCESS_SID_REJECTED");
        new SecurityIdentifier(executor);
        var parent = System.Diagnostics.Process.GetProcessById(parentPid);
        var watch = new Thread(delegate() { parent.WaitForExit(); Diagnostic("OWNER_EXIT", null); Environment.Exit(6); }); watch.IsBackground = true; watch.Start();
        IntPtr descriptor; uint size;
        string sddl = "O:" + reviewer + "D:P(A;;0x1f01ff;;;" + reviewer + ")(A;;0x12019b;;;" + executor + ")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out descriptor, out size)) throw NativeError("PIPE_DACL_BUILD_FAILED");
        SafePipeHandle handle;
        try {
            var security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = descriptor, Inherit = 0 };
            handle = CreateNamedPipe(PipePath(pipeName), 0x80003, 8, 1, 65536, 65536, 10000, ref security);
            if (handle.IsInvalid) throw NativeError("PIPE_CREATE_FAILED");
        } finally { LocalFree(descriptor); }
        using (handle)
        using (var pipe = new NamedPipeServerStream(PipeDirection.InOut, false, false, handle)) {
            Console.WriteLine("READY\t" + Convert.ToBase64String(Utf8.GetBytes(Descriptor(handle, reviewer, executor)))); Console.Out.Flush();
            while (true) {
                Diagnostic("CONNECT_WAIT", null);
                pipe.WaitForConnection();
                Diagnostic("PIPE_CONNECTED", null);
                string stage = "REQUEST_READ";
                using (var timeout = new Timer(delegate(object state) { Diagnostic("CONNECTION_TIMEOUT", null); Environment.Exit(5); }, null, 10000, Timeout.Infinite)) {
                    try {
                        string request = ReadFrame(pipe);
                        Diagnostic("REQUEST_READ", null);
                        stage = "PEER_AUTHENTICATION";
                        string sid = Peer(handle);
                        Diagnostic("PEER_AUTHENTICATION", null);
                        if (sid != executor) {
                            Diagnostic("PEER_REJECTED", null);
                            WriteFrame(pipe, "{\"protocol\":\"minicode-windows-coding-v2-ipc-1\",\"ok\":false,\"error\":\"PIPE_PEER_SID_REJECTED\"}");
                            Console.Error.WriteLine("PIPE_PEER_SID_REJECTED:" + sid);
                        } else {
                            Diagnostic("PEER_AUTHENTICATED", null);
                            timeout.Change(40000, Timeout.Infinite);
                            Console.WriteLine("AUTH\t" + sid + "\t" + Convert.ToBase64String(Utf8.GetBytes(request))); Console.Out.Flush();
                            stage = "CONTROLLER_RESPONSE_READ";
                            string response = Console.ReadLine();
                            Diagnostic("CONTROLLER_RESPONSE_READ", null);
                            if (response == null || response.Length > 350000) { Diagnostic("CONTROLLER_RESPONSE_REJECTED", null); return; }
                            stage = "RESULT_DECODE";
                            Diagnostic("RESULT_DECODE_BEGIN", null);
                            string decoded = Utf8.GetString(Convert.FromBase64String(response));
                            Diagnostic("RESULT_SERIALIZED", null);
                            stage = "RESULT_WRITE";
                            Diagnostic("RESULT_WRITE_BEGIN", null);
                            WriteFrame(pipe, decoded);
                            Diagnostic("RESULT_WRITTEN", null);
                        }
                    } catch (EndOfStreamException error) { Diagnostic(stage, error); }
                    catch (IOException error) { Diagnostic(stage, error); }
                    catch (Exception error) { Diagnostic(stage, error); throw; }
                    finally {
                        try { pipe.WaitForPipeDrain(); } catch (IOException error) { Diagnostic("PIPE_DRAIN", error); }
                        Diagnostic("DISCONNECT_BEGIN", null);
                        pipe.Disconnect();
                    }
                }
            }
        }
    }
    public static void Client(string pipeName, string reviewer, string executor, bool inspect)
    {
        Diagnostic("CLIENT_ENTER", null);
        string name = PipePath(pipeName);
        if (!WaitNamedPipe(name, 5000)) throw NativeError("PIPE_UNAVAILABLE");
        using (SafePipeHandle handle = CreateFile(name, ExecutorRights, 0, IntPtr.Zero, 3, 0x110000, IntPtr.Zero)) {
            if (handle.IsInvalid) throw NativeError("PIPE_CONNECT_DENIED");
            Diagnostic("CLIENT_CONNECTED", null);
            string sddl = Descriptor(handle, reviewer, executor);
            if (inspect) { Console.WriteLine("RESULT\t" + Convert.ToBase64String(Utf8.GetBytes(sddl))); return; }
            using (var pipe = new NamedPipeClientStream(PipeDirection.InOut, false, true, handle)) {
                string request = Console.ReadLine();
                if (request == null || request.Length > Maximum) throw new InvalidOperationException("IPC_FRAME_REJECTED");
                WriteFrame(pipe, request);
                Diagnostic("CLIENT_REQUEST_WRITTEN", null);
                Diagnostic("CLIENT_RESULT_READ_BEGIN", null);
                Console.WriteLine("RESULT\t" + Convert.ToBase64String(Utf8.GetBytes(ReadFrame(pipe))));
                Diagnostic("CLIENT_RESULT_READ", null);
            }
        }
    }
    public static void AnonymousProbe(string pipeName)
    {
        if (!ImpersonateAnonymousToken(GetCurrentThread())) throw NativeError("ANONYMOUS_TOKEN_FAILED");
        try {
            using (SafePipeHandle handle = CreateFile(PipePath(pipeName), ExecutorRights, 0, IntPtr.Zero, 3, 0x110000, IntPtr.Zero)) {
                int error = Marshal.GetLastWin32Error();
                if (!handle.IsInvalid || error != 5) throw new InvalidOperationException("ANONYMOUS_DACL_DENIAL_NOT_PROVEN:" + error);
                Console.WriteLine("DACL_DENIED:5");
            }
        } finally { if (!RevertToSelf()) Environment.FailFast("PIPE_REVERT_FAILED"); }
    }
    public static void StallProbe(string pipeName, string reviewer, string executor)
    {
        if (!WaitNamedPipe(PipePath(pipeName), 5000)) throw NativeError("PIPE_UNAVAILABLE");
        using (SafePipeHandle handle = CreateFile(PipePath(pipeName), ExecutorRights, 0, IntPtr.Zero, 3, 0x110000, IntPtr.Zero)) {
            if (handle.IsInvalid) throw NativeError("PIPE_CONNECT_DENIED");
            Descriptor(handle, reviewer, executor);
            using (var pipe = new NamedPipeClientStream(PipeDirection.InOut, false, true, handle)) {
                pipe.WriteByte(123); pipe.Flush();
                if (pipe.ReadByte() != -1) throw new InvalidOperationException("STALLED_FRAME_NOT_CLOSED");
                Console.WriteLine("STALLED_FRAME_CONNECTION_CLOSED");
            }
        }
    }
}
