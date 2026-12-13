param([int]$OwnerProcess, [long]$OwnerHandle, [string]$Destination)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class SaveDialog {
    [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr owner);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog, int id);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, int msg, IntPtr a, string b);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, int msg, IntPtr a, IntPtr b);
    public static bool Submit(IntPtr owner, int process, string file) {
        IntPtr dialog = GetLastActivePopup(owner);
        int pid;
        GetWindowThreadProcessId(dialog, out pid);
        if (dialog == owner || pid != process) return false;
        IntPtr host = FindWindowEx(dialog, IntPtr.Zero, "DUIViewWndClassName", null);
        if (host == IntPtr.Zero) return false;
        IntPtr parent = FindWindowEx(host, IntPtr.Zero, "DirectUIHWND", null);
        if (parent == IntPtr.Zero) return false;
        IntPtr sink = IntPtr.Zero;
        while ((sink = FindWindowEx(parent, sink, "FloatNotifySink", null)) != IntPtr.Zero) {
            IntPtr combo = FindWindowEx(sink, IntPtr.Zero, "ComboBox", null);
            if (combo == IntPtr.Zero) continue;
            IntPtr edit = GetDlgItem(combo,1001);
            if (edit == IntPtr.Zero || SendMessage(edit, 12, IntPtr.Zero, file) == IntPtr.Zero) continue;
            return PostMessage(dialog, 273, (IntPtr)1, IntPtr.Zero);
        }
        return false;
    }
}
'@
$watch = [Diagnostics.Stopwatch]::StartNew()
do {
    if ([SaveDialog]::Submit([IntPtr]$OwnerHandle,$OwnerProcess,$Destination)) { exit 0 }
    Start-Sleep -Milliseconds 100
} while ($watch.ElapsedMilliseconds -lt 8000)
throw 'Owned save dialog was not available'
