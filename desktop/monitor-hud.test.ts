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

const { validateLayout, displayState, confinedPoint, dropdownBounds, taskbarBounds, hudDrop } = require('./monitor-hud.cjs');
const screens = [{id:1,workArea:primary},{id:2,workArea:left}];
test('layout accepts ordered subsets and rejects unusable or unavailable settings', () => {
	const layout = {metrics:['rate','total'],fontSize:16,opacity:50,locked:true,display:2};
	expect(validateLayout({...layout,extra:'private'},screens)).toEqual(layout);
	for (const change of [{metrics:[]},{metrics:['rate','rate']},{metrics:['path']},{fontSize:10},{fontSize:17},
		{opacity:49},{opacity:100.1},{locked:1},{display:3}]) {
		expect(() => validateLayout({...layout,...change},screens)).toThrow();
	}
	expect(() => validateLayout({...layout,display:1},screens.slice(1))).toThrow();
});

test('single-line HUD mode can be selected without accepting invalid size indexes', () => {
	const layout = {metrics:['total'],fontSize:13,opacity:100,locked:false,display:1};
	expect(validateLayout({...layout,mode:3},screens).mode).toBe(3);
	expect(validateLayout({...layout,mode:4},screens).mode).toBe(4);
	expect(validateLayout({...layout,mode:5,taskbarX:0},screens).taskbarX).toBe(0);
	for (const mode of [6,-1,'3',1.5,null]) expect(() => validateLayout({...layout,mode},screens)).toThrow();
	for (const taskbarX of [-0.1,1.1,'0',NaN,null]) expect(() => validateLayout({...layout,mode:5,taskbarX},screens)).toThrow();
});

test('taskbar trigger stays in the reserved strip and the drawer fits above it on either edge', () => {
	const screen = {bounds:{...left,height:768},workArea:left};
	const start = taskbarBounds(screen,0), end = taskbarBounds(screen,1);
	expect(start.bar.x).toBe(left.x);
	expect(start.drawer.x).toBe(left.x);
	expect(end.bar.x+end.bar.width).toBe(0);
	expect(end.drawer.x+end.drawer.width).toBe(0);
	for (const {bar,drawer} of [start,end,taskbarBounds(screen,0.5)]) {
		expect(bar.y).toBeGreaterThanOrEqual(520);
		expect(bar.y+bar.height).toBeLessThanOrEqual(568);
		expect(drawer.y+drawer.height).toBeLessThanOrEqual(520);
		expect(drawer.y).toBeGreaterThanOrEqual(left.y);
		expect(drawer.x).toBeLessThanOrEqual(bar.x);
		expect(drawer.x+drawer.width).toBeGreaterThanOrEqual(bar.x+bar.width);
	}
	const hidden = taskbarBounds({bounds:left,workArea:left},0.5);
	expect(hidden.bar.y+hidden.bar.height).toBeLessThan(520);
	expect(hidden.drawer.y+hidden.drawer.height).toBeLessThanOrEqual(hidden.bar.y);
});

test('dropdown keeps its bar inside the panel and avoids the taskbar on offset displays', () => {
	const bar = {x:-360,y:-160,width:330,height:44};
	const down = dropdownBounds(left,bar);
	expect(down.y).toBe(bar.y);
	expect(down.height).toBeGreaterThan(bar.height);
	const bottom = {...bar,y:left.y+left.height-bar.height};
	const up = dropdownBounds(left,bottom);
	expect(up.x).toBe(bottom.x);
	expect(up.y+up.height).toBe(bottom.y+bottom.height);
	expect(up.height).toBe(down.height);
	const short = {...left,height:250};
	expect(dropdownBounds(short,bar)).toEqual({...bar,y:short.y,height:short.height});
});

