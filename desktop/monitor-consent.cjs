const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { win32 } = require('node:path');
const { promisify } = require('node:util');

const prompts = new Map([
	['copy', '将用量报告复制到剪贴板'], ['save', '导出报告或诊断文件'],
	['restore', '安排从备份恢复历史和设置'], ['backup', '立即备份并按设置复制到独立目录'],
	['chooseBackupCopy', '设置独立备份副本目录'], ['disableBackupCopy', '停止复制独立备份副本'],
]);

// Desktop apps must use the HWND interop API. Windows PowerShell supplies the
// .NET Framework WinRT projection, but not the desktop interface from the SDK.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSModuleAutoLoadingPreference = 'None'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$verifier = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]
$availability = [Windows.Security.Credentials.UI.UserConsentVerifierAvailability, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]
$result = [Windows.Security.Credentials.UI.UserConsentVerificationResult, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]
foreach ($method in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
    if ($method.Name -eq 'AsTask' -and $method.GetParameters().Count -eq 1 -and
        $method.GetGenericArguments().Count -eq 1 -and $method.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*') {
        $asTask = $method
        break
    }
}
function Wait-Result($operation, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}
$state = Wait-Result ($verifier::CheckAvailabilityAsync()) $availability
if (!$state.Equals($availability::Available)) { exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;

public static class MonitorConsent {
    // UserConsentVerifierInterop.h and Windows.Security.Credentials.UI.h
    [ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
    interface IUserConsentVerifierInterop {
        [PreserveSig]
        int RequestVerificationForWindowAsync(IntPtr hwnd, IntPtr message, [In] ref Guid iid, out IntPtr operation);
    }

    public static object Request(Type verifier, long handle, string prompt) {
        var factory = (IUserConsentVerifierInterop)WindowsRuntimeMarshal.GetActivationFactory(verifier);
        var iid = new Guid("fd596ffd-2318-558f-9dbe-d21df43764a5"); // IAsyncOperation<UserConsentVerificationResult>
        IntPtr message = WindowsRuntimeMarshal.StringToHString(prompt);
        IntPtr operation = IntPtr.Zero;
        try {
            int hr = factory.RequestVerificationForWindowAsync(new IntPtr(handle), message, ref iid, out operation);
            if (hr != 0 || operation == IntPtr.Zero) throw new COMException("Verification unavailable", hr);
            return Marshal.GetObjectForIUnknown(operation);
        } finally {
            if (operation != IntPtr.Zero) Marshal.Release(operation);
            WindowsRuntimeMarshal.FreeHString(message);
        }
    }
}
'@
$request = [MonitorConsent]::Request($verifier, [long]$env:MONITOR_HWND, $env:MONITOR_PROMPT)
$answer = Wait-Result $request $result
if (!$answer.Equals($result::Verified)) { exit 1 }
[Console]::Out.Write($env:MONITOR_CHALLENGE)
`;

const system = {platform:process.platform, env:process.env, run:promisify(execFile)};
async function verifyWindow(win, prompt, {platform, env, run}) {
	const {SystemRoot, TEMP, TMP, USERPROFILE} = env;
	if (platform !== 'win32' || !/^[a-z]:\\Windows$/i.test(SystemRoot) ||
		(env.windir && env.windir.toLowerCase() !== SystemRoot.toLowerCase())) return false;
	if (win.isDestroyed() || !win.isVisible() || !win.isFocused()) return false;
	const handle = win.getNativeWindowHandle().readBigUInt64LE();
	if (!handle) return false;
	const cwd = win32.join(SystemRoot, 'System32');
	const exe = win32.join(cwd, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const challenge = randomUUID();
	const {stdout, stderr} = await run(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Mta', '-Command', script], {
		cwd, windowsHide:true, timeout:90000, maxBuffer:4096, encoding:'utf8',
		env:{SystemRoot, TEMP, TMP, USERPROFILE, MONITOR_HWND:String(handle), MONITOR_PROMPT:`AgentMeter 请求${prompt}，请验证本人身份。`,
			MONITOR_CHALLENGE:challenge},
	});
	return stdout === challenge && stderr === '' && !win.isDestroyed() && win.isVisible();
}

// The main process supplies both the mode and the registered handler name.
// A successful request authorizes only its own awaiting handler.
function createConsent(enhanced, win, host = system) {
	let pending = false;
	return async action => {
		if (enhanced === false) return;
		const prompt = prompts.get(action);
		if (enhanced === true && prompt && !pending) {
			pending = true;
			try {
				if (await verifyWindow(win, prompt, host)) return;
			} catch { /* Do not forward helper errors, arguments or environment over IPC. */ }
			finally { pending = false; }
		}
		throw new Error('MONITOR_CONSENT_DENIED');
	};
}

module.exports = {createConsent};
