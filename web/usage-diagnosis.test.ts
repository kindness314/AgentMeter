import { expect, test } from 'bun:test';
import { analyze } from './analytics.js';
import { diagnose, trackFindings, evidenceRows, referenceStart } from './usage-diagnosis.js';

const minute = 60000, day = minute * 1440, start = day * 40;
const row = (session:string, i:number, extra = {}) => ({session, tool:'pi', instance:'home', id:String(i),
	time:start+i*minute, kind:'usage', model:'tiny', project:'a', ...extra});
const failure = (session:string, i:number, extra = {}) => row(session,i,{kind:'error',errorClass:'rate_limit',...extra});
const problem = (id:string, t:number) => [failure(id,t),failure(id,t+1),failure(id,t+2)];
const report = (rows:any[], options={}) => diagnose(analyze(rows,{from:start,to:start+day,...options}),rows);

test('diagnosis keeps prior metadata under the same filters without counting it or crossing the cutoff',()=>{
	const rows = [...problem('yesterday',-5),...problem('unselected',1).map(r=>({...r,project:'b'})),
		...problem('selected',3),...problem('after',1440),row('other',-1440*14-1)];
	const result = report(rows,{filters:{project:'a'},search:'selected'});
	expect(referenceStart(start)).toBe(start-14*day);
	expect(referenceStart(0)).toBe(0);
	expect(referenceStart(-day)).toBe(-day);
	expect(result.groups.map(g=>[g.key,g.items.length])).toEqual([['limits',1]]);
	expect(result.groups[0].items[0].row.session).toBe('selected');
	expect(result.groups[0].items[0].time).toBe(start+5*minute);
	expect(report(rows,{filters:{project:'c'}}).groups).toEqual([]);
});

test('only earlier matching windows inform today and no content fields are inspected',()=>{
	const batch = (i:number, amount:number) => [0,1,2].map(t=>row('s'+i,i+t,{provider:'p',total:amount}));
	const earlier = [-1440,-1200,-900,-600,-300].flatMap(i=>batch(i,1000));
	const current = batch(1,30000);
	for (const item of [...current,...earlier]) Object.defineProperty(item,'content',{get(){throw Error('private content accessed')}});
	const result = report([...current,...earlier]);
	expect(result.groups.map(g=>g.key)).toEqual(['burst']);
	expect(result.report.all.requests).toBe(3);
	expect(result.groups[0].tokens).toBe(90000);
	expect(report([...current,...earlier.slice(1)]).groups).toEqual([]);
	expect(report([...current,...earlier.map(r=>({...r,project:'other'}))]).groups).toEqual([]);
	expect(report([...current,...earlier.map(r=>({...r,time:r.time-14*day}))]).groups).toEqual([]);
});

test('service restrictions remain distinct from tools and one failure alone is not a pattern',()=>{
	const events = [...problem('rate',1),...problem('other',5),failure('orphan',7),...problem('down',11).map(r=>({...r,errorClass:'service'})),
		...problem('tool',9).map(r=>({...r,kind:'tool_error',errorClass:'tool'}))];
	const {groups} = report(events);
	expect(groups[0].key).toBe('limits');
	expect(groups[0].items.length).toBe(2);
	expect(groups.find(g=>g.key==='service')?.items[0].row.session).toBe('down');
	expect(groups.find(g=>g.key==='tools')?.items[0].row.session).toBe('tool');
	expect(groups[0].tokens).toBeNull();
	expect(report([failure('one',1),failure('one',5),failure('one',17)]).groups).toEqual([]);
});

test('collector labels and stored codes contribute to the same failure window',()=>{
	for (const [label,code,key] of [['限流','rate_limit','limits'],['配额','quota','limits'],['服务','service','service'],
		['模型','model','model'],['网络','network','network'],['上下文','context','context']]) {
		const rows = [failure('s',0,{errorClass:label}),failure('s',5,{errorClass:code}),failure('s',15,{errorClass:label})];
		expect(report(rows).groups).toMatchObject([{key,items:[{count:3}]}]);
	}
});

test('distinct simultaneous markers count as repeats without inferring input order',()=>{
	const rows = ['a','b'].map(id=>row('s',0,{id,kind:'compaction'}));
	expect(report(rows).groups).toMatchObject([{key:'repeats',items:[{count:1}]}]);
});

test('evidence contains only the selected time span, instance and explicit child links',()=>{
	const rows=[row('p',0),row('p',1),row('child',2),row('p',3,{instance:'office'}),row('other',3),row('p',4)];
	const evidence={row:rows[1],from:rows[1].time,time:rows[4].time,children:['child']};
	expect(evidenceRows(rows,evidence)).toEqual(rows.slice(1,3));
});

test('independent halves retain earlier problems with enough later observations, silence is not recovery',()=>{
	const first=Array.from({length:6},(_,i)=>problem('old'+i,i*4)).flat();
	const last=Array.from({length:6},(_,i)=>row('new'+i,730+i,{total:100}));
	function track(rows:any[]) {
		const result=analyze(rows,{from:start,to:start+day});
		return trackFindings(result,rows,report(rows).report).find(item=>item.key==='limits');
	}
	expect(track([...first,...last])).toMatchObject({before:6,after:0,trend:'后半段未再观察到'});
	expect(track(first)?.trend).toBe('样本不足');
	expect(track([...first,...last.slice(0,1)])?.trend).toBe('样本不足');
});
