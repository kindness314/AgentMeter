import { expect, test } from 'bun:test';
import { analyze } from './analytics.js';
import { habitReport } from './insights.js';
import { sessionPatterns } from './session-patterns.js';

const minute = 60000;
const event = (time: number, kind: string, fields = {}) => ({ tool:'omp', instance:'a', session:'s', time,
	kind, id:`${kind}-${time}`, ...fields });
const usage = (time: number, input: number, output = 10, fields = {}) => event(time,'usage',
	{ input, output, cacheRead:0, cacheWrite:0, total:input+output, ...fields });
const compact = (time: number) => event(time,'compaction');
const failure = (time: number, fields = {}) => event(time,'error',fields);
const toolError = (time: number, fields = {}) => event(time,'tool_error',fields);
type Row = { tool:string, instance:string, session:string, time:number, kind:string, id:string };
type Evidence = { row:Row, from:number, time:number, count:number, tokens:number|null, reason:string, source:string, confidence:string };

function findings(events: Row[], key: string) {
	const result = analyze(events, {from:0,to:1e10});
	const {retries} = habitReport(result);
	const hits: Evidence[] = [];
	sessionPatterns({events:result.events, sessions:result.sessions, retries, emit(name:string, evidence:Evidence) {
		if (name === key) hits.push(evidence);
	}});
	return hits;
}

const cycle = [usage(1,10000),compact(2),usage(3,3000),usage(4,1000,10,{cacheRead:8000,total:9010})];

test('rebound needs two distinct measured drops and recoveries and counts the shared boundary once', () => {
	const rows = [...cycle,compact(5),usage(6,6000),usage(5+10*minute,8100)];
	expect(findings(cycle,'rebound')).toEqual([]);
	const hits = findings([...rows,usage(12*minute,50000)],'rebound');
	expect(hits).toHaveLength(1);
	expect(hits[0]).toMatchObject({from:1,time:5+10*minute,count:2,tokens:36150,source:'上下文管理'});
	expect(rows).toContain(hits[0].row);
});

test('rebound ignores inferred, ineffective, interrupted, incomplete or slow compression cycles', () => {
	for (const tail of [
		[usage(6,3000),usage(7,9000)], [compact(5),usage(6,8900),usage(7,9000)],
		[compact(5),compact(6),usage(7,3000),usage(8,9000)], [compact(5),usage(6,3000),compact(7),usage(8,9000)],
		[compact(5),usage(6,3000,1,{cacheWrite:null}),usage(7,3000),usage(8,9000)],
		[compact(5),usage(6,3000,1,{failedUsage:1}),usage(7,9000)], [compact(5),usage(6,3000),usage(7,8099)],
		[compact(5),usage(6,3000),usage(6+10*minute,9000)], [compact(11*minute),usage(12*minute,3000),usage(13*minute,9000)],
		[compact(5),...[6,7,8,9,10].map(t=>usage(t,3000)),usage(11,9000)],
	]) expect(findings([...cycle,...tail],'rebound')).toEqual([]);
});

test('rebound only totals matched cycles with known token totals and never crosses session boundaries', () => {
	const second = [usage(11,10000),compact(12),usage(13,7500),usage(14,9000)];
	const rows = [...cycle,usage(10,50000),...second];
	expect(findings(rows,'rebound')).toMatchObject([{from:1,time:14,count:2,tokens:48560}]);
	expect(findings(rows.map(r=>({...r,total:null})),'rebound')[0].tokens).toBeNull();
	expect(findings([...cycle,...second.map(r=>({...r,instance:'other'}))],'rebound')).toEqual([]);
});

test('a timestamp tie at the baseline, marker, drop or recovery cannot establish a rebound', () => {
	for (const tied of [usage(6,9000),compact(7),usage(7,3000),usage(8,3000),usage(9,9000),compact(9)]) {
		const tail = [usage(6,9000),compact(7),usage(8,3000),usage(9,9000),tied].sort((a,b)=>a.time-b.time);
		expect(findings([...cycle,...tail],'rebound')).toEqual([]);
	}
});

const longRun = (fields = {}, gap = 6*minute) => [0,1,2,3,4,5].map(i=>i<3 ? usage(i*gap,4096,100)
	: usage(i*gap,1024,100,{cacheRead:7168,total:8292,...fields}));

test('extended needs continuous use, complete prompt growth and a simultaneous drop in weighted output efficiency', () => {
	expect(findings(longRun(),'extended')).toMatchObject([{from:0,time:30*minute,count:6,tokens:37464,confidence:'medium'}]);
	for (const rows of [longRun({output:101}),longRun({output:1,cacheRead:7167}),longRun({output:null}),
		longRun({cacheWrite:null}),longRun({},6*minute-1),longRun({},11*minute),
		longRun().map((r,i)=>i===3 ? {...r,time:12*minute} : r), longRun().map((r,i)=>i===4 ? {...r,failedUsage:1} : r),
		longRun().map((r,i)=>i<3 ? {...r,output:0} : r),
	]) expect(findings(rows,'extended')).toEqual([]);
});

