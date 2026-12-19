import { expect, test } from 'bun:test';
import { authorize, collectorCommand, settingsFrame } from './monitor-isolation.cjs';

test('isolated launch never passes a local history path or falls back to a worker', () => {
	expect(collectorCommand('C:\\Program Files')).toEqual(['C:\\Program Files\\AgentMeterCollector\\Collector.exe','client']);
	expect(() => collectorCommand(undefined)).toThrow();
	expect(() => collectorCommand('relative')).toThrow();
});

test('only fixed configuration files can be synchronized and line breaks stay inside the frame', () => {
	const frame = settingsFrame('renderer', '{\n"monitorBudget":"预算"\n}');
	expect(frame.split('\n')).toHaveLength(2);
	expect(Buffer.from(frame.split(' ')[1], 'base64').toString()).toBe('{\n"monitorBudget":"预算"\n}');
	expect(() => settingsFrame('../history.db', '{}')).toThrow();
});

test('consent cannot outlive a navigated frame or a closed window', async () => {
	for (const name of ['save','copy','restore','chooseBackupCopy','disableBackupCopy','backup']) {
		let valid = true;
		await expect(authorize(name, async (requested:string) => { expect(requested).toBe(name); valid = false; return true; }, () => valid)).rejects.toThrow('MONITOR_CONSENT_DENIED');
		await expect(authorize(name, async () => false, () => true)).rejects.toThrow('MONITOR_CONSENT_DENIED');
	}
	await authorize('snapshot', async () => { throw Error('unexpected prompt'); }, () => true);
});