test('unplugging preserves independent docking and restores the preferred display', () => {
	const settings = {hudPosition:{display:2,x:1,y:0.4,side:'right'},hudPositions:{1:{x:0.3,y:0.7,side:null}}};
	const fallback = displayState(settings,screens.slice(0,1));
	expect(fallback).toMatchObject({display:1,x:0.3,y:0.7,side:null});
	expect(displayState(settings,screens)).toEqual(settings.hudPosition);
	expect(displayState({...settings,hudPosition:{display:1,x:0,y:0}},screens.slice(1))).toMatchObject({display:2,side:null,x:0.96});
	expect(confinedPoint(left,size,{x:1000,y:2000})).toEqual({x:-320,y:160});
	expect(confinedPoint(left,primary,{x:-9999,y:-9999})).toEqual({x:left.x,y:left.y});
});

test('live statistics exclude private fields and unrecognized tool identifiers', () => {
	const live = {five:0,fiveOutput:0,hour:45,day:123,perMinute:null,speed:12.5,alerts:['速率异常'],known:0,count:1,top:'private',
		costs:[{currency:'USD',amount:1,path:'private'}],session:'private'};
	const result = summarize({sources:[],live},{groups:[]});
	expect(result.live).toEqual({five:0,fiveOutput:0,hour:45,day:123,perMinute:null,speed:12.5,alerts:['速率异常'],known:0,count:1,top:null,costs:[{currency:'USD',amount:1}]});
});

test('dock follows display edges and restores within a replacement work area', () => {
	const state = drop(left, size, { x: -324, y: 160 });
	expect(state.side).toBe('right');
	expect(place(primary, {width: 48, height: 56}, state)).toEqual({x: 1872, y: 1024, width: 48, height: 56});
	expect(place(primary, size, {...state, side: null})).toEqual({x: 1600, y: 720, ...size});
});

test('releasing across a shared edge keeps the HUD open and inside the destination display', () => {
	const right = {id:1,bounds:{...primary,y:0,height:1080},workArea:primary};
	const other = {id:2,bounds:left,workArea:left};
	const displays = [right,other];
	const intoRight = hudDrop(displays,right,size,{x:-138,y:75},100,false);
	expect(intoRight).toMatchObject({display:1,side:null});
	expect(place(primary,size,intoRight)).toEqual({...size,x:0,y:75});
	const intoLeft = hudDrop(displays,other,size,{x:-23,y:100},115,false);
	expect(intoLeft).toMatchObject({display:2,side:null});
	expect(place(left,size,intoLeft)).toEqual({...size,x:-320,y:100});
	// Only the shared part of a staggered edge is a passage between displays.
	expect(hudDrop(displays,right,size,{x:-5,y:600},655,false).side).toBe('left');
	expect(hudDrop(displays,other,size,{x:-1272,y:-120},-110,false).side).toBe('left');
	expect(hudDrop([right],right,size,{x:8,y:100},115,false).side).toBe('left');
});