test('extended compares aggregate output per input, not an unweighted average of individual ratios', () => {
	const rows = [usage(0,100,100),usage(5*minute,10000,0),usage(10*minute,10000,0),
		usage(20*minute,20000,100),usage(25*minute,20000,100),usage(30*minute,20000,100)];
	expect(findings(rows,'extended')).toEqual([]);
});

const retry = (time:number, attempt:number, fields = {}) => failure(time,{request:'private-request',attempt,...fields});

test('retry uses confirmed failures for just one request, with only its matched failed usage and late settlements', () => {
	const rows = [retry(1,0),retry(2,0),retry(3,1),usage(4,50000,500,{request:'private-request',attempt:2}),
		usage(5,100,3,{request:'private-request',attempt:0,failedUsage:1}),
		usage(6,100,3,{request:'private-request',attempt:0,failedUsage:1}),retry(7,3)];
	const hits = findings(rows,'retry');
	expect(hits).toHaveLength(1);
	expect(hits[0]).toMatchObject({from:1,time:5,count:2,tokens:103,confidence:'high'});
	expect(rows).toContain(hits[0].row);
	expect(hits[0].reason).not.toContain('private-request');
	expect(findings(rows.slice(0,4),'retry')[0].tokens).toBeNull();
	expect(findings([...rows.slice(0,4),usage(5,0,0,{request:'private-request',attempt:0,failedUsage:1})],'retry')[0].tokens).toBe(0);
});

test('retry keeps request and session identities separate, requires a next attempt and selects the longest chain', () => {
	const one = [retry(1,0),retry(2,1)];
	for (const fields of [{request:'other'},{tool:'pi'},{instance:'other'},{session:'other'}]) {
		expect(findings([...one,retry(3,0,fields),retry(4,1,fields)],'retry')).toEqual([]);
	}
	expect(findings([...one,retry(3,2),...[0,1,2,3].map(i=>retry(i+4,i,{request:'other'}))],'retry'))
		.toMatchObject([{from:4,time:7,count:3,tokens:null}]);
});

test('tools counts only a consecutive run of tool failures and keeps the strongest evidence interval', () => {
	const rows = [toolError(0),toolError(1),toolError(2),event(3,'tool'),toolError(4),usage(5,120),
		toolError(6),failure(7),toolError(8),toolError(9),usage(11,100000)];
	expect(findings(rows,'tools')).toMatchObject([{from:4,time:9,count:4,tokens:130,source:'工具执行'}]);
	expect(findings(rows.slice(0,3),'tools')[0].tokens).toBeNull();
});

test('tools does not join across successes, mixed timestamp results, long gaps, tools, sessions or instances', () => {
	for (const rows of [[toolError(0),toolError(1),event(2,'tool'),toolError(3)],
		[toolError(0),toolError(1),toolError(2),event(2,'tool')], [toolError(0),toolError(1),toolError(11*minute)],
		...[{session:'other'},{instance:'other'},{tool:'pi'}].map(fields=>[toolError(0),toolError(1,fields),toolError(2)]),
		[toolError(0,{instance:'a:b'}),toolError(1,{instance:'a',session:'b:s'}),toolError(2,{instance:'a:b'})],
	]) expect(findings(rows,'tools')).toEqual([]);
});

const stuck = [failure(0),usage(3*minute,900,128),failure(6*minute),usage(9*minute,900,128),failure(12*minute),usage(15*minute,900,0)];

test('stall can begin and end inside an otherwise productive session', () => {
	const rows = [usage(0,100,200),usage(minute,100,220),...stuck.map(r=>({...r,time:r.time+2*minute})),usage(18*minute,100,200)];
	expect(findings(rows,'stall')).toMatchObject([{from:2*minute,time:17*minute,count:6,tokens:2956}]);
});

test('stall requires a sustained series of request errors and genuinely measured low output', () => {
	expect(findings(stuck,'stall')).toMatchObject([{from:0,time:15*minute,count:6,tokens:2956,confidence:'medium'}]);
	for (const rows of [stuck.map(r=>({...r,time:r.time*5})), stuck.map(r=>({...r,time:r.time/2})),
		stuck.map(r=>r.kind==='error' ? toolError(r.time) : r), stuck.map(r=>failure(r.time)),
		[...stuck.slice(0,2),usage(4*minute,900,0),...stuck.slice(2)],
		[...stuck,usage(15*minute,900,1000)],
		stuck.map((r,i)=>i===3 ? {...r,output:null} : r), stuck.map((r,i)=>i===5 ? {...r,output:1} : r),
		stuck.map((r,i)=>i===3 ? {...r,failedUsage:1} : r), [...stuck.slice(0,2),usage(4*minute,0,500,{failedUsage:1}),...stuck.slice(2)],
	]) expect(findings(rows,'stall')).toEqual([]);
});
