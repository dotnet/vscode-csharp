# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License. See License.txt in the project root for license information.

$ErrorActionPreference = 'Stop'
try {
    $launch = ConvertFrom-Json $env:VSCODE_CSHARP_OWNED_PROCESS_LAUNCH
    Remove-Item Env:\VSCODE_CSHARP_OWNED_PROCESS_LAUNCH
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class OwnedProcessJob
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, ConsoleWidth, ConsoleHeight, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, UIntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr env, IntPtr cwd,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr attributes, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int index);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out int exitCode);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Check(bool success, string action)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), action + " failed");
    }

    private static void DrainJob(IntPtr job)
    {
        Accounting accounting;
        var deadline = Stopwatch.StartNew();
        do
        {
            Check(QueryInformationJobObject(job, 1, out accounting, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero),
                "QueryInformationJobObject");
            if (accounting.ActiveProcesses == 0) return;
            Thread.Sleep(20);
        }
        while (deadline.ElapsedMilliseconds < 3000);
        throw new TimeoutException("Windows Job Object still contains live processes after termination.");
    }

    public static int Run(string application, string commandLine)
    {
        var owner = Task.Run(() => Console.OpenStandardInput().ReadByte());
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero, "CreateJobObject");
        var input = new IntPtr(-1);
        var attributes = IntPtr.Zero;
        var jobHandle = IntPtr.Zero;
        var process = new ProcessInfo();
        bool attributesInitialized = false;
        try
        {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))),
                "SetInformationJobObject");
            input = CreateFile("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            Check(input != new IntPtr(-1), "Open NUL for helper stdin");
            var startup = new StartupInfoEx {
                Startup = new StartupInfo {
                    Size = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = 0x100, // STARTF_USESTDHANDLES
                    Input = input, Output = GetStdHandle(-11), Error = GetStdHandle(-12)
                }
            };
            foreach (var handle in new[] { startup.Startup.Input, startup.Startup.Output, startup.Startup.Error })
                Check(SetHandleInformation(handle, 1, 1), "Mark helper stdio inheritable");

            // Assign the job atomically at process creation, including if this launcher dies during startup.
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            Check(size != IntPtr.Zero, "Get process attribute size");
            attributes = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref size), "Initialize process attributes");
            attributesInitialized = true;
            startup.Attributes = attributes;
            jobHandle = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobHandle, job);
            Check(UpdateProcThreadAttribute(attributes, 0, new UIntPtr(0x0002000D), jobHandle, new IntPtr(IntPtr.Size),
                IntPtr.Zero, IntPtr.Zero), "Set process Job Object attribute");

            if (owner.IsCompleted)
            {
                owner.GetAwaiter().GetResult();
                return 0;
            }
            Check(CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
                0x08080000, IntPtr.Zero, IntPtr.Zero, ref startup, out process), "Create helper in Job Object");
            int exitCode = 0;
            while (!owner.IsCompleted)
            {
                uint result = WaitForSingleObject(process.Process, 50);
                if (result == 258) continue; // WAIT_TIMEOUT
                Check(result == 0, "WaitForSingleObject");
                Check(GetExitCodeProcess(process.Process, out exitCode), "GetExitCodeProcess");
                break;
            }
            if (owner.IsCompleted) owner.GetAwaiter().GetResult();
            Check(TerminateJobObject(job, 1), "TerminateJobObject");
            DrainJob(job);
            return exitCode;
        }
        finally
        {
            if (process.Process != IntPtr.Zero)
            {
                CloseHandle(process.Thread);
                CloseHandle(process.Process);
            }
            if (attributesInitialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(jobHandle);
            if (input != new IntPtr(-1)) CloseHandle(input);
            CloseHandle(job);
        }
    }
}
'@
    exit [OwnedProcessJob]::Run($launch.application, $launch.commandLine)
} catch {
    [Console]::Error.WriteLine($_)
    exit 1879048193 # Job launcher failure, distinct from normal helper exit status.
}
