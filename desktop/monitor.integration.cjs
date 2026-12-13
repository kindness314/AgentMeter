const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { createServer } = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const electron = require("electron");

async function checkExit(child, script) {
	let errors = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', chunk => { errors += chunk; process.stderr.write(chunk); });
	const [code] = await once(child, 'close');
	assert.equal(code, 0, script);
	assert.doesNotMatch(errors, /Object has been destroyed|No handler registered|ERR_STREAM_WRITE_AFTER_END|UnhandledPromiseRejection/);
}

async function run() {
	const root = fs.mkdtempSync(path.resolve(__dirname, "../.tmp/desktop-"));
	// Windows shell dialogs resolve these relative to the redirected USERPROFILE.
	const folders = ['Desktop', 'Documents', 'Downloads'];
	let connections = 0;
	const server = createServer(socket => { connections++; socket.destroy(); });
	try {
		for (const folder of folders) fs.mkdirSync(path.join(root, folder));
		server.listen(7317, "127.0.0.1");
		try { await once(server, "listening"); } catch (error) {
			if (error.code !== "EADDRINUSE") throw error;
			console.log("7317 already occupied by another service");
		}
		const env = { ...process.env, APPDATA: root, LOCALAPPDATA: root, USERPROFILE: root, HOME: root, TEMP: root, TMP: root,
			OMP_SEE_TEST_SECONDARY: '1' };
		for (const script of ["monitor-smoke.cjs", "monitor-launch-check.cjs"]) {
			const child = spawn(electron, [path.join(__dirname, script), path.basename(root)], {
				env: script === 'monitor-launch-check.cjs' ? {...env, PATH:root} : env,
				timeout: 50000, stdio: ['ignore','inherit','pipe'] });
			await checkExit(child, script);
		}
		const parent = spawn(electron, [path.join(__dirname, "monitor-smoke.cjs"), path.basename(root), "parent-loss"], {
			env, timeout: 10000, stdio: ['ignore','inherit','pipe'],
		});
		await checkExit(parent, 'parent-loss');
		const pid = Number(fs.readFileSync(path.join(root, "worker.pid"), "utf8"));
		assert.ok(Number.isSafeInteger(pid) && pid > 0);
		for (let attempt = 0; attempt < 30; attempt++) {
			try { process.kill(pid, 0); } catch (error) {
				if (error.code === "ESRCH") break;
				throw error;
			}
			await delay(100);
		}
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		console.log("Worker stopped after parent loss");
		assert.equal(connections, 0);
	} finally {
		server.close();
		// An IME can outlive the dialog and continue resolving folders under the same profile.
		const items = fs.readdirSync(root);
		const retained = items.some(item => item.toLowerCase() === 'appdata');
		for (const item of items) {
			if (item.toLowerCase() === 'appdata' || (retained && folders.includes(item))) continue;
			fs.rmSync(path.join(root,item), {recursive:true,maxRetries:3});
		}
		if (!fs.readdirSync(root).length) fs.rmdirSync(root);
		else console.log('Retained external input-method data and shell folders in',root);
	}
}
run().catch(error => { console.error(error); process.exitCode = 1; });
