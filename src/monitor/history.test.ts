import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { openHistory } from "./history";
import { analyze, prepareHistory, range, summarizeHistory } from "../../web/analytics.js";
import { summarize } from "../../desktop/monitor-hud.cjs";

mkdirSync(".tmp", { recursive: true });
const roots: string[] = [];
function file() {
	const dir = mkdtempSync(".tmp/history-");
	roots.push(dir);
	return `${dir}/history.db`;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true }); });

const stream = { tool: "fixture", instance: "i1", stream: "s", generation: 1 };
const first = { project: "p", session: "root", id: "e1", time: 1700000000000, kind: "usage", total: 12, text: "PRIVATE_SENTINEL" };
const child = { ...first, session: "child", parent: "root", id: "e2", time: first.time + 1, total: null };
const zero = { ...first, id: "e3", time: first.time + 2, total: 0 };
const a = { from: 0, to: 2, events: [first, child] };

test('measured errors retain consumption once across all cursors, an expired window and restart', () => {
	const path = file(), time = first.time;
	let db = openHistory(path);
	const key = {...stream,tool:'omp'};
	const config = {perMinute:2,spike:3,book:new Map()};
	try {
		const panel = db.sync(), charges = db.charges(time-1,time+1);
		expect([...panel.rows]).toEqual([]);
		expect([...charges.rows]).toEqual([]);
		expect(db.live(time,config).day).toBeNull();
		const failure = {...first,kind:'error',input:5,output:2,cacheRead:1,cacheWrite:1,total:9,durationMs:100,
			request:'r',errorClass:'网络',amount:0.25,amountType:'actual',currency:'USD'};
		db.record(key,{from:0,to:1,events:[failure]},'a','');
		const change = db.sync(panel.cursor);
		expect(analyze([...change.rows]).totals).toMatchObject({requests:1,errorCount:1,total:9,count:1,costs:[{amount:0.25}],speed:20});
		expect([...db.charges(time-1,time+1,charges.cursor).rows]).toMatchObject([{kind:'usage',amount:0.25}]);
		expect(db.live(time,config)).toMatchObject({five:9,day:9,count:1,alerts:[],costs:[{amount:0.25}]});
		expect(db.live(time+86400000,config).day).toBeNull();
		expect(db.summary()).toEqual({count:1,known:1,total:9});
		db.close(); db=openHistory(path);
		db.record({...key,generation:2},{from:0,to:2,events:[failure,{...first,id:'retry',time:time+1,request:'r'}]},'b','');
		const snapshot=db.today(time+2,config,false,[]);
		for (const result of [snapshot.overview.totals,snapshot.periods.week,snapshot.periods.all]) expect(result).toMatchObject({requests:2,total:21});
		expect(analyze([...db.sessionEvents('omp','i1','root')]).totals).toMatchObject({requests:2,total:21,recovered:1,errorCount:1});
		expect(db.event(key,'root','e1')).toMatchObject({kind:'error',total:9});
	} finally {db.close();}
});

test('dsh failure evidence counts one request and one charge across every summary surface', () => {
	const db = openHistory(':memory:');
	const key = {...stream,tool:'dsh'};
	const error = {...first,id:'error:1',kind:'error',request:'turn:1',attempt:1,total:9,input:5,output:2,
		amount:0.25,amountType:'actual',currency:'USD'};
	const usage = {...first,id:'usage:1',kind:'usage',request:'turn:1',attempt:1,total:9,input:5,output:2,
		amount:0.25,amountType:'actual',currency:'USD'};
	try {
		db.appendBatch(key,{from:0,to:2,events:[error,usage]});
		const snapshot = db.today(first.time,{perMinute:2,spike:2,book:new Map()},false);
		expect(snapshot.overview.totals).toMatchObject({requests:1,errorCount:1,total:9,known:1});
		expect(snapshot.periods.all).toMatchObject({requests:1,errors:1,total:9});
		expect(db.live(first.time,{perMinute:2,spike:2,book:new Map()})).toMatchObject({count:1,hour:9,costs:[{currency:'USD',amount:0.25}]});
	} finally { db.close(); }
});

test('late dsh failure invalidates warm period totals before the next read', () => {
	const path = file(), config = {perMinute:2,spike:2,book:new Map()};
	const key = {...stream,tool:'dsh'};
	const usage = {...first,id:'usage:1',request:'turn:1',attempt:1,total:9,input:5,output:2};
	let db = openHistory(path);
	try {
		db.appendBatch(key,{from:0,to:1,events:[usage]});
		db.today(first.time,config,false);
		db.appendBatch(key,{from:1,to:2,events:[{...usage,id:'error:1',kind:'error',time:first.time-1}]});
		const warm = db.today(first.time,config,false);
		db.close();
		db = openHistory(path);
		const cold = db.today(first.time,config,false);
		expect(warm.overview.totals).toEqual(cold.overview.totals);
		expect(warm.periods.all).toEqual(cold.periods.all);
	} finally { db.close(); }
});

test('failures with no usage, partial counters and a standalone source price stay distinct', () => {
	const db = openHistory(':memory:');
	try {
		const error = {session:'s',kind:'error',time:first.time};
		db.appendBatch({...stream,tool:'pi'},{from:0,to:3,events:[{...error,id:'none'}, {...error,id:'partial',output:7},
			{...error,id:'cost',amount:0.15,currency:'USD',amountType:'estimated'}]});
		expect(analyze(db.events()).totals).toMatchObject({requests:3,errorCount:3,count:2,total:null,output:7,unpriced:1,costs:[{amount:0.15}]});
	} finally {db.close();}
});

test('24-hour totals distinguish zero from missing, drop expired usage and accept historical arrivals', () => {
	const db = openHistory(':memory:');
	const now = first.time, day = 86400000, config = {perMinute:10, spike:2, book:new Map()};
	try {
		const data = [-day, -day+1, -7200000, 0, 1].map((offset,i) => ({...first,id:String(i),time:now+offset,total:[100,10,0,null,20][i]}));
		db.appendBatch(stream,{from:0,to:5,events:data});
		expect(db.live(now,config)).toMatchObject({day:10,hour:null,known:0,count:1});
		expect(db.live(now+1,config).day).toBe(20);
		db.appendBatch(stream,{from:5,to:6,events:[{...first,time:now-3600001}]});
		expect(db.live(now+1,config).day).toBe(32);
		expect(db.live(now-1,config).day).toBe(122);
		expect(db.live(now+day+1,config).day).toBeNull();
		expect(db.live(now-7199999,config).day).toBe(110);
	} finally { db.close(); }
});

test('Claude windows follow first usage per instance, expire on the hour and re-anchor on backfill', () => {
	const db = openHistory(':memory:'), hour = 3600000, start = new Date(2025,0,15,8).getTime();
	const config = {perMinute:10, spike:2, book:new Map()};
	const key = {...stream,tool:'claude'};
	const usage = (minutes:number,total:number|null) => ({...first,id:String(minutes),time:start+minutes*60000,total});
	try {
		db.appendBatch(key,{from:0,to:4,events:[usage(17,20),usage(290,50),usage(300,0),usage(320,null)]});
		db.appendBatch({...key,instance:'other'},{from:0,to:1,events:[{...usage(140,15),kind:'error',amount:0.25,currency:'USD',amountType:'actual'}]});
		const blocks = (offset:number) => db.blocks(start+offset,config);
		expect(blocks(0)).toEqual([]);
		expect(blocks(5*hour-1)).toMatchObject([
			{instance:'i1',from:start,to:start+5*hour,total:70,count:2,known:2},
			{instance:'other',from:start+2*hour,to:start+7*hour,total:15,costs:[{currency:'USD',amount:0.25}]},
		]);
		expect(blocks(5*hour)[0]).toMatchObject({from:start+5*hour,total:0,count:1});
		expect(blocks(6*hour)[0]).toMatchObject({total:0,count:2,known:1});
		db.appendBatch(key,{from:4,to:5,events:[usage(-90,30)]});
		expect(blocks(6*hour)[0]).toMatchObject({from:start+4*hour,total:50,count:3,known:2});
		expect(blocks(10*hour)).toEqual([]);
		expect(blocks(hour)[0]).toMatchObject({from:start-2*hour,total:50});
	} finally { db.close(); }
});
test('five-minute output speed weights by duration and drops expired, untimed and incomplete samples', () => {
	const db = openHistory(':memory:');
	const now = first.time, config = {perMinute:10,spike:2,book:new Map()};
	try {
		const events = [[-300000,90,1000],[-2000,12,1000],[-1000,8,3000],[0,500,0],[0,20,null],[0,null,2000]]
			.map(([offset,output,durationMs],i)=>({...first,id:String(i),time:now+offset!,output,durationMs}));
		db.appendBatch(stream,{from:0,to:6,events});
		expect(db.live(now,config)).toMatchObject({speed:5,five:60,fiveOutput:540});
		expect(analyze(db.events(),{from:now-299999,to:now+1}).totals.speed).toBe(5);
		expect(db.live(now+298000,config).speed).toBeCloseTo(8/3);
		expect(db.live(now+299000,config)).toMatchObject({speed:null,fiveOutput:520});
		expect(db.live(now+300000,config)).toMatchObject({speed:null,fiveOutput:null});
	} finally { db.close(); }
});

