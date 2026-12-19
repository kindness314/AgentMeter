import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createConsent } from './monitor-consent.cjs';

const actions = ['save', 'copy', 'backup', 'restore', 'chooseBackupCopy', 'disableBackupCopy'];
const denied = 'MONITOR_CONSENT_DENIED';
const win = {
	isFocused: () => true, isVisible: () => true, isDestroyed: () => false,
	getNativeWindowHandle: () => Buffer.from([23, 0, 0, 0, 0, 0, 0, 0]),
};

type Reply = {stdout: string, stderr: string};
function verifier(reply: (challenge: string) => Reply | Promise<Reply>) {
	return {
		platform: 'win32', env: {SystemRoot:'C:\\Windows', PATH:'C:\\untrusted', MONITOR_CHALLENGE:'forged'},
		run(file: string, _args: string[], options: {env: Record<string, string>}) {
			if (file !== 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' || options.env.PATH ||
				options.env.MONITOR_HWND !== '23' || !options.env.MONITOR_CHALLENGE || options.env.MONITOR_CHALLENGE === 'forged') {
				throw new Error('Untrusted verification request');
			}
			return reply(options.env.MONITOR_CHALLENGE);
		},
	};
}

test('ordinary mode permits the actions without a Windows prompt', async () => {
	let prompts = 0;
	const consent = createConsent(false, win, verifier(() => { prompts++; throw new Error('unexpected prompt'); }));
	for (const action of actions) await consent(action);
	expect(prompts).toBe(0);
});

test('each sensitive action requires a fresh result even after a successful verification', async () => {
	let previous = '';
	const consent = createConsent(true, win, verifier(challenge => {
		const stdout = previous || challenge;
		previous = challenge;
		return {stdout, stderr:''};
	}));
	for (const action of actions) {
		previous = '';
		await consent(action);
		await expect(consent(action)).rejects.toThrow(denied);
	}
});

test('cancellation, timeout, unexpected output and helper errors cannot authorize export', async () => {
	for (const host of [
		verifier(() => ({stdout:'',stderr:''})), verifier(() => ({stdout:'Verified',stderr:''})),
		verifier(challenge => ({stdout:challenge,stderr:'error'})),
		verifier(challenge => ({stdout:challenge + '\n',stderr:''})),
		verifier(async () => { throw new Error('timeout'); }),
	]) await expect(createConsent(true, win, host)('save')).rejects.toThrow(denied);
});

test('invalid policy, helper location, window and caller-supplied action fail before launching a prompt', async () => {
	let prompts = 0;
	const host = verifier(stdout => { prompts++; return {stdout, stderr:''}; });
	await expect(createConsent(undefined, win, host)('copy')).rejects.toThrow(denied);
	await expect(createConsent(true, win, {...host, platform:'linux'})('restore')).rejects.toThrow(denied);
	await expect(createConsent(true, {...win,isFocused:() => false}, host)('copy')).rejects.toThrow(denied);
	await expect(createConsent(true, win, host)('save; exit 0')).rejects.toThrow(denied);
	for (const root of ['', 'relative', '\\\\server\\share', 'C:\\Windows\\..\\user']) {
		host.env.SystemRoot = root;
		await expect(createConsent(true, win, host)('backup')).rejects.toThrow(denied);
	}
	expect(prompts).toBe(0);
});

test('a pending prompt cannot approve another action or a window hidden during verification', async () => {
	let visible = true;
	const pending = Promise.withResolvers<void>();
	const consent = createConsent(true, {...win, isVisible:() => visible}, verifier(async stdout => {
		await pending.promise;
		return {stdout, stderr:''};
	}));
	const copy = consent('copy');
	await expect(consent('restore')).rejects.toThrow(denied);
	visible = false;
	pending.resolve();
	await expect(copy).rejects.toThrow(denied);
	visible = true;
	await consent('restore');
});

test('the bridge reports failed consent without exposing internal IPC errors to the page', async () => {
	let monitor!: Record<string, (...args: unknown[]) => Promise<unknown>>;
	let reason = denied;
	const electron = {
		contextBridge: {exposeInMainWorld(_key: string, api: typeof monitor) { monitor = api; }},
		ipcRenderer: {on() {}, async invoke() { throw new Error(`private path: ${reason}`); }},
	};
	runInNewContext(readFileSync(new URL('./monitor-preload.cjs', import.meta.url), 'utf8'), {require:() => electron});
	for (const action of actions) {
		const error = await monitor[action]('report', true).catch(e => e);
		expect(error.message).toBe(denied);
	}
	reason = 'disk error';
	await expect(monitor.save('json', '{}')).rejects.toThrow('MONITOR_ACTION_FAILED');
});
