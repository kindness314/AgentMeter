import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { openHistory } from '../src/monitor/history';
import { analyze, efficiency, range } from '../web/analytics.js';
import { createTodayReader } from './monitor-hud.cjs';
import { createBotHeartServer } from './monitor-botheart.cjs';

const endpoint = '/api/botheart/v1/status';

async function serve(read: () => Promise<unknown>) {
	const token = randomUUID();
	const server = createBotHeartServer(read,token);
	const listening = once(server,'listening');
	server.listen(0,'127.0.0.1');
	await listening;
	const url = `http://127.0.0.1:${server.address().port}`;
	return {
		get: (path=endpoint,method='GET',secret=token) => fetch(url+path,{method,headers:secret ? {Authorization:`Bearer ${secret}`} : {}}),
		fromWeb: () => fetch(url+endpoint,{headers:{Authorization:`Bearer ${token}`,Origin:'https://example.org'}}),
		close() { server.close(); server.closeAllConnections(); },
	};
}

test('BotHeart stays off without a private token and rejects unauthorized reads, writes and other paths before collection', async () => {
	let reads = 0;
	const read = async () => { reads++; throw new Error('PRIVATE'); };
	expect(createBotHeartServer(read,undefined)).toBeUndefined();
	expect(createBotHeartServer(read,'   ')).toBeUndefined();
	const api = await serve(read);
	try {
		expect((await api.get(endpoint,'GET','')).status).toBe(401);
		expect((await api.get(endpoint,'GET',randomUUID())).status).toBe(401);
		expect((await api.get(endpoint+'?token=PRIVATE')).status).toBe(404);
		expect((await api.get('/api/events')).status).toBe(404);
		expect((await api.get(endpoint,'POST')).status).toBe(405);
		expect((await api.fromWeb()).status).toBe(403);
		expect(reads).toBe(0);
		const unavailable = await api.get();
		expect(unavailable.status).toBe(503);
		expect(await unavailable.text()).not.toContain('PRIVATE');
	} finally { api.close(); }
});

test('dsh failed metering stays billable without implying success, even across midnight or late arrival', async () => {
	const db = openHistory(':memory:');
	let time = new Date(2025,2,4,23,59,59).getTime();
	const config = {book:new Map(),perMinute:3,spike:2};
	const reader = createTodayReader(async () => ({status:'active',sources:[],...db.today(time,config,false)}),()=>{});
	const api = await serve(reader.read);
	const key = {tool:'dsh',instance:'a',stream:'s',generation:1};
	const row = {time,session:'s',request:'1:1',attempt:1};
	try {
		db.appendBatch(key,{from:0,to:1,events:[{...row,id:'usage:1',kind:'usage',total:5},{...row,id:'usage:4',kind:'usage',attempt:2,total:26}]});
		const prior = db.sync();
		expect((await reader.read()).requests).toBe(2);
		db.appendBatch(key,{from:1,to:2,events:[{...row,id:'error:1',kind:'error'}]});
		expect(db.sync(prior.cursor).append).toBe(false);
		const report = analyze(db.events());
		expect(report.totals).toMatchObject({total:31,count:2,requests:2,errorRate:0.5});
		expect(efficiency(report.events).models[0]).toMatchObject({requests:2,errorRate:0.5});
		const response = await (await api.get()).json();
		expect(response.generated_at).toBe(time);
		expect(response.services.llm.usage.dsh).toMatchObject({calls:1,errors:1});
		expect(response.services.omp_see.today).toMatchObject({requests:2,total:31});
		time += 1000;
		const next = await (await api.get()).json();
		expect(next.services.omp_see.today).toMatchObject({from:range('today',time).from,requests:0,total:null});
		expect(next.services.omp_see.live.tokens_5m).toBe(31);
		const same = {session:'s',time,id:'usage:7',kind:'usage',total:4};
		db.appendBatch(key,{from:2,to:3,events:[same,{...same,id:'error:7',kind:'error',total:null}]});
		for (const other of [{...key,instance:'b'},{...key,tool:'pi'}]) db.appendBatch(other,{from:0,to:1,events:[same]});
		expect((await reader.read())).toMatchObject({requests:3,errors:1,total:12});
	} finally { api.close(); db.close(); }
});