test('rolling costs retain sub-cent amounts and match historical amounts across currencies', () => {
	const db = openHistory(':memory:');
	try {
		const events = [100,1e-12,0.1,0.2,0,9].map((amount,i)=>({...first,id:String(i),amount,
			currency:i===4?'CNY':'USD',amountType:i===5?'subscription':'actual'}));
		db.appendBatch(stream,{from:0,to:events.length,events});
		const live = db.live(first.time,{perMinute:10,spike:2,book:new Map()});
		expect(live.priced).toBe(5);
		expect(live.costs).toEqual([{currency:'USD',amount:100.300000000001},{currency:'CNY',amount:0}]);
		expect(analyze(db.events()).totals.costs.filter(row=>row.amountType==='actual').map(row=>row.amount)).toEqual(live.costs.map(row=>row.amount));
	} finally { db.close(); }
});

test('rolling readings expire without writes and include late usage without disturbing cursors', () => {
	const db = openHistory(file());
	try {
		const now = first.time, config = { perMinute: 2, spike: 2, book: new Map() };
		const samples = [-3600000, -300000, -59999, 0, 1].map((ms, i) => ({...first, id:String(i), time:now+ms,
			total:[100,10,20,0,40][i], amount:i, amountType:i===3?'subscription':'actual', currency:'USD'}));
		db.appendBatch(stream,{from:0,to:5,events:samples});
		const {cursor} = db.sync();
		const live = db.live(now, config);
		expect(live).toMatchObject({five:20,hour:30,perMinute:4,top:'fixture',known:3,count:3,costs:[{currency:'USD',amount:3}]});
		expect(live.alerts).toHaveLength(2);
		expect(JSON.stringify(live)).not.toContain('root');
		expect(db.live(now+1,config)).toMatchObject({five:60,hour:70});
		db.appendBatch(stream,{from:5,to:6,events:[{...child,time:now-10}]});
		expect(db.live(now+1,config)).toMatchObject({known:4,count:5,hour:70});
		expect([...db.sync(cursor).rows].map(row=>row.id)).toEqual(['e2']);
		expect(db.live(now+3600001,config)).toMatchObject({five:null,hour:null,perMinute:null,alerts:[],costs:[]});
		expect(db.live(now-59999,config).five).toBe(30);
	} finally { db.close(); }
});

test('equal-time usage ties keep the same leading tool after a restart', () => {
	const path=file(), config={perMinute:3,spike:2,book:new Map()};
	let db=openHistory(path);
	try {
		db.appendBatch({...stream,tool:'pi'},{from:0,to:1,events:[first]});
		expect(db.live(first.time,config).top).toBe('pi');
		db.appendBatch({...stream,tool:'claude'},{from:0,to:1,events:[first]});
		const warm=db.live(first.time,config);
		db.close();
		db=openHistory(path);
		expect(warm).toEqual(db.live(first.time,config));
		expect(warm.five).toBe(24);
	} finally { db.close(); }
});

test('live snapshots do not expose mutable internal arrays', () => {
	const db = openHistory(':memory:'), config = {perMinute:2,spike:2,book:new Map()};
	try {
		db.appendBatch({...stream,tool:'pi'},{from:0,to:1,events:[{...first,time:first.time,amount:0.25,amountType:'actual',currency:'USD'}]});
		const firstRead = db.live(first.time,config);
		firstRead.alerts.push('污染');
		firstRead.costs[0].amount = 999;
		const secondRead = db.live(first.time,config);
		expect(secondRead.alerts).toEqual([]);
		expect(secondRead.costs).toEqual([{currency:'USD',amount:0.25}]);
	} finally { db.close(); }
});

test('minute alert peaks shrink independently of hourly usage across staggered expirations', () => {
	const db=openHistory(':memory:'), config={perMinute:2,spike:2,book:new Map()};
	try {
		const events=[0,0,0,100,200,300].map((offset,i)=>({...first,id:String(i),time:first.time+offset,
			kind:i<3?'error':'usage',session:i<3?'a':'b'}));
		db.appendBatch({...stream,tool:'pi'},{from:0,to:6,events});
		for (const delta of [300,59999,60000,60100,60200,60300,60000]) {
			const warm=db.live(first.time+delta,config);
			expect(warm).toEqual(db.live(first.time+delta,{...config}));
			expect(warm.hour).toBe(72);
			db.live(first.time+delta,config);
		}
	} finally { db.close(); }
});

test('late writes preserve time-index order for tied tools and currencies', () => {
	const path=file(), config={perMinute:3,spike:2,book:new Map()};
	const db=openHistory(path);
	try {
		const row = {...first,amount:1,amountType:'actual',currency:'USD'};
		db.appendBatch({...stream,tool:'pi'},{from:0,to:1,events:[row]});
		db.live(first.time,config);
		db.appendBatch({...stream,tool:'omp'},{from:0,to:1,events:[{...row,time:first.time-1}]});
		expect(db.live(first.time,config).top).toBe('omp');
		db.appendBatch({...stream,tool:'omp'},{from:1,to:2,events:[{...row,time:first.time-1,id:'a',currency:'CNY'}]});
		const cold=openHistory(path);
		try { expect(db.live(first.time,config)).toEqual(cold.live(first.time,config)); }
		finally { cold.close(); }
	} finally { db.close(); }
});

test('an idle reader skips arrivals already outside the hour and retains the correct daily balance', () => {
	const db = openHistory(':memory:'), config = {perMinute:2,spike:2,book:new Map()};
	try {
		expect(db.live(first.time-1,config).hour).toBeNull();
		db.appendBatch(stream,a);
		expect(db.live(first.time+3600001,config)).toMatchObject({hour:null,count:0,day:12});
		expect(db.live(first.time+86400000,config).day).toBeNull();
	} finally { db.close(); }
});

test('today uses local midnight for both rolling periods across daylight saving transitions', () => {
	const tz = process.env.TZ;
	try {
		process.env.TZ = 'America/New_York';
		for (const now of [new Date(2026,2,10,12).getTime(),new Date(2026,10,3,12).getTime()]) {
			const db = openHistory(':memory:');
			try {
				const events = ['7d','30d'].flatMap(id => {
					const {from} = range(id,now);
					return [{...first,id,time:from},{...first,id:id+'-before',time:from-1}];
				});
				db.appendBatch(stream,{from:0,to:1,events});
				const {periods} = db.today(now,{perMinute:2,spike:2,book:new Map()},true);
				expect(periods.week).toMatchObject({...range('7d',now),total:12});
				expect(periods.month).toMatchObject({...range('30d',now),total:36});
			} finally { db.close(); }
		}
	} finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
});

test('warm live and period snapshots agree with a cold reader through late writes, expiry, rollback and midnight', () => {
	const path = file(), db = openHistory(path);
	const now = new Date(2026,4,15,12).getTime(), day = 86400000;
	const config = {perMinute:2,spike:2,book:new Map()};
	const source = {...stream,tool:'pi',instance:'a:b'};
	const usage = (id:string, delta:number, total:number|null=5) => ({...first,session:'c',id,time:now+delta,
		total,input:total,output:2,durationMs:1000,amount:0.2,currency:'USD',amountType:'actual'});
	function compare(time:number) {
		const current = db.today(time,config,false);
		const other = openHistory(path);
		try {
			const fresh = other.today(time,config,false);
			expect(current.periods).toEqual(fresh.periods);
			expect(current.live).toEqual(fresh.live);
		} finally { other.close(); }
		return current;
	}
	try {
		db.appendBatch(source,{from:0,to:2,events:[usage('old',-32*day),usage('prev',-8*day)]});
		const before = db.today(now,config,false);
		db.appendBatch(source,{from:2,to:6,events:[usage('late',-1200),usage('b',-1000,null),usage('c',0,0),usage('future',100)]});
		const after = compare(now);
		expect(before.periods.all).toMatchObject({total:10,sessions:1});
		expect(after.live).toMatchObject({hour:5,count:3,speed:2});
		expect(after.periods.week).toMatchObject({requests:4,sessions:1,total:10});
		db.appendBatch({...source,instance:'a'},{from:0,to:1,events:[{...usage('err',-500),session:'b:c',kind:'error'}]});
		expect(compare(now+100).periods.all.sessions).toBe(2);
		expect(after.periods.all.sessions).toBe(1);
		expect(after.live?.count).toBe(3);
		expect(()=>db.appendBatch(source,{from:6,to:8,events:[usage('bad',0),usage('c',0,999)]})).toThrow('conflict');
		db.appendBatch(source,{from:6,to:7,events:[usage('good',200)]});
		for (const delta of [200,58800,300000,3600200,day,0]) compare(now+delta);
	} finally { db.close(); }
});