test('a dragged side tab stays collapsed at the nearest edge and keeps its own vertical anchor', () => {
	const small = {width:52,height:70};
	const tab = hudDrop(screens,screens[1],small,{x:-160,y:290},320,true);
	expect(tab).toMatchObject({display:2,side:'right'});
	expect(place(left,small,tab)).toEqual({...small,x:-52,y:290});
	const opposite = hudDrop(screens,screens[0],small,{x:300,y:1100},1070,true);
	expect(opposite).toMatchObject({display:1,side:'left'});
	expect(place(primary,small,opposite)).toEqual({...small,x:0,y:1010});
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
	const reader = createTodayReader(async () => {
		calls++;
		const total = revision * 10;
		started.resolve();
		await release.promise;
		return {status,sources:[],generatedAt:100,overview:{from:0,to:200,totals:{total},groups:[]}};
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
	expect(calls).toBe(3);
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
	expect(initial.budget).toMatchObject({ currency: 'CNY', status: 'over', remaining: -1, warnings: 2 });
	expect(JSON.stringify(initial)).not.toContain(rate.model);
	expect(await reader.read('a', now + 5)).toEqual(initial);
	expect(calls).toHaveLength(1);
	await reader.read('a', now + 10);
	expect(calls).toEqual([undefined, 1]);
	await reader.configure(policy, [{ ...rate, input: 1 }]);
	expect((await reader.read('a', now + 10)).budget).toMatchObject({ currency: 'USD', status: 'near', remaining: 2, warnings: 1 });
	expect((await reader.read('a', new Date(2024, 2, 1).getTime())).budget).toMatchObject({ status: 'empty', remaining: null, warnings: 0 });
	expect(calls).toEqual([undefined, 1, undefined, undefined]);
	await reader.configure({ ...policy, budgets: [] }, []);
	const withoutLimit = await reader.read('b', now);
	expect(withoutLimit.budget).toBeUndefined();
	expect(withoutLimit.daily.unpriced).toBe(1);
	expect(calls.at(-1)).toBeUndefined();
});

test('daily HUD price isolates midnight, late charges, new currencies and incomplete coverage', async () => {
	const now = new Date(2026,1,5,12).getTime(), day = 86400000;
	const charge = (amount:number,time:number,currency='USD',amountType='estimated') => ({kind:'usage',amount,currency,time,amountType});
	const rows = [charge(50,now-day),charge(0.1,now),charge(7,now,'USD','subscription')];
	const reader = createBudgetReader(async ({cursor,from,to},receive) => {
		for (const row of rows.slice(cursor).filter(r=>r.time>=from && r.time<to)) receive(JSON.stringify([1,row]));
		return {cursor:rows.length,append:!!cursor};
	});
	await reader.configure({budgets:[{currency:'USD',limit:100}],sessionTokens:1,perMinute:2,spike:2},[]);
	const initial = await reader.read(1,now);
	expect(initial.daily.costs).toMatchObject([{currency:'USD',spent:0.1}]);
	expect(initial.budget.spent).toBe(50.1);
	rows.push(charge(0.2,now-5),charge(0,now,'CNY','actual'));
	const next = await reader.read(2,now+1);
	expect(next.daily.costs).toMatchObject([{currency:'USD',spent:0.3},{currency:'CNY',spent:0}]);
	expect(next.daily.subscriptions).toBe(1);
	expect(next.budget.spent).toBe(50.3);
	expect(next.daily.costs[1].hasEstimate).toBe(false);
	rows.push(charge(0,now,'CNY'));
	expect((await reader.read(3,now+2)).daily.costs[1]).toMatchObject({spent:0,hasEstimate:true});
	expect((await reader.read(3,now+day)).daily.costs).toEqual([]);
});

test('unavailable waiting sessions remain separate from confirmed counts without leaking IDs', () => {
	const result = {totals:{waiting:2},groups:[{key:'omp',waiting:2}],pending:[['omp','ok','x'],['omp','gone','private-id']]};
	const view = summarize({status:'active',sources:[{tool:'omp',instance:'ok',status:'active'}],uncertain:[['omp','gone','private-id']]},result);
	expect(view).toMatchObject({waiting:1,unverified:1,tools:[{tool:'omp',waiting:1,unverified:1}]});
	expect(JSON.stringify(view)).not.toContain('private-id');
});

test('heartbeat timestamps do not change displayed data until all instances are stale', () => {
	const view = (times:number[]) => summarize({status:'active',sources:times.map(lastSuccess=>({tool:'pi',status:'active',lastSuccess}))}, {groups:[{key:'pi',sessions:1}]}, 500000);
	expect(view([200000])).toEqual(view([490000]));
	expect(view([199999]).tools[0].stale).toBe(true);
	expect(view([199999,490000]).tools[0].stale).toBe(false);
	expect(view([490000,199999]).tools[0].stale).toBe(false);
});

test('hides empty tools but keeps zero-token sessions, subagents, and usage without a known total', () => {
	const data = summarize({status:'active',sources:[{tool:'pi',status:'failed',root:'private'},{tool:'omp',status:'empty'},
		{tool:'gemini',status:'failed'},{tool:'claude',status:'scanning'}]}, {groups:[{key:'codex',sessions:1,total:0},
		{key:'pi',children:1},{key:'antigravity',unknownSessions:1},{key:'dsh',count:1},{key:'omp',total:0}]});
	expect(data.tools.map((row:any) => [row.tool,row.total,row.status])).toEqual([['codex',0,'missing'],['pi',null,'failed'],
		['antigravity',null,'missing'],['dsh',null,'missing']]);
	expect(JSON.stringify(data)).not.toContain('private');
});
