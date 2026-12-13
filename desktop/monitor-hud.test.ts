import { expect, test } from 'bun:test';
const { place, drop, summarize, createTodayReader, createBudgetReader } = require('./monitor-hud.cjs');
const { glassRect } = require('./monitor-glass.cjs');

test('glass follows the largest physical overlap and clips only the refracting layer', () => {
	const displays = [{id:1,scale:1.5, bounds:{x:-1920,y:-320,width:1921,height:1080}},
		{id:2,scale:1, bounds:{x:0,y:0,width:1920,height:1080}}];
	expect(glassRect({x:-300,y:20,width:410,height:300},displays)).toEqual({x:-300,y:20,width:300,height:300,dpr:1.5,id:1});
	expect(glassRect({x:-10,y:20,width:410,height:300},displays)).toEqual({x:0,y:20,width:400,height:300,dpr:1,id:2});
	expect(glassRect({x:-350,y:20,width:310,height:300},displays.slice(1))).toBeNull();
	expect(glassRect({x:1800,y:1000,width:410,height:300},displays)).toEqual({x:1800,y:1000,width:120,height:80,dpr:1,id:2});
});

test('stacked displays clip a rounded pixel at the lower edge', () => {
	const displays = [{id:3,scale:1.25,bounds:{x:0,y:-900,width:1600,height:901}}, {id:4,scale:2,bounds:{x:0,y:0,width:2560,height:1440}}];
	expect(glassRect({x:500,y:-200,width:300,height:210},displays)).toEqual({x:500,y:-200,width:300,height:200,dpr:1.25,id:3});
});
const left = { x: -1280, y: -200, width: 1280, height: 720 };
const primary = { x: 0, y: 40, width: 1920, height: 1040 };
const size = { width: 320, height: 360 };

test('dock follows display edges and restores within a replacement work area', () => {
	const state = drop(left, size, { x: -324, y: 160 });
	expect(state.side).toBe('right');
	expect(place(primary, {width: 48, height: 56}, state)).toEqual({x: 1872, y: 1024, width: 48, height: 56});
	expect(place(primary, size, {...state, side: null})).toEqual({x: 1600, y: 720, ...size});
});

test('negative coordinates and resized modes stay visible', () => {
	const free = drop(left, size, {x: -900, y: -300});
	expect(free.side).toBeNull();
	expect(place(left, size, free)).toEqual({x: -900, y: -200, ...size});
	expect(drop(left, size, {x: -1300, y: 40}).side).toBe('left');
});

test('historical usage cannot make a missing or empty source appear active', () => {
	const result = {groups:[{key:'pi',total:7},{key:'omp',total:2}]};
	const sources = [{tool:'pi',status:'missing'},{tool:'omp',status:'empty'},{tool:'omp',status:'missing'}];
	expect(summarize({status:'empty',sources},result).tools.map((row:any)=>row.status)).toEqual(['missing','empty']);
	expect(summarize({status:'active',sources:[...sources,{tool:'pi',status:'active'}]},result).tools[0].status).toBe('active');
});

test('a commit during an overview read schedules one fresh shared result for both surfaces', async () => {
	const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	let revision = 1, calls = 0, status = 'active';
	const updates: Promise<{total:number}>[] = [];
	const reader = createTodayReader(async () => ({revision,status,sources:[]}), async () => {
		calls++;
		const total = revision * 10;
		started.resolve();
		await release.promise;
		return {totals:{total},groups:[]};
	}, () => updates.push(reader.read()));
	const initial = reader.read();
	await started.promise;
	revision++;
	reader.changed();
	revision++;
	reader.changed();
	release.resolve();
	await initial;
	expect((await Promise.all(updates)).map(s=>s.total)).toEqual([30]);
	status = 'failed';
	const [hud,quick] = await Promise.all([reader.read(),reader.read()]);
	expect(hud).toMatchObject({status:'failed',total:30});
	expect(quick).toEqual(hud);
	expect(calls).toBe(2);
});

test('a shared monthly budget prioritizes overruns, advances on future charges and resets on price and month changes', async () => {
	const now = new Date(2024, 1, 29, 10).getTime();
	const policy = { budgets: [{ currency: 'USD', limit: 10 }, { currency: 'CNY', limit: 2 }], sessionTokens: 100, perMinute: 2, spike: 2 };
	const rate = { tool: 'omp', provider: '', model: 'private-model', input: 3, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'CNY' };
	const calls: (number | undefined)[] = [];
	const reader = createBudgetReader(async ({cursor, from}: {cursor?: number; from: number}, receive: (page:string) => void) => {
		calls.push(cursor);
		if (from < now) {
			if (!cursor) {
				receive(JSON.stringify([1, { kind: 'usage', amount: 8, currency: 'USD', amountType: 'actual' }]));
				receive(JSON.stringify([1, { time: now, kind: 'usage', tool: 'omp', model: rate.model, input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }]));
			} else receive(JSON.stringify([1, { kind: 'usage', amount: 2, currency: 'USD', amountType: 'estimated' }]));
		}
		return { cursor: calls.length, append: !!cursor, nextAt: cursor ? null : now + 10 };
	});
	expect(await reader.read('a', now)).toBeUndefined();
	await reader.configure(policy, [rate]);
	const initial = await reader.read('a', now);
	expect(initial).toMatchObject({ currency: 'CNY', status: 'over', remaining: -1, warnings: 2 });
	expect(JSON.stringify(initial)).not.toContain(rate.model);
	expect(await reader.read('a', now + 5)).toEqual(initial);
	expect(calls).toHaveLength(1);
	await reader.read('a', now + 10);
	expect(calls).toEqual([undefined, 1]);
	await reader.configure(policy, [{ ...rate, input: 1 }]);
	expect(await reader.read('a', now + 10)).toMatchObject({ currency: 'USD', status: 'near', remaining: 2, warnings: 1 });
	expect(await reader.read('a', new Date(2024, 2, 1).getTime())).toMatchObject({ status: 'empty', remaining: null, warnings: 0 });
	expect(calls).toEqual([undefined, 1, undefined, undefined]);
	await reader.configure({ ...policy, budgets: [] }, []);
	expect(await reader.read('b', now)).toBeUndefined();
	expect(calls).toHaveLength(4);
});

test('heartbeat timestamps do not change displayed data until all instances are stale', () => {
	const view = (times:number[]) => summarize({status:'active',sources:times.map(lastSuccess=>({tool:'pi',status:'active',lastSuccess}))}, {groups:[]}, 500000);
	expect(view([200000])).toEqual(view([490000]));
	expect(view([199999]).tools[0].stale).toBe(true);
	expect(view([199999,490000]).tools[0].stale).toBe(false);
	expect(view([490000,199999]).tools[0].stale).toBe(false);
});

test('separates zero, missing, and failed tools without forwarding source paths', () => {
	const data = summarize({status: 'active', sources: [{tool:'pi',status:'failed',root:'private'}, {tool:'omp',status:'empty'}]}, {totals:{total:0},groups:[{key:'codex',total:0}]});
	expect(data.tools.map((row:any) => [row.tool,row.total,row.status])).toEqual([['codex',0,'missing'],['pi',null,'failed'],['omp',null,'empty']]);
	expect(JSON.stringify(data)).not.toContain('private');
});