test('rolling charges use dated local rates and suppress growth over incomplete baselines', () => {
	const db = openHistory(file());
	try {
		const now = first.time;
		const rule = {input:2,output:3,cacheRead:0,cacheWrite:0,currency:'CNY'};
		const book = new Map([['codex',new Map([['m',new Map([['',[{from:now,rule}]]])]])]]);
		const config = {perMinute:3,spike:2,book};
		db.appendBatch({...stream,tool:'codex'},{from:0,to:3,events:[{...child,time:now-300001},
			{...first,id:'previous',time:now-300002,total:1},{...first,model:'m',input:1000000,cacheRead:0,output:0,total:1000000}]});
		expect(db.live(now, config)).toMatchObject({costs:[{currency:'CNY',amount:2}],alerts:[]});
		expect(db.live(now,{...config,book:new Map()}).costs).toEqual([]);
	} finally { db.close(); }
});

test("keeps parent evidence, zero and unknown across reopen without payload", () => {
	const path = file();
	let db = openHistory(path);
	expect(db.summary()).toEqual({ count: 0, known: 0, total: null });
	db.appendBatch(stream, a);
	db.appendBatch(stream, { from: 2, to: 3, events: [zero] });
	db.close();
	db = openHistory(path);
	expect(db.summary()).toEqual({ count: 3, known: 2, total: 12 });
	expect(db.event(stream, "child", "e2")).toMatchObject({ parent: "root", project: "p", total: null });
	expect(db.event(stream, "root", "e3")?.total).toBe(0);
	db.close();
	expect(readFileSync(path).includes("PRIVATE_SENTINEL")).toBe(false);
});

test('canonical Codex archive recovers a restamped parent header only with corroborating fork evidence',()=>{
	const db=openHistory(':memory:');
	const session='01910e74-1e22-72f3-9389-9af680ea8cce';
	const key={...stream,tool:'codex',stream:`rollout-2026-09-08-${session}.jsonl.zst`};
	const header={session,kind:'session' as const,id:'session',time:first.time,project:'p'};
	const old={...header,time:first.time+3600000};
	const batch={from:0,to:2,events:[header,{...first,session}]};
	try {
		db.record({...key,stream:'legacy'},{from:0,to:1,events:[old]},'a','');
		expect(()=>db.record(key,batch,'b','')).toThrow('conflict');
		db.record({...key,stream:'child'},{from:0,to:1,events:[{...old,session:'child',parent:session,time:old.time-1}]},'c','');
		expect(()=>db.record({...key,stream:'copy.jsonl'},batch,'d','')).toThrow('conflict');
		expect(()=>db.record(key,{...batch,events:[{...header,project:'other'}]},'e','')).toThrow('conflict');
		db.record(key,batch,'f','');
		db.record({...key,generation:2},batch,'g','');
		expect(db.event(key,session,'session')?.time).toBe(header.time);
		expect(db.summary()).toMatchObject({known:1,total:12});
	} finally {db.close();}
});

test('OMP project relocation preserves the first path and imports new usage without weakening conflicting measurements',()=>{
	const db=openHistory(':memory:');
	const key={...stream,tool:'omp',stream:'s.jsonl'};
	const moved={...key,generation:2};
	try {
		db.record(key,{from:0,to:1,events:[first]},'a','');
		const copy={...first,project:'moved'};
		db.record(moved,{from:0,to:2,events:[copy,{...copy,id:'next',total:3}]},'b','');
		expect(db.event(key,first.session,first.id)?.project).toBe('p');
		expect(db.summary()).toMatchObject({known:2,total:15});
		expect(()=>db.record({...key,generation:3},{from:0,to:1,events:[{...copy,total:11}]},'c','')).toThrow('conflict');
		expect(db.summary().total).toBe(15);
	} finally {db.close();}
});

test("conflict rolls back the batch, aliases deduplicate and instances remain independent", () => {
	const path = file();
	let db = openHistory(path);
	db.appendBatch(stream, a);
	expect(() => db.appendBatch(stream, { from: 2, to: 4, events: [zero, { ...first, total: 99 }] })).toThrow("conflict");
	db.close();
	db = openHistory(path);
	expect(db.position(stream)).toBe(2);
	expect(db.event(stream, "root", "e3")).toBeNull();
	db.appendBatch(stream, a);
	db.appendBatch({ ...stream, stream: "alias" }, a);
	db.appendBatch({ ...stream, instance: "i2" }, a);
	expect(db.summary()).toEqual({ count: 4, known: 2, total: 24 });
	db.appendBatch(stream, { from: 2, to: 3, events: [zero] });
	db.appendBatch(stream, a);
	expect(db.position(stream)).toBe(3);
	db.close();
});

test("checkpoint reads stay independent and follow committed metadata and direct cursor advances", () => {
	const db = openHistory(file());
	try {
		expect(db.checkpoint(stream)).toBeNull();
		db.record(stream, a, "one", "start");
		const initial = { generation: 1, offset: 2, stamp: "one", anchor: "start" };
		expect(db.checkpoint(stream)).toEqual(initial);
		db.checkpoint(stream)!.offset = 99;
		expect(db.checkpoint(stream)).toEqual(initial);

		const conflict = { from: 2, to: 3, events: [{ ...first, total: 99 }] };
		expect(() => db.record(stream, conflict, "bad", "invalid")).toThrow("conflict");
		expect(db.checkpoint(stream)).toEqual(initial);
		db.record(stream, { from: 2, to: 3, events: [] }, "two", "middle");
		const updated = { generation: 1, offset: 3, stamp: "two", anchor: "middle" };
		expect(db.checkpoint(stream)).toEqual(updated);
		db.appendBatch(stream, { from: 3, to: 4, events: [zero] });
		expect(db.checkpoint(stream)).toEqual({ ...updated, offset: 4 });
		db.record(stream, { from: 3, to: 4, events: [zero] }, "restamped", "end");
		expect(db.checkpoint(stream)).toEqual({ generation: 1, offset: 4, stamp: "restamped", anchor: "end" });
	} finally { db.close(); }
});

test("batch checkpoint reads distinguish instances and expose a new generation only after commit", () => {
	const db = openHistory(file());
	try {
		const other = { ...stream, instance: "i2" };
		db.record(stream, a, "old", "a");
		db.record(other, a, "other", "b");
		const old = { generation: 1, offset: 2, stamp: "old", anchor: "a" };
		const unchanged = { ...old, stamp: "other", anchor: "b" };
		expect(db.checkpoint(stream)).toEqual(old);
		expect(db.checkpoint(other)).toEqual(unchanged);

		const files: Parameters<typeof db.recordMany>[0] = [
			[{ ...stream, generation: 2 }, { from: 0, to: 1, events: [zero] }, "new", "c"],
			[other, { from: 2, to: 4, events: [zero, { ...first, total: 99 }] }, "bad", "d"],
		];
		expect(() => db.recordMany(files, error => {
			expect(db.checkpoint(stream)?.generation).toBe(2);
			expect(db.summary()).toEqual({count:5,known:3,total:24});
			throw error;
		})).toThrow("conflict");
		expect(db.summary()).toEqual({count:4,known:2,total:24});
		expect(db.checkpoint(stream)).toEqual(old);
		expect(db.checkpoint(other)).toEqual(unchanged);

		const errors: unknown[] = [];
		db.recordMany(files, error => errors.push(error));
		expect(String(errors[0])).toContain("conflict");
		expect(db.summary()).toEqual({count:5,known:3,total:24});
		expect(db.checkpoint(stream)).toEqual({ generation: 2, offset: 1, stamp: "new", anchor: "c" });
		expect(db.checkpoint(other)).toEqual(unchanged);

		db.recordMany([[other, { from: 2, to: 3, events: [zero] }, "next", "e"]], error => { throw error; });
		expect(db.checkpoint(other)).toEqual({ generation: 1, offset: 3, stamp: "next", anchor: "e" });
	} finally { db.close(); }
});

