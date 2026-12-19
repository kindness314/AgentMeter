using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Collections.Generic;

// Compiled alongside the service host, with its own entry point. No SCM changes.
static class PipeCheck {
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static void Require(bool ok, string message) { if (!ok) throw new InvalidDataException(message); }
    static string Read(StreamReader input) {
        while (true) {
            var line = input.ReadLineAsync();
            Require(line.Wait(10000) && line.Result != null, "Collector pipe closed or timed out");
            if (line.Result == "{\"type\":\"changed\"}") continue;
            if (line.Result.StartsWith("{")) {
                var reply = Json.Deserialize<Dictionary<string,object>>(line.Result);
                Console.WriteLine("Pipe reply: " + reply["type"] + " (" + String.Join(",",reply.Keys) + ")");
            }
            return line.Result;
        }
    }
    static int Main() {
        try { Run(); return 0; }
        catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }
    static void Run() {
        var user = WindowsIdentity.GetCurrent().User;
        var other = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var name = "AgentMeterCheck" + Guid.NewGuid().ToString("N");
        using (var server = Collector.Listen(name, user, user)) {
            var accept = server.BeginWaitForConnection(null, null);
            try {
                using (Collector.Connect(name, other)) throw new Exception("Unexpected pipe owner accepted");
            } catch (UnauthorizedAccessException) { }
            server.EndWaitForConnection(accept);
        }
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string home = Path.Combine(root, "fixture");
        string sessions = Path.Combine(home, ".pi", "agent", "sessions");
        Directory.CreateDirectory(sessions);
        Directory.CreateDirectory(Path.Combine(root, "data"));
        File.WriteAllText(Path.Combine(root,"home.txt"),home,Utf8);
        File.WriteAllText(Path.Combine(root,"roots.json"),Json.Serialize(new[]{sessions}),Utf8);
        using (var host = new Collector())
        using (var server = Collector.Listen(name, user, user))
        using (var worker = Collector.StartWorker()) {
            try {
                var ready = Task.Run(()=>Collector.AwaitReady(worker));
                Require(ready.Wait(10000) && ready.Result,"Worker did not open storage");
                var request = new StreamWriter(worker.StandardInput.BaseStream,Utf8) { AutoFlush=true,NewLine="\n" };
                request.WriteLine("{\"type\":\"dashboard\"}");
                var empty = Json.Deserialize<Dictionary<string,object>>(Read(worker.StandardOutput));
                Require((string)empty["status"]=="empty" && (int)empty["count"]==0,"Expected an empty source");
                // No client has connected. New usage must appear in the persisted database.
                File.WriteAllText(Path.Combine(sessions,"sample.jsonl"),"{\"type\":\"session\",\"id\":\"sample\",\"timestamp\":\"2026-01-01T00:00:00Z\"}\n{\"type\":\"message\",\"id\":\"one\",\"timestamp\":\"2026-01-01T00:01:00Z\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input\":10,\"output\":7}}}\n",Utf8);
                var changed = worker.StandardOutput.ReadLineAsync();
                Require(changed.Wait(10000) && changed.Result=="{\"type\":\"changed\"}","No background import notification");
                string data = Path.Combine(root,"data"), marker = Path.Combine(data,"renderer.restore.json");
                string config = "{\"monitorPeriod\":\"today\",\"monitorPrices\":null,\"monitorBudget\":null}";
                string stale = config.Replace("today","week");
                string damaged = config.Replace("null","\"{\"");
                File.WriteAllText(Path.Combine(data,"renderer.json"),stale,Utf8);
                File.WriteAllText(marker,damaged,Utf8);
                Task serving;
                using (var created = new System.Threading.ManualResetEvent(false))
                using (var watcher = new FileSystemWatcher(data,"auto-*")) {
                    watcher.IncludeSubdirectories = true;
                    watcher.Renamed += (sender,args)=>created.Set();
                    watcher.EnableRaisingEvents = true;
                    serving = Task.Run(()=>host.Session(worker,server));
                    Require(created.WaitOne(10000),"No automatic backup before client connected");
                }
                using (var client = Collector.Connect(name,user)) {
                    var reader = new StreamReader(client,Utf8);
                    var writer = new StreamWriter(client,Utf8) { NewLine = "\n",AutoFlush=true };
                    var readyMessage = Json.Deserialize<Dictionary<string,object>>(Read(reader));
                    Require((string)readyMessage["type"]=="ready" && (bool)readyMessage["paged"],"No paged reader");
                    Require((string)readyMessage["restored"]==Convert.ToBase64String(Utf8.GetBytes(damaged)),"Restore lost before acknowledgment");
                    writer.WriteLine("\uFEFF!renderer " + Convert.ToBase64String(Utf8.GetBytes(stale)));
                    writer.WriteLine("!restored");
                    writer.WriteLine("{\"type\":\"backups\"}");
                    var status = (Dictionary<string,object>)Json.Deserialize<Dictionary<string,object>>(Read(reader))["ok"];
                    Require((bool)status["settingsInvalid"] && File.Exists(marker),"Stale client displaced restored preferences");
                    writer.WriteLine("!renderer " + Convert.ToBase64String(Utf8.GetBytes(damaged)));
                    writer.WriteLine("{\"type\":\"preferences\"}");
                    Require((bool)Json.Deserialize<Dictionary<string,object>>(Read(reader))["ok"],"Settings rejected");
                    writer.WriteLine("!restored");
                    writer.WriteLine("!renderer " + Convert.ToBase64String(Utf8.GetBytes(config)));
                    writer.WriteLine("{\"type\":\"preferences\"}");
                    Require((bool)Json.Deserialize<Dictionary<string,object>>(Read(reader))["ok"],"Corrected preferences rejected");
                    writer.WriteLine("{\"type\":\"backups\"}");
                    status = (Dictionary<string,object>)Json.Deserialize<Dictionary<string,object>>(Read(reader))["ok"];
                    Require(!(bool)status["settingsInvalid"],"Corrected settings not loaded");
                    foreach (var action in new[]{"backupCopy","add","remove","unrecognized"}) {
                        writer.WriteLine(Json.Serialize(new {type=action,root=home}));
                        Require(Read(reader)=="{\"type\":\"result\",\"ok\":false}","Unauthorized action");
                    }
                    writer.WriteLine("{\"type\":\"dashboard\"}");
                    var summary = Json.Deserialize<Dictionary<string,object>>(Read(reader));
                    Require(Convert.ToInt32(summary["total"])==17,"Missing background usage");
                    Require(!File.Exists(marker) && File.ReadAllText(Path.Combine(data,"renderer.json"))==config,"Restore not acknowledged");
                    writer.WriteLine("{\"type\":\"events\",\"paged\":true}");
                    Require(Read(reader).StartsWith("[2,"),"Unexpected events");
                    Require(Read(reader).StartsWith("{\"type\":\"end\""),"Missing page terminator");
                    writer.WriteLine("{\"type\":\"more\"}");
                    Require(Read(reader)=="{\"type\":\"invalid\"}","Orphan continuation must be rejected by worker");
                    writer.WriteLine("{\"type\":\"shutdown\"}");
                    Require(serving.Wait(5000),"Client did not disconnect");
                }
            } finally {
                worker.StandardInput.Close();
                if (!worker.WaitForExit(5000)) { worker.Kill(); throw new Exception("Worker survived EOF"); }
                Require(worker.ExitCode==0,"Worker error");
            }
        }
        Console.WriteLine("Pipe owner rejection, background writes, preferences, restricted actions, event streaming and shutdown passed");
    }
}
