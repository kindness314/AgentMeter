using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Compile for .NET Framework 4.8 x64. Only the SCM starts the collector.
sealed class Collector : ServiceBase {
    const string Name = "AgentMeterCollector";
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Data = Path.Combine(Root, "data");
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Lazy<SecurityIdentifier> Identity = new Lazy<SecurityIdentifier>(() => (SecurityIdentifier)new NTAccount("NT SERVICE", Name).Translate(typeof(SecurityIdentifier)));
    static SecurityIdentifier ServiceSid { get { return Identity.Value; } }
    const PipeAccessRights ClientRights = PipeAccessRights.ReadWrite | PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize;
    // Attach the service itself before any worker starts. Its children inherit the
    // job at creation, so even a crash between Process.Start and the first read
    // cannot orphan a database owner. The sole non-inheritable handle lives to exit.
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    static void BindLifetime() {
        // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
        var limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, (uint)limits.Length) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) throw new System.ComponentModel.Win32Exception();
    }
    readonly ManualResetEvent stopping = new ManualResetEvent(false);
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    Thread loop;
    SecurityIdentifier user;

    internal static NamedPipeServerStream Listen(string name, SecurityIdentifier owner, SecurityIdentifier peer) {
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.SetOwner(owner);
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.FullControl, AccessControlType.Allow));
        // Generic write includes CreateNewInstance. Grant individual rights instead.
        acl.AddAccessRule(new PipeAccessRule(peer, ClientRights, AccessControlType.Allow));
        return new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, acl);
    }
    internal static NamedPipeClientStream Connect(string name, SecurityIdentifier owner) {
        var pipe = new NamedPipeClientStream(".", name, ClientRights, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification, HandleInheritability.None);
        try {
            pipe.Connect(7000);
            if (!owner.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)))) throw new UnauthorizedAccessException();
            return pipe;
        } catch { pipe.Dispose(); throw; }
    }
    static StreamWriter Writer(Stream stream) {
        return new StreamWriter(stream, Utf8, 65536) { AutoFlush = true, NewLine = "\n" };
    }
    static int Client() {
        using (var pipe = Connect(Name, ServiceSid)) {
            var input = Console.OpenStandardInput();
            Task.Run(async delegate {
                try { await input.CopyToAsync(pipe); }
                finally { pipe.Dispose(); }
            });
            var reader = new StreamReader(pipe, Utf8, false, 65536);
            var output = Writer(Console.OpenStandardOutput());
            output.WriteLine("{\"type\":\"maintenance\"}");
            string line;
            while ((line = reader.ReadLine()) != null) {
                if (!line.StartsWith("!approve ", StringComparison.Ordinal)) { output.WriteLine(line); continue; }
                Guid challenge;
                if (!Guid.TryParseExact(line.Substring(9), "N", out challenge)) return 1;
                try {
                    Process.Start(new ProcessStartInfo(Path.Combine(Root, "Collector.exe"), "approve " + challenge.ToString("N")) {
                        UseShellExecute = true, WorkingDirectory = Root, Verb = "runas"
                    }).Dispose();
                } catch (System.ComponentModel.Win32Exception) { /* UAC cancellation expires this request. */ }
            }
        }
        return 0;
    }
    static int Approve(Guid challenge) {
        using (var pipe = Connect(Name + challenge.ToString("N"), ServiceSid)) {
            string action = new StreamReader(pipe, Utf8).ReadLine();
            if (action == null || !(action == "backup" || action.StartsWith("restore ", StringComparison.Ordinal))) return 1;
            bool ok = MessageBox.Show("Allow this AgentMeter operation?\n" + action, "AgentMeter Collector", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
            pipe.WriteByte(ok ? (byte)1 : (byte)0);
            pipe.Flush();
        }
        return 0;
    }
    bool Confirm(StreamWriter client, string action) {
        string nonce = Guid.NewGuid().ToString("N");
        using (var approval = Listen(Name + nonce, ServiceSid, new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null))) {
            client.WriteLine("!approve " + nonce);
            var connected = approval.BeginWaitForConnection(null, null);
            if (WaitHandle.WaitAny(new [] { connected.AsyncWaitHandle, stopping }, 60000) != 0) return false;
            approval.EndWaitForConnection(connected);
            Writer(approval).WriteLine(action);
            byte[] result = new byte[1];
            var read = approval.ReadAsync(result, 0, 1);
            return WaitHandle.WaitAny(new [] { ((IAsyncResult)read).AsyncWaitHandle, stopping }, 60000) == 0 && read.Result == 1 && result[0] == 1;
        }
    }
    static string ReadConfig(string name) {
        string file = Path.Combine(Data, name);
        return File.Exists(file) ? Convert.ToBase64String(File.ReadAllBytes(file)) : "";
    }
    static void Settings(string line) {
        string restored = Path.Combine(Data,"renderer.restore.json");
        if (line == "!restored") {
            string current = Path.Combine(Data,"renderer.json");
            if (File.Exists(restored) && File.Exists(current) && MatchesRestore(restored,File.ReadAllBytes(current))) File.Delete(restored);
            return;
        }
        int space = line.IndexOf(' ');
        if (space < 0) throw new InvalidDataException();
        string file;
        switch (line.Substring(0,space)) {
            case "!desktop": file = "desktop.json"; break;
            case "!renderer": file = "renderer.json"; break;
            case "!prices": file = "model-prices.json"; break;
            default: throw new InvalidDataException();
        }
        var bytes = Convert.FromBase64String(line.Substring(space+1));
        if (bytes.Length > (file == "model-prices.json" ? 32 << 20 : 1 << 20)) throw new InvalidDataException();
        if (file == "renderer.json" && File.Exists(restored) && !MatchesRestore(restored,bytes)) return;
        string target = Path.Combine(Data, file), temp = target + ".tmp";
        File.WriteAllBytes(temp, bytes);
        if (File.Exists(target)) File.Replace(temp, target, null);
        else File.Move(temp, target);
    }
    static bool MatchesRestore(string restored, byte[] bytes) {
        var json = new JavaScriptSerializer { RecursionLimit = 10, MaxJsonLength = 1 << 20 };
        var expected = json.Deserialize<Dictionary<string,object>>(File.ReadAllText(restored,Utf8));
        var current = json.Deserialize<Dictionary<string,object>>(Utf8.GetString(bytes));
        // Older backups omit monitorDashboard. Only restored keys must match.
        foreach (var pair in expected) {
            object value;
            if (!current.TryGetValue(pair.Key,out value) || !Object.Equals(pair.Value,value)) return false;
        }
        return true;
    }
    // Bound lines before allocating an entire untrusted request.
    static IEnumerable<string> Frames(Stream input) {
        var reader = new StreamReader(input, Utf8, false, 65536);
        var buffer = new char[16384];
        var line = new StringBuilder();
        int n;
        bool first = true;
        while ((n = reader.Read(buffer, 0, buffer.Length)) > 0) {
            for (int i = 0; i < n; i++) {
                if (first) {
                    first = false;
                    if (buffer[i] == '\uFEFF') continue;
                }
                if (buffer[i] == '\n') { yield return line.ToString(); line = new StringBuilder(); }
                else {
                    if (line.Length >= (line.Length > 0 && line[0] == '!' ? 45 << 20 : 4096)) throw new InvalidDataException();
                    line.Append(buffer[i]);
                }
            }
        }
    }
    internal static Process StartWorker() {
        var info = new ProcessStartInfo(Path.Combine(Root,"monitor-runtime.exe"), "\"" + Path.Combine(Data,"history.db") + "\" --isolated") {
            WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, StandardOutputEncoding = Utf8
        };
        var env = info.EnvironmentVariables;
        env.Clear();
        env["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        env["PATH"] = Environment.SystemDirectory;
        env["TEMP"] = env["TMP"] = env["HOME"] = env["USERPROFILE"] = Data;
        env["AGENTMETER_SOURCE_HOME"] = File.ReadAllText(Path.Combine(Root,"home.txt"));
        env["AGENTMETER_ROOTS"] = File.ReadAllText(Path.Combine(Root,"roots.json"));
        return Process.Start(info);
    }
    internal static bool AwaitReady(Process worker) {
        string line;
        while ((line = worker.StandardOutput.ReadLine()) != null) {
            if (line == "{\"type\":\"ready\"}") return true;
        }
        return false;
    }
    internal void Session(Process worker, NamedPipeServerStream pipe) {
        var send = Writer(worker.StandardInput.BaseStream);
        var output = worker.StandardOutput;
        string line;
        if (File.Exists(Path.Combine(Data,"renderer.restore.json")) || File.Exists(Path.Combine(Data,"renderer.json"))) {
            send.WriteLine("{\"type\":\"preferences\"}");
            do { line = output.ReadLine(); if (line == null) return; } while (line == "{\"type\":\"changed\"}");
        }
        var changed = output.ReadLineAsync();
        var connected = pipe.BeginWaitForConnection(null, null);
        while (WaitHandle.WaitAny(new [] {connected.AsyncWaitHandle, ((IAsyncResult)changed).AsyncWaitHandle, stopping}) == 1) {
            if (changed.Result == null) return;
            changed = output.ReadLineAsync();
        }
        if (stopping.WaitOne(0)) return;
        pipe.EndWaitForConnection(connected);
        var client = Writer(pipe);
        client.WriteLine("{\"type\":\"ready\",\"paged\":true,\"desktop\":\"" + ReadConfig("desktop.json") + "\",\"restored\":\"" + ReadConfig("renderer.restore.json") + "\"}");
        var json = new JavaScriptSerializer { RecursionLimit = 10, MaxJsonLength = 4096 };
        var frames = Frames(pipe).GetEnumerator();
        var next = Task.Run(() => frames.MoveNext());
        while (!stopping.WaitOne(0)) {
            int completed = WaitHandle.WaitAny(new [] {((IAsyncResult)changed).AsyncWaitHandle, ((IAsyncResult)next).AsyncWaitHandle, stopping});
            if (completed == 2) return;
            if (completed == 0) {
                if (changed.Result == null) return;
                client.WriteLine(changed.Result);
                changed = output.ReadLineAsync();
                continue;
            }
            if (!next.Result) return;
            string frame = frames.Current;
            if (frame.StartsWith("!", StringComparison.Ordinal)) Settings(frame);
            else {
                var request = json.Deserialize<Dictionary<string,object>>(frame);
                string type = (string)request["type"];
                if (type == "shutdown") return;
                bool allowed = false;
                switch (type) {
                    case "backup": allowed = request.Count == 1 && Confirm(client, type); break;
                    case "restore":
                        string id = request["id"] as string;
                        allowed = request.Count == 2 && id != null && System.Text.RegularExpressions.Regex.IsMatch(id, @"\A[a-zA-Z0-9_.-]{1,128}\z") && Confirm(client, "restore " + id);
                        break;
                    case "dashboard": case "today": case "charges": case "events": case "more": case "preferences":
                    case "backups": case "verify": case "digests":
                    case "rescan": case "rebuild": case "cancelRestore": allowed = true; break;
                }
                // Re-serialize the checked object so duplicate keys cannot change the worker operation.
                if (!allowed) client.WriteLine("{\"type\":\"result\",\"ok\":false}");
                else {
                    send.WriteLine(json.Serialize(request));
                    do {
                        line = changed.Result;
                        if (line == null) return;
                        client.WriteLine(line);
                        changed = output.ReadLineAsync();
                    } while (line.StartsWith("[", StringComparison.Ordinal) || line == "{\"type\":\"changed\"}");
                }
            }
            next = Task.Run(() => frames.MoveNext());
        }
    }
    void RunLoop() {
        do {
            try {
                using (var pipe = Listen(Name, ServiceSid, user))
                using (var worker = StartWorker()) {
                    try {
                        if (AwaitReady(worker)) {
                            ready.Set();
                            Session(worker, pipe);
                        }
                    }
                    finally {
                        pipe.Dispose();
                        worker.StandardInput.Close();
                        if (!worker.WaitForExit(5000)) worker.Kill();
                    }
                }
            } catch (Exception e) {
                // Never log arguments, source paths or worker output.
                Trace.TraceWarning("Collector session ended ({0})", e.GetType().Name);
            }
        } while (!stopping.WaitOne(500));
    }
    protected override void OnStart(string[] args) {
        if (!ServiceSid.Equals(WindowsIdentity.GetCurrent().User)) throw new UnauthorizedAccessException();
        BindLifetime();
        user = new SecurityIdentifier(File.ReadAllText(Path.Combine(Root,"owner.txt")));
        loop = new Thread(RunLoop) { IsBackground = true };
        loop.Start();
        // During replacement, SCM must not report Running until the worker has opened its store.
        if (args.Length == 1 && args[0] == "upgrade") {
            RequestAdditionalTime(60000);
            if (!ready.WaitOne(45000)) {
                stopping.Set();
                loop.Join(7000);
                throw new System.TimeoutException("Collector did not become ready");
            }
        }
    }
    protected override void OnStop() { stopping.Set(); loop.Join(7000); }
    static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "client") return Client();
            Guid nonce;
            if (args.Length == 2 && args[0] == "approve" && Guid.TryParseExact(args[1], "N", out nonce)) return Approve(nonce);
            if (args.Length != 0 || Environment.UserInteractive) return 1;
            ServiceBase.Run(new Collector { ServiceName = Name, AutoLog = false });
            return 0;
        } catch (Exception error) {
            if (args.Length == 1 && args[0] == "client") Console.Error.WriteLine(error.GetType().Name);
            return 1;
        }
    }
}