test('today period snapshots do not let consumers mutate the cached totals', () => {
	const db = openHistory(':memory:'), time = new Date(2026, 4, 15, 12).getTime();
	try {
		db.appendBatch(stream,{from:0,to:1,events:[{...first,time,total:12}]});
		const firstRead = db.today(time,{perMinute:2,spike:2,book:new Map()},false);
		firstRead.overview.totals.total = 777;
		firstRead.periods.all.total = 999;
		firstRead.periods.week.tools.fixture.total = 888;
		const secondRead = db.today(time,{perMinute:2,spike:2,book:new Map()},false);
		expect(secondRead.overview.totals.total).toBe(12);
		expect(secondRead.periods.all.total).toBe(12);
		expect(secondRead.periods.week.tools.fixture.total).toBe(12);
	} finally { db.close(); }
});

test("snapshot totals exclude failed rows, survive a rollback and never mutate previously returned values", () => {
	const db = openHistory(file());
	try {
		const before = db.summary();
		db.appendBatch(stream,{...a,events:[{...first,kind:'error'},child]});
		const failed = db.summary();
		expect(() => db.appendBatch(stream,{from:2,to:4,events:[zero,first]})).toThrow('conflict');
		expect(db.summary()).toEqual({count:2,known:0,total:null});
		db.appendBatch(stream,{from:2,to:3,events:[zero]});
		expect(before).toEqual({count:0,known:0,total:null});
		expect(failed).toEqual({count:2,known:0,total:null});
		expect(db.summary()).toEqual({count:3,known:1,total:0});
	} finally { db.close(); }
});

test('OMP late path binding retires verified archive copies and retains conflicting evidence for a later scan', () => {
	const db = openHistory(':memory:');
	const log = {...stream,tool:'omp',stream:'C:/logs/named.jsonl'};
	const header = {kind:'session',id:'session',time:first.time,session:'actual'};
	const usage = {...first,session:'actual',input:10,output:2};
	const indexed = {...usage,session:'named',ompStream:'c:\\logs\\named.jsonl'};
	try {
		db.record({...log,stream:'stats.db'},{from:0,to:1,events:[indexed,{...indexed,id:'different'}]},'a','');
		db.record({...log,stream:'archive.jsonl'},{from:0,to:1,events:[header,usage,{...usage,id:'different',input:20,total:22}]},'b','');
		const before = db.sync();
		expect([...before.rows].filter(e=>e.kind==='usage')).toHaveLength(4);
		db.record(log,{from:0,to:1,events:[header,usage]},'c','');
		const after = db.sync(before.cursor);
		expect(after.append).toBe(false);
		expect([...after.rows].filter(e=>e.kind==='usage').map(e=>[e.session,e.id,e.total])).toEqual([
			['actual','different',22],['actual','e1',12],['named','different',12]]);
		db.record({...log,generation:2},{from:0,to:1,events:[{...header,session:'correct'}]},'d','');
		expect(db.event(log,'correct','different')?.total).toBe(12);
		expect(db.summary()).toMatchObject({known:3,total:46});
	} finally { db.close(); }
});

test('OMP path conflicts between two provisional requests cannot prove an archive duplicate', () => {
	const db = openHistory(':memory:');
	const log = {...stream,tool:'omp',stream:'C:/logs/named.jsonl'};
	try {
		db.record({...log,stream:'stats.db'},{from:0,to:1,events:[
			{...first,session:'named',ompStream:'c:\\logs\\named.jsonl'},
			{...first,session:'actual',ompStream:'c:\\other\\actual.jsonl'}]},'a','');
		db.record(log,{from:0,to:1,events:[{kind:'session',id:'session',time:first.time,session:'actual'}]},'b','');
		expect(db.summary()).toMatchObject({known:2,total:24});
	} finally { db.close(); }
});

test('OMP binds the first valid header after an empty prefix without later appended headers stealing the path', () => {
	const db = openHistory(':memory:');
	const log = {...stream,tool:'omp',stream:'C:/logs/named.jsonl'};
	const header = {kind:'session',id:'session',time:first.time,session:'actual'};
	const path = 'c:\\logs\\named.jsonl';
	try {
		db.record({...log,stream:'stats.db'},{from:0,to:1,events:[{...first,session:'named',ompStream:path}]},'a','');
		db.record(log,{from:0,to:2,events:[]},'b','');
		db.record(log,{from:2,to:3,events:[header,{...first,session:'actual'}]},'c','');
		expect(db.ompSessions(log.instance).get(path)).toBe('actual');
		expect(db.summary()).toMatchObject({known:1,total:12});
		db.record(log,{from:3,to:4,events:[{...header,session:'other'}]},'d','');
		expect(db.ompSessions(log.instance).get(path)).toBe('actual');
	} finally { db.close(); }
});

test('OMP matches late transcripts against the right session and prefers an exact id at a shared timestamp', () => {
	const db = openHistory(file());
	const log = {...stream,tool:'omp',stream:'live.jsonl'};
	const index = {...log,stream:'stats.db'};
	const usage = {...first,input:10,output:2};
	try {
		db.record(log,{from:0,to:1,events:[{...usage,id:'initial'}]},'a','');
		db.record(index,{from:0,to:1,events:[{...usage,id:'a'},{...usage,id:'b'}]},'b','');
		const batch = {from:1,to:2,events:[
			{...usage,id:'other',session:'other'}, {...usage,id:'new',time:usage.time+1},
			{...usage,id:'b',provider:'exact'}, {...usage,id:'real',provider:'alias'},
		]};
		expect(() => db.record(log,{...batch,events:[...batch.events,{...usage,id:'initial',total:99}]},'bad','')).toThrow('conflict');
		expect(db.position(log)).toBe(1);
		expect(db.event(log,'root','a')?.total).toBe(12);
		db.record(log,batch,'c','');
		expect(db.event(log,'root','a')).toBeNull();
		expect(db.event(log,'root','b')?.provider).toBe('exact');
		expect(db.event(log,'root','real')?.provider).toBe('alias');
		expect(db.summary()).toEqual({count:5,known:5,total:60});
	} finally { db.close(); }
});

test('existing v4 totals survive restart, corrections, metadata-only changes and rollback', () => {
	const path = file();
	let db = openHistory(path);
	db.appendBatch(stream,a);
	db.close();
	const old = new Database(path);
	try {
		old.exec('DROP TRIGGER usage_insert; DROP TRIGGER usage_delete; DROP TRIGGER usage_update; DROP TABLE usage_summary');
	} finally { old.close(true); }
	const from = first.time, to = from + 10;
	const original = {count:2,known:1,total:12};
	db = openHistory(path);
	try {
		expect(db.summary()).toEqual(original);
		const day = db.overview(from,to);
		expect(day.totals.total).toBe(12);
		day.totals.total = 42;
		expect(db.overview(from,to).totals.total).toBe(12);
	} finally { db.close(); }
	db = openHistory(path);
	try {
		expect(db.overview(from,to).totals.total).toBe(12);
		expect(db.overview(to,to+10).totals.total).toBeNull();
		db.record({...stream,stream:'enrich'}, {from:0,to:1,events:[{...first,origin:'main'}, {...child,total:0}]}, 'a','');
		expect(db.summary()).toEqual({count:2,known:2,total:12});
		expect(db.overview(from,to).totals).toMatchObject({known:2, sessions:1});
		expect(() => db.appendBatch(stream,{from:2,to:4,events:[zero,{...first,total:9}]})).toThrow('conflict');
		expect(db.summary()).toEqual({count:2,known:2,total:12});
	} finally { db.close(); }
	// An older writer may modify the v4 event table without knowing about summaries.
	const other = new Database(path);
	try {
		other.exec("DELETE FROM events WHERE session='root'; UPDATE events SET kind='error' WHERE session='child'");
	} finally { other.close(true); }
	db = openHistory(path);
	try {
		expect(db.summary()).toEqual({count:1,known:0,total:null});
		expect(db.overview(from,to).totals).toMatchObject({count:0,known:0,total:null,errorCount:1});
	} finally { db.close(); }
});

