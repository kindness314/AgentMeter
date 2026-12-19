const { spawnSync } = require('node:child_process');
const { join, isAbsolute } = require('node:path');

// The Windows x64 Worker must be able to seal a backup while handling live
// input. A synchronous PowerShell child can time out on Bun's active pipes.
let native;
function windowsProtection(root) {
	const { dlopen, ptr, toArrayBuffer } = require('bun:ffi');
	const args = ['buffer','ptr','ptr','ptr','ptr','u32','buffer'];
	const crypto = dlopen(join(root,'System32','crypt32.dll'), {
		CryptProtectData:{args,returns:'i32'}, CryptUnprotectData:{args,returns:'i32'},
	});
	const kernel = dlopen('kernel32.dll',{LocalFree:{args:['ptr'],returns:'ptr'}});
	return (operation,bytes) => {
		// DATA_BLOB is a DWORD, four padding bytes and a pointer on Win64.
		const input = Buffer.alloc(16), output = Buffer.alloc(16);
		input.writeUInt32LE(bytes.length);
		input.writeBigUInt64LE(BigInt(ptr(bytes)),8);
		const fn = operation === 'Protect' ? crypto.symbols.CryptProtectData : crypto.symbols.CryptUnprotectData;
		if (!fn(input,null,null,null,null,1,output)) throw Error('Windows user protection failed');
		const address = Number(output.readBigUInt64LE(8));
		try {
			const view = new Uint8Array(toArrayBuffer(address,0,output.readUInt32LE()));
			try { return Buffer.from(view); } finally { view.fill(0); }
		} finally { kernel.symbols.LocalFree(address); }
	};
}

// stdin and stdout are private pipes. Never put credentials in argv, logs, or temp files.
function transform(operation, bytes) {
	const root = process.env.SystemRoot;
	if (process.platform !== 'win32' || !root || !isAbsolute(root)) throw new Error('Windows user protection unavailable');
	if (process.versions.bun && process.arch === 'x64') {
		native ??= windowsProtection(root);
		return native(operation,bytes);
	}
	const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const script = `$ErrorActionPreference='Stop'; Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1"; Add-Type -AssemblyName System.Security;
		$inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());
		$result=[Security.Cryptography.ProtectedData]::${operation}($inputBytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);
		[Console]::Out.Write([Convert]::ToBase64String($result))`;
	const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
		windowsHide:true, timeout:15000, input:bytes.toString('base64'), encoding:'utf8', maxBuffer:Math.max(65536,bytes.length*2),
		env:{SystemRoot:root, TEMP:process.env.TEMP, TMP:process.env.TMP, USERPROFILE:process.env.USERPROFILE},
	});
	if (result.status !== 0 || !result.stdout || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.stdout)) throw new Error('Windows user protection failed');
	return Buffer.from(result.stdout,'base64');
}
module.exports = { protect: bytes => transform('Protect',bytes), unprotect: bytes => transform('Unprotect',bytes) };