test('unavailable data differs from an empty day, unknown components and errors after exit', async () => {
	const db = openHistory(':memory:');
	const time = Date.now();
	let revision = 0;
	const reader = createTodayReader(async () => ({status:'scanning',sources:[],
		...db.today(time,{book:new Map(),perMinute:20,spike:2},!revision)}),()=>{});
	const api = await serve(reader.read);
	try {
		expect((await api.get()).status).toBe(503);
		revision++;
		const empty = await (await api.get()).json();
		expect(empty.services.llm.usage).toEqual({});
		expect(empty.services.omp_see.today).toMatchObject({total:null,requests:0});
		const stream = {tool:'claude',instance:'i',stream:'s',generation:1};
		const base = {session:'s',time};
		db.appendBatch(stream,{from:0,to:1,events:[{...base,id:'err',kind:'error'},{...base,id:'exit',kind:'exited'}]});
		db.appendBatch({...stream,tool:'omp'},{from:0,to:1,events:[{...base,id:'tokens',kind:'usage',total:12},
			{...base,id:'exit',kind:'exited'},{...base,id:'hold',session:'other',time:new Date(time).setHours(0,0,0,0)-1,kind:'waiting'}]});
		revision++;
		const {services} = await (await api.get()).json();
		expect(services.llm.usage.claude).toMatchObject({calls:0,errors:1});
		expect(services.llm.usage.omp).toMatchObject({calls:1,prompt:0,completion:0});
		expect(services.omp_see.today).toMatchObject({total:12,input:null,output:null,sessions:0,waiting:1,carried:1});
	} finally { api.close(); db.close(); }
});

test('overnight owned children remain active but join daily ownership only after their first event today',async()=>{
	const db=openHistory(':memory:');
	const now=new Date(2026,11,14,12).getTime(), midnight=new Date(now).setHours(0,0,0,0);
	const config={book:new Map(),perMinute:20,spike:2};
	const key={tool:'claude',instance:'default',stream:'fixture',generation:1};
	const reader=createTodayReader(async()=>({status:'active',sources:[],...db.today(now,config,false,[['claude','default','child']])}),()=>{});
	const api=await serve(reader.read);
	try {
		db.appendBatch(key,{from:0,to:1,events:[{session:'child',id:'a',kind:'active',time:midnight-1,origin:'child'}]});
		for(const count of [0,1]) {
			if(count) db.appendBatch(key,{from:1,to:2,events:[{session:'child',id:'b',kind:'active',time:midnight,origin:'child'}]});
			const {today,tools}= (await (await api.get()).json()).services.omp_see;
			for(const row of [today,tools.claude]) expect(row).toMatchObject({active:1,sessions:count,occupied:count,occupied_children:count});
		}
	} finally {api.close();db.close();}
});

test('BotHeart receives today’s safe totals across tools, independent request and session errors, and fresh records', async () => {
	const db = openHistory(':memory:');
	const time = Date.now();
	const base = {time,session:'PRIVATE',project:'PRIVATE',model:'PRIVATE',kind:'usage',id:'usage'};
	const stream = {tool:'pi',instance:'PRIVATE',stream:'PRIVATE',generation:0};
	const config = {book:new Map(),perMinute:20,spike:2};
	const reader = createTodayReader(async () => ({status:'active',sources:[{tool:'pi',root:'PRIVATE',status:'active'}],
		...db.today(time,config,false,[['codex','PRIVATE','PRIVATE']]),uncertain:[['codex','PRIVATE','PRIVATE']]}),()=>{});
	const api = await serve(reader.read);
	try {
		db.appendBatch(stream,{from:0,to:1,events:[{...base,input:4,cacheRead:5,cacheWrite:3,output:2,total:14},
			{...base,id:'error',kind:'error'}, {...base,id:'tool',kind:'tool_error'}, {...base,id:'failed',kind:'failed'},
			{...base,id:'old',session:'old',time:new Date(time).setHours(0,0,0,0)-1,total:500}]});
		db.appendBatch({...stream,tool:'codex'},{from:0,to:1,events:[{...base,input:10,cacheRead:7,output:0,total:10},
			{...base,id:'question',kind:'waiting'}]});
		const response = await api.get();
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const text = await response.text();
		expect(text).not.toContain('PRIVATE');
		const {services} = JSON.parse(text);
		expect(services.llm.usage).toEqual({pi:{prompt:12,completion:2,cached_prompt:5,calls:1,errors:1},
			codex:{prompt:10,completion:0,cached_prompt:7,calls:1,errors:0}});
		expect(services.omp_see.today).toMatchObject({total:24,failed:1,waiting:0,unverified:1,requests:3,errors:1,sessions:2,occupied:1,occupied_children:0});
		expect(services.omp_see.tools.pi.occupied).toBe(0);
		expect(services.omp_see.tools.codex.occupied).toBe(1);
		expect(services.omp_see.live).toMatchObject({output_5m:2,output_per_second:null});
		expect(services.omp_see.periods['7d']).toMatchObject({total:524,requests:4,errors:1});
		expect(services.omp_see.periods['30d'].total).toBe(524);
		expect(services.omp_see.periods.all.total).toBe(524);
		db.appendBatch(stream,{from:1,to:2,events:[{...base,id:'later',input:0,output:4,durationMs:2000,total:4}]});
		const next = await (await api.get()).json();
		expect(next.services.omp_see.today.total).toBe(28);
		expect(next.services.omp_see.live.output_per_second).toBe(2);
		expect(next.services.llm.usage.pi.calls).toBe(2);
	} finally { api.close(); db.close(); }
});