test('older saved daily totals are rebuilt with separate cache reads and writes', () => {
	const path = file(), from = first.time, to = from+10;
	let db = openHistory(path);
	try {
		db.appendBatch(stream,{from:0,to:1,events:[{...first,input:1,output:2,cacheRead:9,cacheWrite:0}]});
		db.overview(from,to);
	} finally { db.close(); }
	const old = new Database(path);
	try {
		old.exec("UPDATE usage_summary SET day=json_remove(day,'$.totals.cacheRead','$.totals.cacheWrite','$.groups[0].cacheRead','$.groups[0].cacheWrite')");
	} finally { old.close(true); }
	db = openHistory(path);
	try {
		expect(db.overview(from,to).groups[0]).toMatchObject({cacheRead:9,cacheWrite:0,total:12});
	} finally { db.close(); }
});

test('a concurrent correction refreshes daily sessions and cannot be overwritten by an older overview at shutdown', () => {
	const path = file();
	let db = openHistory(path);
	const other = new Database(path);
	const today = () => db.overview(first.time,first.time+10).totals;
	try {
		db.appendBatch(stream,a);
		expect(today().total).toBe(12);
		other.exec("BEGIN; UPDATE events SET total=25, origin='main' WHERE session='root'");
		expect(today().total).toBe(12);
		other.exec('COMMIT');
		expect(today()).toMatchObject({total:25,sessions:1});
		other.exec("UPDATE events SET origin='child' WHERE session='root'");
		db.close();
		db = openHistory(path);
		expect(today()).toMatchObject({total:25,sessions:0,children:2});
		expect(db.summary()).toEqual({count:2,known:1,total:25});
	} finally { other.close(true); db.close(); }
});

test("a migrated source fills missing dimensions without downgrading or double-counting", () => {
	const db = openHistory(file());
	const key = { ...stream, tool: "opencode" };
	const enriched = { ...first, model: "M", provider: "P" };
	db.record(key, { from: 0, to: 1, events: [first] }, "a", "");
	expect(db.record({ ...key, stream: "sql" }, { from: 0, to: 1, events: [enriched] }, "b", "")).toBe(true);
	db.record({ ...key, stream: "sql" }, { from: 1, to: 2, events: [child] }, "b2", "");
	db.record({ ...key, generation: 2 }, { from: 0, to: 1, events: [first] }, "c", "");
	expect(db.event(key, "root", "e1")).toMatchObject({ model: "M", provider: "P", total: 12 });
	expect(db.summary()).toEqual({ count: 2, known: 1, total: 12 });
	expect(() => db.record({ ...key, stream: "bad" }, { from: 0, to: 1, events: [{ ...first, total: 15 }] }, "d", "")).toThrow("conflict");
	db.close();
});

test('prior recovery after exit survives a tool-only reporting window', () => {
	const db = openHistory(':memory:');
	try {
		const from = first.time+1, to = from+10;
		db.appendBatch(stream,{from:0,to:3,events:[{...first,id:'exit',kind:'exited',time:first.time-1},first,
			{...first,id:'tool',kind:'tool',time:from}]});
		const overview = db.overview(from,to);
		expect(overview.totals).toMatchObject({exited:0,unknownSessions:1,total:null});
		expect(summarize({status:'active',sources:[]},overview).sessionCount).toBe(1);
		expect(analyze(db.events(),{from,to}).sessions[0].status).toBe('unknown');
	} finally {db.close();}
});

test('exited sessions leave the HUD count without removing usage and return on resume', () => {
	const path = file(), from = first.time, to = from+100;
	let db = openHistory(path);
	const visible = () => {
		const snapshot = {status:'active',sources:[]};
		const view = summarize(snapshot,db.overview(from,to));
		expect(view).toEqual(summarize(snapshot,analyze(db.events(),{from,to})));
		return view;
	};
	try {
		db.appendBatch(stream,{from:0,to:1,events:[first,child]});
		expect(visible().sessionCount).toBe(2);
		db.appendBatch(stream,{from:1,to:2,events:[{...first,id:'exit',time:from+10,kind:'exited'},
			{...child,id:'done',time:from+15,kind:'completed'}]});
		expect(visible().tools[0]).toMatchObject({sessionCount:1,children:1,unknown:0,total:12});
		db.appendBatch(stream,{from:2,to:3,events:[{...child,id:'exit',time:from+20,kind:'exited'}]});
		expect(visible().tools[0]).toMatchObject({sessionCount:0,children:0,total:12});
		db.close();
		db = openHistory(path);
		expect(visible().sessionCount).toBe(0);
		db.appendBatch(stream,{from:3,to:4,events:[{...first,id:'aa',time:from+30},{...child,id:'again',time:from+30,kind:'active'}]});
		expect(visible()).toMatchObject({sessionCount:2,children:1,active:1,total:24});
	} finally { db.close(); }
});

test("daily surface matches full analytics across midnight, instance aliases, unknown costs and equal-time status changes", () => {
	const db = openHistory(file());
	const from = new Date(2026, 2, 8).getTime(), to = new Date(2026, 2, 9).getTime();
	const snapshot = {status:"active",sources:[]};
	try {
		const batch = [
			{session:"same",id:"before",kind:"active",time:from-1,origin:"main"},
			{session:"same",id:"request",kind:"usage",time:from,input:3,output:5,total:8},
			{session:"same",id:"tomorrow",kind:"failed",time:to,origin:"child"},
			{session:"child",id:"parent",kind:"session",time:from-50,parent:"same"},
			{session:"child",id:"a",kind:"completed",time:from+5},
			{session:"child",id:"b",kind:"failed",time:from+5},
			{session:"child",id:"err",kind:"error",time:from+6,total:1234},
			{session:"child",id:"tool",kind:"tool_error",time:from+7},
			{session:"hidden",id:"old",kind:"usage",time:from-1,total:999},
		];
		db.appendBatch(stream,{from:0,to:1,events:batch});
		db.appendBatch({...stream,instance:"i2"},{from:0,to:1,events:[{session:"same",id:"x",kind:"usage",time:to-1,total:0,origin:"main",parent:"fork"}]});
		db.appendBatch({...stream,tool:"cursor"},{from:0,to:1,events:[{session:"s",id:"unknown",kind:"usage",time:from,total:null}]});
		for (const period of [{from,to},{from:to,to:to+1},{from:to+1,to:to+2}]) {
			const expected = summarize(snapshot,analyze(db.events(),period));
			const actual = summarize(snapshot,db.overview(period.from,period.to));
			expect(actual).toEqual(expected);
		}
	} finally { db.close(); }
});

test('today refreshes occupied sessions without a write and never persists an ownership claim', () => {
	const path = file(), time = new Date(2026,1,4,12).getTime();
	const config = {perMinute:10, spike:2, book:new Map()};
	const id = '12345678-1234-4567-890a-123456789abc';
	const held: [string,string,string][] = [['omp','default',id],['omp','default','child'],['omp','default','older']];
	let db = openHistory(path);
	const today = (keys:typeof held) => db.today(time,config,false,keys).overview;
	try {
		db.appendBatch({...stream,tool:'omp',instance:'default'},{from:0,to:1,events:[
			{...first,time,session:id,origin:'main'}, {session:id,id:'active',time,kind:'active'},
			{...child,time,kind:'completed'}, {...first,time:time-86400000,session:'older'}]});
		const snapshot = today(held);
		expect(snapshot.totals).toMatchObject({occupied:2,occupiedChildren:1,active:1,total:12});
		expect(today([]).groups[0]).toMatchObject({occupied:0,occupiedChildren:0,active:0,total:12});
		expect(snapshot.totals.occupied).toBe(2);
		db.close(); db = openHistory(path);
		expect(today([]).totals).toMatchObject({occupied:0,active:0,total:12});
		expect(today(held).totals.occupied).toBe(2);
		db.appendBatch({...stream,tool:'omp',instance:'default'},{from:1,to:2,events:[{session:id,id:'exit',time:time+1,kind:'exited'}]});
		expect(today(held).totals).toMatchObject({occupied:1,occupiedChildren:1,active:0,total:12});
	} finally {db.close();}
});

