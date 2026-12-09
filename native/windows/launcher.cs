using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class Launcher
{
    private const uint Synchronize = 0x00100000;
    private const uint DuplicateSameAccess = 0x00000002;
    private const uint KillOnJobClose = 0x00002000;
    private const uint StartfUseStdHandles = 0x00000100;
    private const uint CreateSuspended = 0x00000004;
    private const uint ExtendedStartupinfoPresent = 0x00080000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint WaitTimeout = 258;
    private const uint Infinite = 0xffffffff;
    private const int MaxRequest = 262144;
    private const int JobAccounting = 1;
    private const int JobExtendedLimit = 9;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly IntPtr HandleListAttribute = new IntPtr(0x00020002);
    private static readonly IntPtr JobListAttribute = new IntPtr(0x0002000d);

    /** 由可信 Node supervisor 通过私有控制管道传递的启动参数 */
    public sealed class Invocation
    {
        /** 可执行文件的绝对路径 */
        public string program { get; set; }
        /** 已分词的命令行参数 */
        public string[] args { get; set; }
        /** 已确认的启动目录 */
        public string cwd { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessUserTimeLimit, JobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Iocounters
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits BasicLimitInformation;
        public Iocounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr Reserved2, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupEx
    {
        public Startup Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int index);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy,
        uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, int size,
        IntPtr written);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref UIntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        UIntPtr bytes, IntPtr previous, IntPtr returnBytes);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref StartupEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    /**
     * 抛出保留 Win32 错误号的失败
     * @param ok 原生操作是否成功
     * @param operation 对应的 Win32 API
     */
    private static void Require(bool ok, string operation)
    {
        if (!ok)
        {
            int code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, operation + " failed (Win32 " + code + ")");
        }
    }

    /**
     * 关闭有效 Win32 句柄
     * @param handle 当前拥有的句柄
     */
    private static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle);
    }

    /**
     * 复制一个将传给目标程序的标准流
     * @param id Win32 标准句柄编号
     */
    private static IntPtr CopyStdHandle(int id)
    {
        IntPtr original = GetStdHandle(id);
        Require(original != IntPtr.Zero && original != InvalidHandle, "GetStdHandle");
        IntPtr owner = GetCurrentProcess();
        IntPtr copy;
        Require(DuplicateHandle(owner, original, owner, out copy, 0, true, DuplicateSameAccess), "DuplicateHandle");
        return copy;
    }

    /**
     * 按 Windows argv 规则引用一个参数
     * @param value 原始程序路径或参数
     */
    private static string Quote(string value)
    {
        if (value.IndexOf('\0') >= 0) throw new ArgumentException("Invalid NUL in argument");
        StringBuilder encoded = new StringBuilder("\"");
        int slash = 0;
        foreach (char part in value)
        {
            if (part == '\\')
            {
                slash++;
                continue;
            }
            if (part == '"') encoded.Append('\\', slash + 1);
            encoded.Append('\\', slash);
            encoded.Append(part);
            slash = 0;
        }
        encoded.Append('\\', slash * 2);
        return encoded.Append('"').ToString();
    }

    /**
     * 在创建时原子地将目标放进 Job，并且只继承三条标准流
     * @param job 启动器独占的 Job 句柄
     * @param request 经过授权的实际程序、参数和工作目录
     * @param pty 是否保留启动器所在的伪控制台
     */
    private static ProcessInformation CreateTarget(IntPtr job, Invocation request, bool pty)
    {
        if (request == null || request.args == null || !Path.IsPathRooted(request.program) ||
            !Path.IsPathRooted(request.cwd)) throw new ArgumentException("Invalid launcher request");

        StringBuilder command = new StringBuilder(Quote(request.program));
        foreach (string argument in request.args) command.Append(' ').Append(Quote(argument));
        if (command.Length >= 32767) throw new ArgumentException("Windows command line exceeds 32766 characters");

        IntPtr attributes = IntPtr.Zero;
        IntPtr inherited = IntPtr.Zero;
        IntPtr assignedJob = IntPtr.Zero;
        bool initialized = false;
        StartupEx startup = new StartupEx();
        try
        {
            startup.Info.Size = (uint)Marshal.SizeOf(typeof(StartupEx));
            startup.Info.Flags = StartfUseStdHandles;
            startup.Info.Stdin = CopyStdHandle(-10);
            startup.Info.Stdout = CopyStdHandle(-11);
            startup.Info.Stderr = CopyStdHandle(-12);

            UIntPtr bytes = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
            attributes = Marshal.AllocHGlobal((IntPtr)bytes.ToUInt64());
            Require(InitializeProcThreadAttributeList(attributes, 2, 0, ref bytes),
                "InitializeProcThreadAttributeList");
            initialized = true;
            startup.Attributes = attributes;
            IntPtr[] standard = { startup.Info.Stdin, startup.Info.Stdout, startup.Info.Stderr };
            inherited = Marshal.AllocHGlobal(standard.Length * IntPtr.Size);
            Marshal.Copy(standard, 0, inherited, standard.Length);
            Require(UpdateProcThreadAttribute(attributes, 0, HandleListAttribute, inherited,
                new UIntPtr((uint)(standard.Length * IntPtr.Size)), IntPtr.Zero, IntPtr.Zero),
                "UpdateProcThreadAttribute(HANDLE_LIST)");
            assignedJob = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(assignedJob, job);
            Require(UpdateProcThreadAttribute(attributes, 0, JobListAttribute, assignedJob, new UIntPtr((uint)IntPtr.Size),
                IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute(JOB_LIST)");

            ProcessInformation result;
            uint flags = CreateSuspended | ExtendedStartupinfoPresent | (pty ? 0 : CreateNoWindow);
            Require(CreateProcessW(request.program, command, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero,
                request.cwd, ref startup, out result), "CreateProcessW");
            return result;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(inherited);
            Marshal.FreeHGlobal(assignedJob);
            Close(startup.Info.Stdin);
            Close(startup.Info.Stdout);
            Close(startup.Info.Stderr);
        }
    }

    /**
     * 终止尚在 Job 中的后代，并等到 Windows 确认进程树为空
     * @param job 当前启动器独占的 Job 句柄
     */
    private static void Reap(IntPtr job)
    {
        Require(TerminateJobObject(job, 1), "TerminateJobObject");
        Accounting info;
        do
        {
            Require(QueryInformationJobObject(job, JobAccounting, out info, Marshal.SizeOf(typeof(Accounting)),
                IntPtr.Zero), "QueryInformationJobObject");
            if (info.ActiveProcesses != 0) Thread.Sleep(10);
        } while (info.ActiveProcesses != 0);
    }

    /**
     * 接收一条有界控制消息
     * @param input 已验证对端身份的控制管道
     */
    private static string ReadRequest(StreamReader input)
    {
        StringBuilder line = new StringBuilder();
        int next;
        while ((next = input.Read()) >= 0 && next != '\n')
        {
            if (line.Length == MaxRequest) throw new InvalidDataException("Launcher request exceeds its size limit");
            line.Append((char)next);
        }
        if (next < 0) throw new EndOfStreamException("Launcher request ended before its delimiter");
        return line.ToString();
    }

    /**
     * 在真实控制通道失联或收到停止指令时触发回收
     * @param input 与终端 stdin 分开的输入端
     * @param cancel 进程等待集合里的停止事件
     */
    private static void WatchControl(StreamReader input, EventWaitHandle cancel)
    {
        try
        {
            // 启动参数之后只有取消指令，EOF 同样意味着监督进程失联
            input.Read();
        }
        catch (IOException) {}
        catch (ObjectDisposedException) {}
        try { cancel.Set(); }
        catch (ObjectDisposedException) {}
    }

    /**
     * 创建并管理一次已经授权的宿主进程树
     * @param supervisor 监督进程的固定内核句柄
     * @param input 已验证控制通道的读取端
     * @param output 已验证控制通道的写入端
     * @param codec 控制协议的 JSON 编解码器
     * @param pty 是否在启动器所属伪控制台运行目标
     */
    private static void Run(IntPtr supervisor, StreamReader input, StreamWriter output, JavaScriptSerializer codec,
        bool pty)
    {
        Invocation request = codec.Deserialize<Invocation>(ReadRequest(input));
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Require(job != IntPtr.Zero, "CreateJobObject");
        ProcessInformation target = new ProcessInformation();
        try
        {
            ExtendedLimits limits = new ExtendedLimits();
            limits.BasicLimitInformation.LimitFlags = KillOnJobClose;
            // Job 未命名且从不继承，启动器是唯一持有者
            Require(SetInformationJobObject(job, JobExtendedLimit, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))),
                "SetInformationJobObject");
            using (EventWaitHandle cancel = new EventWaitHandle(false, EventResetMode.ManualReset))
            {
                /** 并行监听控制通道，终端可以持续收写 */
                Thread listener = new Thread(delegate() { WatchControl(input, cancel); });
                listener.IsBackground = true;
                listener.Start();
                IntPtr cancelHandle = cancel.SafeWaitHandle.DangerousGetHandle();
                target = CreateTarget(job, request, pty);
                IntPtr[] waitHandles = { supervisor, cancelHandle, target.Process };
                // 启动前已经绑定 Job，监督者或取消事件就绪时不恢复挂起的目标
                uint ready = WaitForMultipleObjects((uint)waitHandles.Length, waitHandles, false, 0);
                if (ready == WaitTimeout)
                {
                    Require(ResumeThread(target.Thread) != Infinite, "ResumeThread");
                    output.WriteLine(codec.Serialize(new { status = "started", pid = target.ProcessId }));
                    ready = WaitForMultipleObjects((uint)waitHandles.Length, waitHandles, false, Infinite);
                }
                Require(ready < waitHandles.Length, "WaitForMultipleObjects");
                uint code = 1;
                bool normal = ready == 2;
                if (normal) Require(GetExitCodeProcess(target.Process, out code), "GetExitCodeProcess");
                Reap(job);
                output.WriteLine(codec.Serialize(new { status = "exited", exitCode = unchecked((int)code),
                    stopped = !normal }));
            }
        }
        finally
        {
            // 发生异常或启动器被终止时，关闭独占句柄同样触发 kill-on-close
            Close(job);
            Close(target.Thread);
            Close(target.Process);
        }
    }

    /**
     * 验证 launcher 调用、打开监督句柄并建立控制通道
     * @param args 监督 PID、一次性管道名和 stdin 模式
     */
    public static int Main(string[] args)
    {
        uint supervisorId;
        string handshake = Environment.GetEnvironmentVariable("NANO_WINDOWS_LAUNCHER_HANDSHAKE");
        // 身份验证材料只用于启动器，不能被目标程序继承
        Environment.SetEnvironmentVariable("NANO_WINDOWS_LAUNCHER_HANDSHAKE", null);
        if (args.Length != 3 || !uint.TryParse(args[0], out supervisorId) ||
            !Regex.IsMatch(handshake ?? "", "\\A[a-f0-9]{64}\\z") ||
            !Regex.IsMatch(args[1], "\\Anano-win-[a-f0-9]{32}\\z") ||
            (args[2] != "none" && args[2] != "pipe" && args[2] != "pty")) return 2;

        IntPtr supervisor = OpenProcess(Synchronize, false, supervisorId);
        if (supervisor == IntPtr.Zero) return 2;
        try
        {
            // 同一控制管道同时等待取消和写回状态，需要重叠 I/O
            using (NamedPipeClientStream control = new NamedPipeClientStream(".", args[1], PipeDirection.InOut,
                PipeOptions.Asynchronous))
            {
                control.Connect(5000);
                uint actual;
                if (!GetNamedPipeServerProcessId(control.SafePipeHandle.DangerousGetHandle(), out actual) ||
                    actual != supervisorId || WaitForSingleObject(supervisor, 0) != WaitTimeout) return 2;
                UTF8Encoding encoding = new UTF8Encoding(false, true);
                using (StreamReader input = new StreamReader(control, encoding, false, 4096, true))
                using (StreamWriter output = new StreamWriter(control, encoding, 4096, true))
                {
                    output.AutoFlush = true;
                    JavaScriptSerializer codec = new JavaScriptSerializer { MaxJsonLength = MaxRequest };
                    try
                    {
                        uint launcherId;
                        using (Process self = Process.GetCurrentProcess()) launcherId = (uint)self.Id;
                        output.WriteLine(codec.Serialize(new { status = "connected", pid = launcherId, handshake }));
                        Run(supervisor, input, output, codec, args[2] == "pty");
                        return 0;
                    }
                    catch (Exception error)
                    {
                        Win32Exception native = error as Win32Exception;
                        output.WriteLine(codec.Serialize(new { status = "error", message = error.Message,
                            code = native == null ? 0 : native.NativeErrorCode }));
                        return 1;
                    }
                }
            }
        }
        catch (IOException) { return 1; }
        catch (TimeoutException) { return 1; }
        finally { Close(supervisor); }
    }
}
