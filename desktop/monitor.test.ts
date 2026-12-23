import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { bindLifetime } from "./monitor-lifetime.cjs";
import { startupGuard, serialPreferences, acceptsFrame, themeBatch } from "./monitor-app.cjs";

test('a theme burst publishes only the final pair and preserves intervening layout changes', async () => {
	const settings = {theme:'sky', hudTheme:'panel', hudMode:1};
	const saved:typeof settings[] = [], published:typeof settings[] = [];
	const batch = themeBatch(settings, () => saved.push({...settings}), () => published.push({...settings}));
	const requests = [batch.set('theme','rose'), batch.set('hudTheme','system'), batch.set('theme','mint')];
	settings.hudMode = 5;
	expect(settings.theme).toBe('sky');
	expect(await Promise.all(requests)).toEqual([true,true,true]);
	expect(saved).toEqual([{theme:'mint',hudTheme:'system',hudMode:5}]);
	expect(published).toEqual(saved);
	const roundTrip = [batch.set('hudTheme','sky'),batch.set('hudTheme','system')];
	expect(batch.flush()).toBe(true);
	expect(await Promise.all(roundTrip)).toEqual([true,true]);
	expect(saved).toHaveLength(1);
	expect(published).toHaveLength(1);
});

test('failed theme writes roll back both choices and a shutdown flush saves the retry immediately', async () => {
	const settings = {theme:'iris',hudTheme:'sky'};
	let writable = false;
	const saved:typeof settings[] = [], published:typeof settings[] = [];
	const batch = themeBatch(settings, () => {
		if (!writable) throw Error('disk');
		saved.push({...settings});
	}, () => published.push({...settings}));
	const rejected = [batch.set('theme','rose'),batch.set('hudTheme','panel')];
	expect(batch.flush()).toBe(false);
	expect(await Promise.all(rejected)).toEqual([false,false]);
	expect(settings).toEqual({theme:'iris',hudTheme:'sky'});
	expect(published).toEqual([]);
	writable = true;
	const retry = batch.set('hudTheme','panel');
	expect(batch.flush()).toBe(true);
	expect(saved).toEqual([{theme:'iris',hudTheme:'panel'}]);
	expect(await retry).toBe(true);
	batch.flush();
	expect(published).toEqual(saved);
});

test('privileged actions require the active main frame, expected page and owning web contents', () => {
	const url = 'file:///sample/monitor.html';
	const frame = {url,detached:false};
	const owner = {mainFrame:frame};
	const event = {sender:owner,senderFrame:frame};
	expect(acceptsFrame(event,owner,url)).toBe(true);
	for (const senderFrame of [null,undefined,{...frame}]) expect(acceptsFrame({...event,senderFrame},owner,url)).toBe(false);
	expect(acceptsFrame({...event,sender:{mainFrame:frame}},owner,url)).toBe(false);
	expect(acceptsFrame(event,owner,url+'?other')).toBe(false);
	frame.detached = true;
	expect(acceptsFrame(event,owner,url)).toBe(false);
});

test("maintenance extends startup once and a stopped guard cannot restart", () => {
	const timers = new Map<() => void, number>();
	const clock = {
		setTimeout(fn: () => void, ms: number) { timers.set(fn, ms); return fn; },
		clearTimeout(fn: () => void) { timers.delete(fn); },
	};
	let failures = 0;
	const guard = startupGuard(() => failures++, clock);
	expect([...timers.values()]).toEqual([10000]);
	guard.maintenance();
	const deadline = timers.keys().next().value!;
	expect(timers.size).toBe(1);
	expect(timers.get(deadline)).toBeGreaterThan(10000);
	expect(timers.get(deadline)).toBeLessThanOrEqual(30 * 60 * 1000);
	guard.maintenance();
	expect([...timers.keys()]).toEqual([deadline]);
	deadline();
	expect(failures).toBe(1);
	guard.stop();
	guard.maintenance();
	expect(timers.size).toBe(0);
});

test("preferences wait for acknowledgement before comparing against the last saved value", async () => {
	const writes: string[] = [];
	const pending = Promise.withResolvers<boolean>();
	const started = Promise.withResolvers<void>();
	const save = serialPreferences(async (text: string) => {
		writes.push(text);
		if (text !== 'B') return true;
		started.resolve();
		return pending.promise;
	});
	expect(await save('A')).toBe(true);
	const middle = save('B');
	await started.promise;
	const last = save('A');
	await Promise.resolve();
	expect(writes).toEqual(['A', 'B']);
	pending.resolve(true);
	expect(await Promise.all([middle, last])).toEqual([true, true]);
	expect(writes).toEqual(['A', 'B', 'A']);
});

test('rapid date changes keep the latest backup preference and preserve intervening pricing changes', async () => {
	const writes:string[] = [];
	const gate = Promise.withResolvers<void>();
	const save = serialPreferences(async (text:string) => {
		writes.push(text);
		await gate.promise;
		return true;
	});
	const first = save('today', 'rates-a');
	await Promise.resolve();
	const queued = [save('week','rates-a'),save('month','rates-a'),save('day','rates-b'),save('all','rates-b')];
	gate.resolve();
	expect(await Promise.all([first,...queued])).toEqual([true,true,true,true,true]);
	expect(writes).toEqual(['today','month','all']);
});

test("a rejected preference update invalidates the old cache and leaves the queue usable", async () => {
	const writes: string[] = [];
	const save = serialPreferences(async (text: string) => {
		writes.push(text);
		if (text === 'C') throw new Error('disk');
		return text !== 'B';
	});
	await save('A');
	expect(await save('B')).toBe(false);
	await save('A');
	await expect(save('C')).rejects.toThrow('disk');
	await save('A');
	await save('A');
	expect(writes).toEqual(['A', 'B', 'A', 'C', 'A']);
});

test("closing hides, second launch restores and repeated quit drains exactly once", async () => {
	let visible = true, stops = 0, quits = 0, prevented = 0;
	const app = Object.assign(new EventEmitter(), { quit() { quits++; } });
	const win = Object.assign(new EventEmitter(), {
		hide() { visible = false; }, show() { visible = true; }, focus() {}, isMinimized() { return false; },
	});
	const event = { preventDefault() { prevented++; } };
	const lifetime = bindLifetime(app, win, async () => { stops++; });
	win.emit("close", event);
	expect(visible).toBe(false);
	expect(stops).toBe(0);
	app.emit("second-instance");
	expect(visible).toBe(true);
	app.emit("before-quit", event);
	app.emit("before-quit", event);
	await lifetime.stop();
	app.emit("before-quit", event);
	win.emit("close", event);
	expect({ quits, stops, prevented }).toEqual({ quits: 1, stops: 1, prevented: 3 });
});