test('running shortcuts carry only held active sessions across midnight, including late ownership and release', () => {
	const path=file(), now=new Date(2026,1,4,1).getTime(), span=range('today',now);
	const config={perMinute:10,spike:2,book:new Map()};
	const key={...stream,tool:'claude',instance:'default'};
	const held:[string,string,string][]=[['claude','default','busy'],['claude','default','idle']];
	let db=openHistory(path);
	const view=(owners:typeof held)=>summarize({sources:[],status:'active'},db.today(now,config,false,owners).overview);
	const active={...span,currentWindow:true,filters:{status:'active',tool:'claude'}};
	try {
		db.appendBatch(key,{from:0,to:1,events:[
			{...first,time:span.from-4,session:'busy',origin:'child'},
			{session:'busy',id:'a',kind:'active',time:span.from-3},
			{session:'idle',id:'a',kind:'active',time:span.from-3},
			{session:'idle',id:'b',kind:'completed',time:span.from-1},
			{session:'gone',id:'a',kind:'active',time:span.from-2}]});
		expect(view([])).toMatchObject({active:0,tools:[]});
		db.close(); db=openHistory(path);
		expect(view(held)).toMatchObject({active:1,occupied:0,children:0,requests:0,total:null,tools:[{tool:'claude',active:1}]});
		const initial=db.sync(undefined,[span],[]);
		expect([...initial.rows]).toEqual([]);
		const delta=db.sync(initial.cursor,[span],held);
		const rows=[...delta.rows];
		const history=prepareHistory(rows,[],held);
		expect(summarizeHistory(history,{...span,currentWindow:true}).totals).toMatchObject({active:1,requests:0,total:null,newSessions:0});
		const result=analyze(history,active);
		expect(result.sessions.map(s=>s.session)).toEqual(['busy']);
		expect(result.events).toEqual([]);
		expect(result.trend).toEqual([]);
		expect(analyze(history,{...active,currentWindow:false}).sessions).toEqual([]);
		expect(analyze(prepareHistory(rows,[],[]),active).sessions).toEqual([]);
		expect(view([]).active).toBe(0);
		db.appendBatch(key,{from:1,to:2,events:[{...first,id:'next',session:'busy',time:span.from,total:3}]});
		const next=db.sync(delta.cursor,[span],held);
		history.append([...next.rows]);
		expect(summarizeHistory(history,{...span,currentWindow:true}).totals).toMatchObject({active:1,children:1,total:3,requests:1});
		db.appendBatch(key,{from:2,to:3,events:[{session:'busy',id:'done',kind:'completed',time:span.from+1}]});
		history.append([...db.sync(next.cursor,[span],held).rows]);
		expect(analyze(history,active).sessions).toEqual([]);
		expect(view(held)).toMatchObject({active:0,requests:1,total:3});
	} finally {db.close();}
});

test('a saved pre-fix rollup cannot hide measured errors after upgrade', () => {
	const path=file(),from=first.time,to=from+10;
	let db=openHistory(path);
	db.appendBatch({...stream,tool:'pi'},{from:0,to:1,events:[{...first,kind:'error'}]});
	db.overview(from,to);
	db.close();
	const old=new Database(path);
	try {old.exec("UPDATE usage_summary SET day=json_set(day,'$.recoveryVersion',1,'$.totals.total',NULL,'$.totals.known',0)");}
	finally {old.close(true);}
	db=openHistory(path);
	try {expect(db.overview(from,to).totals).toMatchObject({total:12,known:1,requests:1,errorCount:1});}
	finally {db.close();}
});

test('HUD counts unresolved sessions by tool across midnight without charging older usage again', () => {
	const db = openHistory(':memory:');
	const from = first.time, to = from+100;
	const state = (kind:string,ms:number,id:string) => ({session:'same',time:from+ms,id,kind});
	const a = {...stream,tool:'omp'}, b = {...a,instance:'other'}, c = {...a,tool:'pi'};
	const read = () => summarize({status:'active',sources:[]},db.overview(from,to));
	try {
		db.appendBatch(a,{from:0,to:1,events:[{...state('usage',-40,'a'),total:70},state('waiting',-10,'b'),state('waiting',-5,'c')]});
		expect(read()).toMatchObject({waiting:1,total:null,tools:[{tool:'omp',waiting:1}]});
		db.appendBatch(b,{from:0,to:1,events:[state('waiting',-12,'x')]});
		db.appendBatch(c,{from:0,to:1,events:[state('waiting',1,'x'),{...state('usage',1,'u'),total:10}]});
		const view = read();
		expect(view).toMatchObject({waiting:3,carried:2,total:10});
		expect(view.tools.map(row=>[row.tool,row.waiting])).toEqual([['omp',2],['pi',1]]);
		db.appendBatch(a,{from:1,to:2,events:[state('completed',-1,'later')]});
		db.appendBatch(b,{from:1,to:2,events:[state('exited',2,'end')]});
		db.appendBatch(c,{from:1,to:2,events:[state('active',3,'reply')]});
		expect(read()).toMatchObject({waiting:0,total:10,tools:[{tool:'pi',waiting:0}]});
		const dsh = {...stream,tool:'dsh'};
		db.appendBatch(dsh,{from:0,to:1,events:[state('waiting',-30,'blocked'),state('usage',-20,'later-call')]});
		expect(read().waiting).toBe(0);
		db.appendBatch(dsh,{from:1,to:2,events:[state('tool',0,'result')]});
		expect(read().waiting).toBe(0);
		db.appendBatch(dsh,{from:2,to:3,events:[state('waiting',-10,'again'),state('usage',1,'resumed')]});
		expect(read().waiting).toBe(0);
		expect(analyze(db.events(),{filters:{status:'waiting'}}).sessions).toEqual([]);
	} finally {db.close();}
});

test('same-time resolution and a new question follow source sequence through replay and restart', () => {
	const path=file(), time=first.time;
	let db=openHistory(path);
	const status = (id:string,kind:string,stateOrder:number) => ({session:'s',time,id,kind,stateOrder});
	try {
		db.appendBatch(stream,{from:0,to:1,events:[status('z','waiting',10),status('b','active',20)]});
		expect(db.overview(time,time+1).totals.waiting).toBe(0);
		expect(analyze(db.events()).sessions[0].status).toBe('active');
		db.appendBatch(stream,{from:1,to:2,events:[status('a','waiting',30)]});
		db.close(); db=openHistory(path);
		expect(db.overview(time,time+1).totals.waiting).toBe(1);
		expect(analyze(db.events()).sessions[0].status).toBe('waiting');
		expect(analyze(db.events()).trend[0].waiting).toBe(1);
		db.appendBatch(stream,{from:2,to:3,events:[status('0','exited',40)]});
		expect(db.overview(time,time+1).totals).toMatchObject({waiting:0,exited:1});
		expect(analyze(db.events()).sessions[0].status).toBe('exited');
	} finally {db.close();}
});

test('live overview retains earlier evidence and isolates aliases, late arrivals, corrections and rollback', () => {
	const db = openHistory(':memory:');
	const key = {...stream,tool:'claude'};
	const start = first.time, end = start + 100;
	const today = () => db.overview(start,end);
	const check = () => {
		const expected = summarize({status:'active',sources:[]},analyze(db.events(),{from:start,to:end}));
		expect(summarize({status:'active',sources:[]},today())).toEqual(expected);
	};
	try {
		expect(today().totals.total).toBeNull();
		const usage = {...first,total:null,input:0,output:null};
		db.record(key,{from:0,to:1,events:[usage]},'1','');
		const initial = today();
		expect(initial.totals).toMatchObject({count:1,known:0,input:0,output:null,total:null,unknownSessions:1});
		db.appendBatch(key,{from:1,to:2,events:[{...first,id:'before',kind:'active',origin:'main',time:start-1}]});
		expect(today().totals).toMatchObject({active:1,sessions:1,unknownSessions:0});
		db.appendBatch(key,{from:2,to:3,events:[{...first,id:'z',kind:'failed'},{...first,id:'a',kind:'completed'},
			{...first,id:'future',kind:'completed',time:end,origin:'child'}]});
		expect(today().totals).toMatchObject({failed:1,active:0,children:0});
		db.appendBatch({...key,instance:'i2'},{from:0,to:1,events:[{...first,total:0,origin:'child'}]});
		db.appendBatch(stream,{from:0,to:1,events:[{...first,session:'other',kind:'error',time:start+1}]});
		check();
		db.record(key,{from:3,to:4,events:[{...usage,total:22,output:22}]},'4','');
		expect(today().totals).toMatchObject({known:2,total:22,output:22,children:1,errorCount:1});
		expect(() => db.appendBatch(key,{from:4,to:5,events:[zero,first]})).toThrow('conflict');
		check();
		expect(db.overview(end,end+1).totals).toMatchObject({count:0,children:1,failed:0});
		check();
		expect(initial.totals).toMatchObject({count:1,known:0,total:null,unknownSessions:1});
	} finally { db.close(); }
});

test("history sync sends new rows once, reloads on cursor loss and replaces corrected values", () => {
	const db = openHistory(file());
	const key = {...stream,tool:"claude"};
	try {
		db.record(key,{from:0,to:1,events:[first]},"a","");
		const initial = db.sync();
		expect([...initial.rows]).toEqual(db.events());
		db.record(key,{from:1,to:2,events:[child]},"b","");
		const delta = db.sync(initial.cursor);
		expect(delta.append).toBe(true);
		expect([...delta.rows].map(row=>row.id)).toEqual([child.id]);
		const stale = db.sync(initial.cursor);
		expect(stale.append).toBe(false);
		expect([...stale.rows]).toEqual(db.events());
		db.record(key,{from:2,to:3,events:[{...child,total:22}]},"c","");
		const corrected = db.sync(stale.cursor);
		expect(corrected.append).toBe(false);
		expect([...corrected.rows].map(row=>row.total).sort()).toEqual([12,22]);
		expect(() => db.record(key,{from:3,to:4,events:[zero,{...first,kind:"failed"}]},"d","")).toThrow("conflict");
		const next = db.sync(corrected.cursor);
		expect([...next.rows]).toEqual(next.append ? [] : db.events());
		expect(db.summary().count).toBe(2);
	} finally { db.close(); }
});

test("range sync returns complete sessions in primary key order and preserves year comparison analytics", () => {
	const db = openHistory(file());
	const current = {from:new Date(2026,2,8).getTime(),to:new Date(2026,2,9).getTime()};
	const prior = {from:new Date(2025,2,8).getTime(),to:new Date(2025,2,9).getTime()};
	try {
		db.appendBatch(stream,{from:0,to:1,events:[
			{session:"root",id:"z",kind:"failed",time:current.to,origin:"child"},
			{session:"root",id:"a",kind:"active",time:prior.from-1,origin:"main"},
			{session:"root",id:"b",kind:"usage",time:prior.from,total:3},
			{session:"root",id:"d",kind:"usage",time:current.from,total:8},
			{session:"root",id:"c",kind:"waiting",time:current.from-1},
			{session:"child",id:"parent",kind:"session",time:prior.from-2,parent:"root"},
			{session:"child",id:"err",kind:"error",time:prior.to-1},
			{session:"status",id:"state",kind:"active",time:current.to-1},
			{session:"gap",id:"hidden",kind:"usage",time:prior.to,total:500},
		]});
		db.appendBatch({...stream,instance:"i2"},{from:0,to:1,events:[{...first,time:current.to}]});
		db.appendBatch({...stream,tool:"other"},{from:0,to:1,events:[{...first,time:current.from-1}]});
		const result = db.sync(undefined,[current,prior]);
		const rows = [...result.rows];
		expect(result.append).toBe(false);
		expect(rows.map(row=>row.id)).toEqual(["err","parent","a","b","c","d","z","state"]);
		const options = {...current,compare:"year",groupBy:"sessionType"};
		expect(analyze(rows,options)).toEqual(analyze(db.events(),options));
	} finally { db.close(); }
});

test("stable ranges backfill a newly active session once, including earlier imports and later rows in the batch", () => {
	const db = openHistory(file());
	const ranges = [{from:10,to:20},{from:-20,to:-10}];
	try {
		db.appendBatch(stream,{from:0,to:2,events:[{...first,time:10},{...child,time:-30,kind:"active"}]});
		const initial = db.sync(undefined,ranges);
		const rows = [...initial.rows];
		db.appendBatch(stream,{from:2,to:3,events:[{...child,id:"gap",time:0}]});
		const skipped = db.sync(initial.cursor,ranges.map(range=>({...range})));
		expect(skipped.append).toBe(true);
		expect([...skipped.rows]).toEqual([]);
		db.appendBatch(stream,{from:3,to:9,events:[
			{...child,id:"a",time:-10}, {...zero,time:20}, {...child,id:"b",time:-20,total:7},
			{...child,id:"c",time:11,total:5}, {...child,id:"d",time:30}, {...child,session:"hidden",time:20},
		]});
		db.appendBatch({...stream,instance:"i2"},{from:0,to:1,events:[{...child,time:0}]});
		const delta = db.sync(skipped.cursor,ranges);
		expect(delta.append).toBe(true);
		const added = [...delta.rows];
		expect(added.filter(row=>row.session==="child").map(row=>row.id)).toEqual(["a","b","c","d","e2","gap"]);
		expect(added.filter(row=>row.session!=="child").map(row=>row.id)).toEqual(["e3"]);
		rows.push(...added);
		db.appendBatch(stream,{from:9,to:10,events:[{...child,id:"before",time:-40,kind:"session"}]});
		const next = db.sync(delta.cursor,ranges);
		expect(next.append).toBe(true);
		const earlier = [...next.rows];
		expect(earlier.map(row=>row.id)).toEqual(["before"]);
		rows.push(...earlier);
		for (const period of ranges) expect(analyze(rows,period)).toEqual(analyze(db.events(),period));
		expect([...db.sync(next.cursor,ranges).rows]).toEqual([]);
	} finally { db.close(); }
});

test("switching ranges, losing a cursor and returning to all history replace the selected sessions", () => {
	const db = openHistory(file());
	try {
		db.appendBatch(stream,{from:0,to:3,events:[{...first,time:-1},{...child,time:0},{...zero,session:"other",time:2}]});
		const all = db.sync();
		expect([...all.rows]).toEqual(db.events());
		const ranges = [{from:-1,to:0},{from:-1,to:1}];
		const overlap = db.sync(all.cursor,ranges);
		expect(overlap.append).toBe(false);
		expect([...overlap.rows].map(row=>row.id)).toEqual(["e2","e1"]);
		ranges[1] = {from:2,to:3};
		const changed = db.sync(overlap.cursor,ranges);
		expect(changed.append).toBe(false);
		expect([...changed.rows].map(row=>row.id)).toEqual(["e3","e1"]);
		const stale = db.sync(overlap.cursor,ranges);
		expect(stale.append).toBe(false);
		expect([...stale.rows].map(row=>row.id)).toEqual(["e3","e1"]);
		const empty = db.sync(stale.cursor,[{from:1,to:2}]);
		expect(empty.append).toBe(false);
		expect([...empty.rows]).toEqual([]);
		const restored = db.sync(empty.cursor);
		expect(restored.append).toBe(false);
		expect([...restored.rows]).toEqual(db.events());
	} finally { db.close(); }
});

test('Claude duration evidence refreshes billing and history without replacing an aggregate, recorded zero or explicit total', () => {
	const db = openHistory(':memory:');
	const key = {...stream,tool:'claude'};
	const usage = {...first,input:5,output:7,cacheRead:0,cacheWrite:6,amount:0,amountType:'estimated',currency:'USD'};
	const failure = {...usage,id:'failure',kind:'error',cacheWriteLong:4,time:first.time+1};
	try {
		db.record(key,{from:0,to:1,events:[usage,failure]},'a','');
		const panel = db.sync(), bill = db.charges(first.time,first.time+2);
		expect([...panel.rows].map(row=>[row.kind,row.cacheWriteLong])).toEqual([['usage',null],['error',null],['usage',4]]);
		expect([...bill.rows].map(row=>row.cacheWriteLong)).toEqual([null,4]);
		const split = {...usage,total:18,cacheWriteLong:0,amount:1};
		expect(db.record(key,{from:1,to:2,events:[{...split,cacheWrite:4},{...split,input:4}]},'b','')).toBe(false);
		expect(db.record(key,{from:2,to:3,events:[split]},'c','')).toBe(true);
		expect(db.record(key,{from:3,to:4,events:[{...split,cacheWriteLong:6}]},'d','')).toBe(false);
		const corrected = db.sync(panel.cursor), charges = db.charges(first.time,first.time+2,bill.cursor);
		expect(corrected.append).toBe(false);
		expect(charges.append).toBe(false);
		expect([...corrected.rows][0]).toMatchObject({total:12,cacheWrite:6,cacheWriteLong:0,amount:0});
		expect([...charges.rows].map(row=>[row.cacheWrite,row.cacheWriteLong])).toEqual([[6,0],[6,4]]);
	} finally { db.close(); }
});

test('monthly charge reads isolate panel cursors, late inserts, future records, corrections and rollback', () => {
	const db = openHistory(':memory:');
	const key = { ...stream, tool: 'claude' };
	const start = first.time;
	try {
		db.record(key, a, 'a', '');
		const initial = db.charges(start, start + 1);
		expect([...initial.rows].map(row => row.time)).toEqual([start]);
		expect(initial.nextAt).toBe(start + 1);
		const panel = db.sync();
		db.record(key, { from: 2, to: 3, events: [{ ...zero, time: start, amount: 0, currency: 'USD', amountType: 'actual' }] }, 'b', '');
		const delta = db.charges(start, start + 2, initial.cursor);
		expect(delta.append).toBe(true);
		expect([...delta.rows].map(row => row.amount)).toEqual([0, null]);
		expect([...db.sync(panel.cursor).rows].map(row => row.id)).toEqual(['e3']);
		db.record(key, { from: 3, to: 4, events: [{ ...first, amount: 9, amountType: 'estimated', currency: 'USD' }] }, 'c', '');
		const corrected = db.charges(start, start + 2, delta.cursor);
		expect(corrected.append).toBe(false);
		expect([...corrected.rows].map(row => row.amount)).toEqual([9, 0, null]);
		expect(() => db.record(key, { from: 4, to: 6, events: [{ ...first, id: 'late' }, { ...first, kind: 'failed' }] }, 'd', '')).toThrow('conflict');
		const restored = db.charges(start, start + 2, corrected.cursor);
		expect(restored.append).toBe(false);
		expect([...restored.rows]).toHaveLength(3);
		expect(db.charges(start, start + 1, restored.cursor).append).toBe(false);
	} finally { db.close(); }
});

test("a correction or rollback reloads only the requested sessions", () => {
	const db = openHistory(file());
	const key = {...stream,tool:"claude"};
	const ranges = [{from:child.time,to:zero.time}];
	try {
		db.record(key,a,"a","");
		const initial = db.sync(undefined,ranges);
		expect([...initial.rows].map(row=>row.id)).toEqual(["e2"]);
		db.record(key,{from:2,to:3,events:[{...child,total:22}]},"b","");
		const corrected = db.sync(initial.cursor,ranges);
		expect(corrected.append).toBe(false);
		expect([...corrected.rows].map(row=>row.total)).toEqual([22]);
		expect(() => db.record(key,{from:3,to:5,events:[{...zero,time:child.time},{...first,kind:"failed"}]},"c","")).toThrow("conflict");
		const restored = db.sync(corrected.cursor,ranges);
		expect(restored.append).toBe(false);
		expect([...restored.rows].map(row=>row.id)).toEqual(["e2"]);
	} finally { db.close(); }
});

test("imports outside the selected sessions do not exhaust the incremental queue", () => {
	const db = openHistory(file());
	const ranges = [{from:child.time,to:zero.time}];
	try {
		db.appendBatch(stream,a);
		const initial = db.sync(undefined,ranges);
		expect([...initial.rows].map(row=>row.id)).toEqual(["e2"]);
		const events = Array.from({length:4097},(_,i)=>({...zero,id:`hidden-${i}`}));
		db.appendBatch(stream,{from:2,to:4099,events});
		const delta = db.sync(initial.cursor,ranges);
		expect(delta.append).toBe(true);
		expect([...delta.rows]).toEqual([]);
	} finally { db.close(); }
});

test('large late batches remain incremental for both history and billing without replaying prior usage', () => {
	const db = openHistory(file());
	try {
		db.appendBatch(stream,a);
		let panel = db.sync(), bill = db.charges(first.time,zero.time+1);
		expect([...panel.rows]).toHaveLength(2);
		expect([...bill.rows]).toHaveLength(2);
		let offset = 2;
		for (const size of [4096,4097,9216]) {
			const imported = Array.from({length:size},(_,i)=>({...zero,id:`${size}-${i}`,total:i+1,input:i+1}));
			db.appendBatch(stream,{from:offset,to:offset+=size,events:imported});
			panel = db.sync(panel.cursor);
			bill = db.charges(first.time,zero.time+1,bill.cursor);
			expect(panel.append && bill.append).toBe(true);
			expect([...panel.rows].map(r=>r.id)).toEqual(imported.map(r=>r.id));
			expect([...bill.rows].map(r=>r.input)).toEqual(imported.map(r=>r.input));
		}
		expect([...db.sync(panel.cursor).rows]).toEqual([]);
	} finally { db.close(); }
});

test('a streamed range stays on one snapshot while a later session receives new usage', () => {
	const path = file(), db = openHistory(path);
	const reader = new Database(path,{readonly:true});
	try {
		db.appendBatch(stream,a);
		const ranges = [{from:first.time,to:zero.time+1}];
		reader.exec('BEGIN');
		const initial = db.sync(undefined,ranges,[],reader);
		expect(initial.rows.next().value.id).toBe('e2');
		db.appendBatch(stream,{from:2,to:3,events:[zero]});
		expect([...initial.rows].map(r=>r.id)).toEqual(['e1']);
		reader.exec('COMMIT');
		const delta = db.sync(initial.cursor,ranges);
		expect(delta.append).toBe(true);
		expect([...delta.rows].map(r=>r.id)).toEqual(['e3']);
	} finally { reader.close(); db.close(); }
});

test('a v4 transcript gains order on replay and keeps its previous usage when an inserted user message remains waiting', () => {
	const path=file();
	let db=openHistory(path);
	const key={...stream,tool:'omp'};
	const note={session:first.session,id:'a',kind:'active',time:first.time+1};
	db.record(key,{from:0,to:2,events:[first,note]},'v5/old',''); db.close();
	const old=new Database(path);
	old.exec('ALTER TABLE events DROP COLUMN stateOrder; PRAGMA user_version=4'); old.close();
	db=openHistory(path);
	try {
		const events=[first,{...note,kind:'waiting',stateOrder:200}];
		db.record({...key,generation:2},{from:0,to:2,events},'v6/new','');
		expect(db.overview(0,first.time+10).totals).toMatchObject({waiting:1,total:12,count:1});
	} finally {db.close();}
});

for (const version of [2, 3]) test(`v${version} upgrade retains usage and source offsets`, () => {
	const path = file();
	let db = openHistory(path);
	db.record(stream, a, "old", "hash");
	db.close();
	const previous = new Database(path);
	previous.exec(`DROP TABLE superseded_usage; ${version === 2 ? 'DROP TABLE omp_fallback;' : ''} PRAGMA user_version=${version}`);
	previous.close();
	db = openHistory(path);
	try {
		expect(db.summary()).toEqual({count:2,known:1,total:12});
		expect(db.checkpoint(stream)).toMatchObject({offset:2,anchor:"hash"});
	} finally { db.close(); }
});

test('quota windows expire independently at the reset boundary and never become events', () => {
	const db = openHistory(file());
	const key = {tool:'codex',instance:'work',stream:'log',generation:0};
	const primary = {usedPercent:7,windowMinutes:300,resetAt:2000};
	const secondary = {usedPercent:50,windowMinutes:10080,resetAt:3000};
	try {
		const summary = db.summary();
		db.record(key,{from:0,to:1,events:[],quotas:[{limitId:'a',time:1000,primary,secondary},
			{limitId:'b',time:1000,primary,secondary}]},'first','');
		db.record(key,{from:1,to:2,events:[],quotas:[{limitId:'b',time:1500,primary}]},'second','');
		expect(db.quotas(999)).toEqual([]);
		expect(db.quotas(1500).map(q=>q.limitId)).toEqual(['b','a']);
		expect(db.quotas(2000)).toEqual([{tool:'codex',instance:'work',limitId:'a',time:1000,secondary}]);
		expect(db.quotas(3000)).toEqual([]);
		expect(db.events()).toEqual([]);
		expect(db.summary()).toEqual(summary);
	} finally { db.close(); }
});

for (const version of [0, 7]) test(`preserves existing data on migration failure v${version}`, () => {
	const path = file();
	let raw = new Database(path);
	raw.exec(`CREATE TABLE positions (n INTEGER); INSERT INTO positions VALUES (42); PRAGMA user_version=${version}`);
	raw.close();
	expect(() => openHistory(path)).toThrow();
	raw = new Database(path);
	expect(raw.query("pragma user_version").get()).toEqual({ user_version: version });
	expect(raw.query("select n from positions").get()).toEqual({ n: 42 });
	expect(raw.query("select name from sqlite_master where name='events'").get()).toBeNull();
	raw.close();
});
