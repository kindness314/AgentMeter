import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { matches, read } from './lines';
import { openHistory } from '../history';

await mkdir('.tmp', { recursive: true });
const timestamp = '2026-01-02T03:00:00Z';
const header = { type: 'session', id: 'child', timestamp, cwd: 'D:/中文', parentSession: 'C:/old/2026-01-01T00-00-00Z_parent.jsonl', forkTrigger: 'task' };
const usage = { input: 3, output: 2, cacheRead: 9, cacheWrite: 4, cost: { total: 0.1 } };
const message = { type: 'message', id: 'a', timestamp, message: { role: 'assistant', model: 'm', provider: 'p', api: 'responses', usage, content: 'private' } };
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\r\n').join('');
async function parse(tool: string, text: string | Buffer, offset = 0, relative = 'session.jsonl') {
	const dir = await mkdtemp('.tmp/lines-');
	const file = `${dir}/log`;
	try {
		const data = relative.endsWith('.gz') ? gzipSync(text) : Buffer.from(text);
		await writeFile(file, data);
		return await read({ tool, file, relative, offset, modified: 0, size: data.length });
	} finally { await rm(dir, { recursive: true }); }
}

test('compact offsets and minute precision retain their original calendar instant', async () => {
	const stamps = ['2026-01-02T03:04:05+0800', '2026-01-02T03:04Z'];
	const rows = stamps.map((timestamp,i)=>({...message,id:String(i),timestamp}));
	const batch = await parse('pi',lines({...header,parentSession:undefined},...rows));
	expect(batch.events.slice(1).map(e=>[e.time,e.total])).toEqual(stamps.map(s=>[Date.parse(s),18]));
});

test('a replacement before opening the log cannot be committed under the old file identity', async () => {
	const dir = await mkdtemp('.tmp/desktop-lines-'), file = `${dir}/log`;
	try {
		await writeFile(file,lines(header,message));
		const logInfo = await stat(file);
		await rename(file,file+'.old');
		await writeFile(file,lines({...header,id:'other'},message));
		const input = {tool:'pi',file,relative:'log.jsonl',modified:logInfo.mtimeMs,offset:0,size:logInfo.size};
		await expect(read({...input,logInfo})).rejects.toThrow('malformed');
		expect((await read({...input,logInfo:await stat(file)})).events[1]).toMatchObject({session:'other',total:18});
	} finally { await rm(dir,{recursive:true}); }
});

test('equal byte offsets cannot reuse parser state after a header replacement', async () => {
	const dir = await mkdtemp('.tmp/desktop-lines-'), file = `${dir}/log`;
	const prefix = lines(header), data = lines({...header,id:'other'},message);
	const input = {tool:'pi',file,relative:'log.jsonl',modified:0,offset:0,size:Buffer.byteLength(prefix)};
	try {
		await writeFile(file,prefix);
		const first = await read(input);
		await writeFile(file,data);
		const second = await read({...input,offset:first.next,size:Buffer.byteLength(data)});
		expect(second.events[0].session).toBe('other');
	} finally { await rm(dir,{recursive:true}); }
});

test('Codex quota snapshots preserve legacy defaults and overages, require valid times but no usage', async () => {
	const now = Math.floor(Date.now()/1000), time = (now-60)*1000;
	const meta = {type:'session_meta',timestamp:time-1,payload:{id:'session'}};
	const valid = {used_percent:0,window_minutes:300,resets_at:now+60};
	const row = (limit_id:unknown,primary:unknown,stamp:unknown=time,secondary?:unknown) => ({
		type:'event_msg',timestamp:stamp,payload:{type:'token_count',info:null,rate_limits:{limit_id,primary,secondary,credits:'private'}}
	});
	const invalid = [{used_percent:-1},{used_percent:null},{used_percent:'3'},{window_minutes:0},{window_minutes:1.5},
		{resets_at:now},{resets_at:(now+1)*1000},{resets_at:null}];
	const batch = await parse('codex',lines(meta,row(undefined,{...valid,used_percent:105.5}),row(' ',valid),row('missing',valid,null),
		row('future',valid,(now+60)*1000),...invalid.map((bad,i)=>row(String(i),{...valid,...bad})),
		row('a',valid,new Date(time).toISOString()),row('a',{...valid,used_percent:70},time-1),
		row('b',null,time,{...valid,used_percent:100}),{...row('ignored',valid),type:'response_item'}));
	expect(batch.events.map(e=>e.kind)).toEqual(['session']);
	const window = {usedPercent:0,windowMinutes:300,resetAt:(now+60)*1000};
	expect(batch.quotas).toEqual([{limitId:'codex',time,primary:{...window,usedPercent:105.5}},
		{limitId:'a',time,primary:window},{limitId:'b',time,secondary:{...window,usedPercent:100}}]);
});

test('source filter excludes unrelated credentials and history', () => {
	for (const tool of ['omp','claude','codex','pi']) {
		for (const path of ['auth.jsonl','config/foo.jsonl','credentials.jsonl','history.jsonl','../log.jsonl','session.json']) expect(matches(tool, path)).toBe(false);
	}
	expect(matches('codex','archived_sessions/rollout-123.jsonl')).toBe(true);
});
for (const tool of ['pi','omp']) test(`${tool} restores lineage on byte resume, ignores inherited messages and pending tail`, async () => {
	const prefix = lines(header, { ...message, timestamp: '2026-01-01T00:00:00Z' });
	const first = await parse(tool, prefix + '{');
	expect(first.next).toBe(Buffer.byteLength(prefix));
	expect(first.events.map(e => e.kind)).toEqual(['session']);
	const text = prefix + lines(message, message);
	const { events, next } = await parse(tool, text, first.next);
	expect(next).toBe(Buffer.byteLength(text));
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ parent: 'parent', session: 'child', origin: 'child', project: 'D:/中文', model: 'm', total: 18, amount: 0.1, amountType: 'estimated' });
	expect(JSON.stringify(events)).not.toContain('private');
	expect((await parse(tool, text, 0, 'archive/session.jsonl.gz')).events).toEqual([...first.events, ...events]);
});
test('omp ignores a padded title before the header on initial, archived and resumed reads', async () => {
	const prefix = lines({type:'title',title:'PRIVATE',pad:' '.repeat(9000)},header);
	for (const file of ['current.jsonl','old.jsonl.gz']) {
		const batch = await parse('omp',prefix+lines(message),0,file);
		expect(batch.events.map(e=>[e.session,e.kind])).toEqual([['child','session'],['child','usage']]);
		expect(JSON.stringify(batch.events)).not.toContain('PRIVATE');
	}
	const resumed = await parse('omp',prefix+lines(message),Buffer.byteLength(prefix));
	expect(resumed.events.map(e=>e.total)).toEqual([18]);
	expect(matches('omp','project/changes.jsonl')).toBe(false);
	expect(matches('omp','project/changes.jsonl.gz')).toBe(false);
	await expect(parse('omp',lines({type:'title'},message))).rejects.toThrow('unsupported');
});

for (const tool of ['omp','pi']) test(`${tool} compaction preserves helper usage and skips inherited boundaries`, async () => {
	const marker = {type:'compaction',id:'a',timestamp,summary:'private',tokensBefore:999,usage};
	const prefix = lines({...header,forkedAt:'fork'},marker,{...marker,id:'fork'},
		{...marker,id:'prior',timestamp:'2026-01-01T00:00:00Z'},
		{type:'model_change',modelId:'m',provider:'p'},{type:'model_usage',id:'a',timestamp,usage});
	const text = prefix + lines({...marker,type:'branch_summary'},marker,marker,{...marker,id:'b'});
	const {events} = await parse(tool,text);
	expect(events.map(e=>[e.kind,e.total,e.amount])).toEqual([
		['session',undefined,undefined],['usage',18,0.1],['compaction',undefined,undefined],['compaction',undefined,undefined],
	]);
	expect(events[2]).toMatchObject({session:'child',parent:'parent',origin:'child',project:'D:/中文',provider:'p',model:'m',time:Date.parse(timestamp)});
	expect(JSON.stringify(events)).not.toContain('private');
	expect((await parse(tool,text,Buffer.byteLength(prefix))).events).toEqual(events.slice(2));
	const db = openHistory(':memory:');
	try {
		const key = {tool,instance:'local',stream:'session.jsonl',generation:1};
		db.appendBatch(key,{from:0,to:2,events:(await parse(tool,prefix)).events});
		for (const generation of [2,3]) db.record({...key,generation},{from:0,to:4,events},'stamp','anchor');
		expect(db.events().filter(e=>e.kind==='compaction')).toHaveLength(2);
		expect(db.overview(0,Date.parse(timestamp)+1).totals).toMatchObject({requests:1,total:18});
	} finally { db.close(); }
});

test('Claude compaction imports only system boundaries and leaves approvals and errors intact', async () => {
	const base = {sessionId:'s',timestamp};
	const approval = {...base,type:'assistant',cwd:'work',entrypoint:'cli',message:{id:'q',usage,
		content:[{type:'tool_use',name:'AskUserQuestion',id:'ask'}]}};
	const boundary = {...base,type:'system',subtype:'compact_boundary',uuid:'q',content:'private',costUSD:10,
		compactMetadata:{trigger:'auto',preTokens:100}};
	const {events} = await parse('claude',lines(approval,boundary,boundary,{...boundary,uuid:'other',subtype:'status'},
		{...base,type:'user',isCompactSummary:true,message:{content:'private'}},
		{...base,type:'system',subtype:'api_error',error:{status:429}}),0,'subagents/agent-ab.jsonl.gz');
	expect(events.map(e=>e.kind)).toEqual(['usage','waiting','compaction','waiting','error']);
	expect(events[2]).toMatchObject({session:'s:ab',parent:'s',origin:'child',project:'work',entry:'cli',time:Date.parse(timestamp)});
	expect(events[2].amount).toBeUndefined();
	expect(events[2].total).toBeUndefined();
	expect(events[4].errorClass).toBe('限流');
	expect(JSON.stringify(events)).not.toContain('private');
});

test('omp helper usage, tool failures and error metadata stay separate', async () => {
	const { events } = await parse('omp', lines(header, { type: 'model_usage', id: 'helper', timestamp, usage, duration: 49 },
		{ type: 'message', timestamp, id: 'b', message: { role: 'toolResult', isError: true } },
		{ type: 'message', timestamp, id: 'c', message: { role: 'assistant', stopReason: 'error', errorMessage: '429 private' } }));
	expect(events.map(e => e.kind)).toEqual(['session','usage','tool_error','error','failed']);
	expect(events[1].durationMs).toBe(49);
	expect(events[3].errorClass).toBe('限流');
	expect(JSON.stringify(events)).not.toContain('private');
});
for (const tool of ['omp','pi']) test(`${tool} ordinary terminal errors and aborts clear active without an open question`,async()=>{
	const start = {type:'message',timestamp,id:'start',message:{role:'user'}};
	for (const [stopReason,status] of [['error','failed'],['aborted','exited']]) {
		const done={...message,message:{...message.message,stopReason}};
		const {events}=await parse(tool,lines(header,start,done));
		const db=openHistory(':memory:');
		try {
			const key={tool,instance:'test',stream:'log',generation:1};
			db.appendBatch(key,{from:0,to:3,events});
			const summary=()=>db.overview(0,Date.parse(timestamp)+1).totals;
			expect(summary()).toMatchObject({active:0,[status]:1,total:18,requests:1,errorCount:1});
			const resumed=await parse(tool,lines(header,start,done,{...start,id:'restart'}));
			db.record({...key,generation:2},{from:0,to:4,events:resumed.events},'replay','');
			expect(summary()).toMatchObject({active:1,failed:0,exited:0,total:18,requests:1});
		} finally {db.close();}
	}
});

test('Codex handles repeated cumulative counts across resume, cache inclusion and reset', async () => {
	const count = (input: number, sec: number) => ({ timestamp: `2026-01-02T03:00:0${sec}Z`, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 2, output_tokens: sec, total_tokens: input + sec } } } });
	const prefix = lines({ timestamp, type: 'session_meta', payload: { id: 's', source: { subagent: { thread_spawn: { parent_thread_id: 'p' } } } } }, { timestamp, type: 'turn_context', payload: { model: 'm' } }, count(10,1));
	const tail = lines({ ...count(10,1), timestamp: '2026-01-02T03:00:02Z' }, count(15,3), count(4,4));
	const { events } = await parse('codex', prefix + tail, Buffer.byteLength(prefix), 'archived_sessions/rollout-x.jsonl');
	const compressed = Buffer.concat([Bun.zstdCompressSync(prefix),Bun.zstdCompressSync(tail)]);
	expect((await parse('codex',compressed,0,'rollout-x.jsonl.zst')).events.filter(row=>row.kind==='usage').map(row=>row.total)).toEqual([11,7,8]);
	expect(events.map(e => e.total)).toEqual([7,8]);
	expect(events[0]).toMatchObject({ parent: 'p', model: 'm', input: 5, output: 2 });
});
test('Codex fills missing cache and token fields only from a matching cumulative step', async () => {
	const event = (n:number,last:object) => ({type:'event_msg',timestamp:Date.parse(timestamp)+n,payload:{type:'token_count',info:{
		last_token_usage:last,total_token_usage:{input_tokens:100*n,output_tokens:10*n,cached_input_tokens:40*n,total_tokens:110*n}}}});
	const prefix = lines({type:'session_meta',timestamp,payload:{id:'s'}},event(1,{input_tokens:100,output_tokens:10,total_tokens:110}));
	const batch = await parse('codex',prefix+lines(event(2,{total_tokens:110}),event(3,{input_tokens:5,output_tokens:2,total_tokens:7}),
		event(4,{input_tokens:100,output_tokens:10,cached_input_tokens:0,total_tokens:110})),Buffer.byteLength(prefix));
	expect(batch.events.map(e=>[e.total,e.input,e.output,e.cacheRead])).toEqual([
		[110,100,10,40],[7,5,2,undefined],[110,100,10,0],
	]);
	expect(matches('claude','session.jsonl.zst')).toBe(false);
	expect(matches('codex','credentials.jsonl.zst')).toBe(false);
	await expect(parse('codex','broken',0,'rollout.jsonl.zst')).rejects.toThrow('malformed');
});

test('same-time Codex increments with no total remain distinct while exact repeats collapse', async () => {
	const count = (input_tokens:number) => ({timestamp,type:'event_msg',payload:{type:'token_count',info:{
		total_token_usage:{input_tokens,output_tokens:0,cached_input_tokens:0}}}});
	const {events} = await parse('codex',lines({timestamp,type:'session_meta',payload:{id:'s'}},count(20),count(40),count(40)));
	expect(events.filter(e=>e.kind==='usage').map(e=>e.total)).toEqual([20,20]);
});

const codexHeader = {timestamp,type:'session_meta',payload:{id:'s'}};
const codexStream = {tool:'codex',instance:'local',stream:'rollout.jsonl',generation:1};
function counter(n:number, explicit:boolean, last?:number, cached_input_tokens?:number) {
	return {timestamp,type:'event_msg',payload:{type:'token_count',info:{
		total_token_usage:{input_tokens:n,output_tokens:0,cached_input_tokens,total_tokens:explicit ? n : undefined},
		last_token_usage:last == null ? undefined : {total_tokens:last}}}};
}

test('Codex replaces only verified v4 deltas and replays v7 and later increments atomically', async () => {
	const {events} = await parse('codex',lines(codexHeader,counter(10,true,undefined,2),counter(20,false),counter(30,true,undefined,8),counter(40,true)));
	for (const version of ['v4','v7','conflict']) {
		const db = openHistory(':memory:');
		try {
			const old = version === 'v7' ? events.slice(0,4) : [events[0],events[1],{...events[3],input:version === 'v4' ? 20 : 19,total:20,cacheRead:6}];
			db.appendBatch(codexStream,{from:0,to:3,events:old});
			const replay = (generation:number) => db.record({...codexStream,generation},{from:0,to:5,events},'stamp','anchor');
			if (version === 'conflict') {
				expect(()=>replay(2)).toThrow('Event conflict');
				expect(db.events().filter(e=>e.kind==='usage').map(e=>e.total).sort()).toEqual([10,20]);
			} else {
				expect(replay(2)).toBe(true);
				expect(replay(3)).toBe(false);
				expect(db.event(codexStream,'s',events[3].id)?.cacheRead).toBeNull();
				expect(db.events().filter(e=>e.kind==='usage').map(e=>[e.input,e.total])).toEqual(Array(4).fill([10,10]));
			}
		} finally { db.close(); }
	}
});

test('Codex reconciles a legacy explicit confirmation of an inferred total without double billing', async () => {
	const confirmed = {...counter(10,true),timestamp:Date.parse(timestamp)+1};
	const {events:old} = await parse('codex',lines(codexHeader,confirmed));
	const {events} = await parse('codex',lines(codexHeader,counter(10,false),confirmed,counter(20,true)));
	for (const original of [old,[]]) {
		const db = openHistory(':memory:');
		try {
			if (original.length) db.appendBatch(codexStream,{from:0,to:2,events:original});
			for (const generation of [2,3]) {
				db.record({...codexStream,generation},{from:0,to:4,events},'stamp','anchor');
				expect(db.events().filter(row=>row.kind==='usage').map(row=>row.total)).toEqual([10,10]);
			}
		} finally { db.close(); }
	}
});

test('Codex replays partial last components against the v4 baseline and preserves later increments', async () => {
	const partial = {...counter(30,false),timestamp:Date.parse(timestamp)+1};
	Object.assign(partial.payload.info,{last_token_usage:{input_tokens:5,output_tokens:0}});
	const {events} = await parse('codex',lines(codexHeader,counter(10,true),partial,counter(40,true)));
	const db = openHistory(':memory:');
	try {
		db.appendBatch(codexStream,{from:0,to:3,events:[events[0],events[1],{...events[2],input:5,total:5}]});
		for (const generation of [2,3]) db.record({...codexStream,generation},{from:0,to:4,events},'stamp','anchor');
		expect(db.events().filter(row=>row.kind==='usage').map(row=>row.total).sort((a,b)=>a!-b!)).toEqual([10,10,20]);
	} finally { db.close(); }
});

test('Codex retains the legacy last-usage identity once across equal same-time increments and resume', async () => {
	const prefix = lines(codexHeader,counter(20,false,20));
	const text = prefix + lines(counter(40,false,20),counter(40,false,20));
	const {events} = await parse('codex',text);
	expect(events.slice(1).map(e=>e.total)).toEqual([20,20]);
	expect((await parse('codex',text,Buffer.byteLength(prefix))).events).toEqual(events.slice(2));
	const db = openHistory(':memory:');
	try {
		db.appendBatch(codexStream,{from:0,to:2,events:[events[0],{...events[1],id:`tokens-${Date.parse(timestamp)}-20`,input:null,output:null}]});
		for (const generation of [2,3]) db.record({...codexStream,generation},{from:0,to:4,events},'stamp','anchor');
		expect(db.events().filter(e=>e.kind==='usage').map(e=>e.total)).toEqual([20,20]);
	} finally { db.close(); }
});

test('Codex compaction requires a dated rollout rewrite, even when several notices agree', async () => {
	const {events} = await parse('codex',lines(codexHeader,
		{timestamp,type:'event_msg',payload:{type:'context_compacted'}},
		{timestamp,type:'event_msg',payload:{type:'item_completed',item:{type:'context_compaction'}}},
		{timestamp,type:'response_item',payload:{type:'compaction'}},
		{timestamp,type:'compaction'},{timestamp,type:'system',subtype:'compact_boundary'},
		{type:'compacted',payload:{message:'private'}},{type:'compacted',timestamp:[timestamp]},counter(10,true)));
	expect(events.map(e=>[e.kind,e.total])).toEqual([['session',undefined],['usage',10]]);
});

test('Codex compaction counts the durable rollout row once across notifications, archives and append boundaries', async () => {
	const marker = {timestamp,type:'compacted',payload:{message:'private',replacement_history:[{content:'private'}],usage}};
	const item = {type:'context_compaction',id:'item'};
	const notice = (type:string) => ({timestamp,type:'event_msg',payload:{type,item}});
	const prefix = lines(codexHeader,{type:'turn_context',payload:{model:'m',cwd:'work',model_provider:'p'}},
		counter(10,true),notice('item_started'),marker);
	const text = prefix + lines(notice('item_completed'),notice('context_compacted'),
		{timestamp,type:'response_item',payload:{type:'compaction'}},marker,
		{...marker,timestamp:Date.parse(timestamp)+1},counter(17,true));
	const {events} = await parse('codex',text);
	expect(events.map(e=>[e.kind,e.total])).toEqual([
		['session',undefined],['usage',10],['compaction',undefined],['compaction',undefined],['usage',7],
	]);
	expect(events[2]).toMatchObject({session:'s',time:Date.parse(timestamp),project:'work',provider:'p',model:'m'});
	expect(JSON.stringify(events)).not.toContain('private');
	const offset = Buffer.byteLength(prefix);
	expect((await parse('codex',text,offset)).events).toEqual(events.slice(3));
	expect((await parse('codex',text,0,'rollout.jsonl.gz')).events).toEqual(events);
	const dir = await mkdtemp('.tmp/desktop-lines-');
	const input = {tool:'codex',file:`${dir}/log`,relative:'rollout.jsonl',modified:0,offset:0,size:offset};
	try {
		await writeFile(input.file,text);
		const first = await read(input);
		const second = await read({...input,offset:first.next,size:Buffer.byteLength(text)});
		expect([...first.events,...second.events]).toEqual(events);
	} finally { await rm(dir,{recursive:true}); }
});

test('Codex keeps fork ownership across embedded parent metadata and excludes restamped prior turns',async()=>{
	const started=Date.parse(timestamp)/1000;
	const fork={type:'session_meta',timestamp,payload:{id:'child',forked_from_id:'parent',cwd:'child-project'}};
	const parent={type:'session_meta',timestamp,payload:{id:'parent',cwd:'old-project'}};
	const turn=(seconds:number)=>({type:'event_msg',timestamp,payload:{type:'task_started',started_at:seconds}});
	const usage=(total:number)=>({type:'event_msg',timestamp,payload:{type:'token_count',info:{total_token_usage:{total_tokens:total}}}});
	const marker={timestamp,type:'compacted',payload:{message:'private'}};
	const prefix=lines(fork,parent,marker,turn(started-60),marker,usage(100));
	const data=prefix+lines(turn(started),marker,usage(107));
	for(const offset of [0,Buffer.byteLength(prefix)]) {
		const {events}=await parse('codex',data,offset);
		expect(events.map(e=>[e.session,e.kind,e.total])).toEqual([
			...offset?[]:[['child','session',undefined]],['child','active',undefined],['child','compaction',undefined],['child','usage',7]]);
		expect(events.at(-1)?.project).toBe('child-project');
	}
});

test('Codex streams a frame beyond 64 MiB, consumes the next frame and rejects truncated data',async()=>{
	const prefix=lines(codexHeader);
	const data=Buffer.alloc(64*1024*1024+1,10);
	data.write(prefix);
	for(let offset=prefix.length;offset<data.length;offset+=1024) data.fill(32,offset,Math.min(offset+1023,data.length));
	const large=Bun.zstdCompressSync(data);
	const tail=Bun.zstdCompressSync(lines({timestamp,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{total_tokens:19}}}}));
	const result=await parse('codex',Buffer.concat([large,tail]),0,'session.jsonl.zst');
	expect(result.events.map(e=>e.total)).toEqual([undefined,19]);
	await expect(parse('codex',large.subarray(0,-1),0,'session.jsonl.zst')).rejects.toThrow('malformed');
});

test('a new Codex header resets cumulative usage and model context in a joined archive', async () => {
	const session = (id: string) => ({ timestamp, type: 'session_meta', payload: { id } });
	const tokens = { timestamp, type:'event_msg', payload:{type:'token_count',info:{total_token_usage:{total_tokens:7}}} };
	const archive = lines(session('old'), {timestamp,type:'turn_context',payload:{model:'old-model'}},tokens,session('new'),tokens);
	const { events } = await parse('codex',archive,0,'rollout-archive.jsonl.gz');
	expect(events.filter(e=>e.kind==='usage').map(e=>[e.session,e.model,e.total])).toEqual([['old','old-model',7],['new',undefined,7]]);
});

test('OMP and Pi keep parallel questions pending until all matching answers arrive, including resumed reads', async () => {
	for (const tool of ['omp','pi']) {
		const call = (id:string,name:string) => ({type:'toolCall',id,name,arguments:{question:'PRIVATE'}});
		const answer = (id:string) => ({type:'message',id:`answer-${id}`,timestamp:Date.parse(timestamp)+2,
			message:{role:'toolResult',toolCallId:id,content:'PRIVATE'}});
		const prefix = lines(header,{...message,message:{...message.message,stopReason:'toolUse',content:[call('a','ask'),call('b','ask'),call('c','read')]}},
			{type:'custom',customType:'tool_execution_start',timestamp,data:{toolName:'ask',toolCallId:'a'}},answer('c'),answer('a'));
		const first = await parse(tool,prefix);
		expect(first.events.map(e=>e.kind)).toEqual(['session','usage','waiting','tool','tool']);
		expect(JSON.stringify(first.events)).not.toContain('PRIVATE');
		const resumed = await parse(tool,prefix+lines(answer('b')),Buffer.byteLength(prefix));
		expect(resumed.events.map(e=>e.kind)).toEqual(['tool','active']);
	}
});

test('Claude plan approval and Codex input requests clear on matching tool replies, never on an unrelated call', async () => {
	const assistant = {type:'assistant',sessionId:'s',timestamp,message:{id:'m',content:[{type:'tool_use',name:'ExitPlanMode',id:'plan',input:{text:'PRIVATE'}}]}};
	const answer = {type:'user',sessionId:'s',timestamp:Date.parse(timestamp)+1,message:{content:[{type:'tool_result',tool_use_id:'plan'}]}};
	const claude = await parse('claude',lines(assistant,answer));
	expect(claude.events.filter(e=>e.kind==='waiting'||e.kind==='active').map(e=>e.kind)).toEqual(['waiting','active']);
	const item = (type:string,call_id:string,name?:string) => ({type:'response_item',timestamp,payload:{type,call_id,name,arguments:'PRIVATE'}});
	const codex = await parse('codex',lines({type:'session_meta',timestamp,payload:{id:'s'}},
		item('function_call','x','request_user_input'),item('function_call_output','other'),item('function_call_output','x'),
		{type:'event_msg',timestamp,payload:{type:'exec_approval_request',call_id:'run'}},
		{type:'event_msg',timestamp,payload:{type:'exec_command_begin',call_id:'run'}}));
	expect(codex.events.map(e=>e.kind)).toEqual(['session','waiting','active','waiting','active']);
	expect(JSON.stringify([codex,claude])).not.toContain('PRIVATE');
});

test('an intervening prompt cannot answer a question and an aborted assistant ends the wait', async () => {
	const ask = {...message,id:'z',message:{role:'assistant',content:[{type:'toolCall',name:'ask',id:'q'}]}};
	const note = {...message,id:'n',message:{role:'user',content:'another request'}};
	const reply = {...message,id:'a',message:{role:'toolResult',toolCallId:'q'}};
	const fragment = {...message,id:'b',message:{role:'assistant',content:[]}};
	const prefix = lines(header,ask,note,fragment);
	expect((await parse('omp',prefix)).events.at(-1)?.kind).toBe('waiting');
	const {events} = await parse('omp',prefix+lines(reply));
	expect(events.filter(e=>e.kind==='active').map(e=>e.id)).toEqual(['a:resume']);
	expect(events.at(-1)!.stateOrder).toBeGreaterThan(events.find(e=>e.kind==='waiting')!.stateOrder!);
	const interrupted = await parse('pi',lines(header,ask,{...message,message:{role:'assistant',stopReason:'aborted'}}));
	expect(interrupted.events.at(-1)?.kind).toBe('exited');
});

test('Codex queued user input preserves pending approvals until the matching output', async () => {
	const event = (type:string) => ({type:'event_msg',timestamp,payload:{type,call_id:'x'}});
	const {events} = await parse('codex',lines({type:'session_meta',timestamp,payload:{id:'s'}},event('exec_approval_request'),
		event('user_message'),{type:'response_item',timestamp,payload:{type:'function_call_output',call_id:'x'}}));
	expect(events.at(-1)?.kind).toBe('active');
	expect(events.filter(e=>e.kind==='active')).toHaveLength(1);
	expect(events.at(-1)?.id).toBe(`line-${Buffer.byteLength(lines({type:'session_meta',timestamp,payload:{id:'s'}},event('exec_approval_request'),event('user_message')))}`);
});

test('explicit shutdown records leave normal end-of-turn events distinguishable', async () => {
	const {events} = await parse('omp',lines(header,{...message,message:{...message.message,stopReason:'stop'}},
		{type:'session_shutdown',timestamp,id:'close'}));
	expect(events.map(e=>e.kind)).toEqual(['session','usage','completed','exited']);
	const codex = await parse('codex',lines({type:'session_meta',timestamp,payload:{id:'s'}},
		{type:'event_msg',timestamp,payload:{type:'shutdown_complete'}}));
	expect(codex.events.at(-1)?.kind).toBe('exited');
});

test('Codex terminal failures preserve replay IDs and stay separate from request errors', async () => {
	const prefix = lines({ timestamp, type:'session_meta', payload:{ id:'s' } });
	const event = (payload: unknown) => ({ timestamp, type:'event_msg', payload });
	const terminal = (codex_error_info: unknown, type = 'task_complete') => event({ type, turn_id:'t', duration_ms:125,
		error:{ codex_error_info, message:'private' }, last_agent_message:'private' });
	const tail = lines(terminal('usage_limit_exceeded'), terminal('context_window_exceeded','turn_complete'),
		terminal({response_stream_connection_failed:{http_status_code:429}}), terminal('future_error'),
		event({type:'stream_error',message:'private timeout'}), event({type:'task_complete',error:null,duration_ms:0}));
	const offset = Buffer.byteLength(prefix);
	const { events } = await parse('codex',prefix+tail,offset);
	expect(events[0]).toMatchObject({ id:`line-${offset}`, durationMs:125 });
	expect(events.map(e=>[e.kind,e.errorClass])).toEqual([
		['failed','配额'],['failed','上下文'],['failed','限流'],['failed','未知'],['error','网络'],['completed',undefined],
	]);
	expect(events.at(-1)?.durationMs).toBe(0);
	expect(JSON.stringify(events)).not.toContain('private');
	expect((await parse('codex',prefix+tail,0,'archive.jsonl.gz')).events.slice(1)).toEqual(events);
});

test('Codex patch outcomes use the call identity and never import patch contents or duplicate response usage', async () => {
	const patch = (call_id: string, status: string, turn_id = 't') => ({timestamp,type:'event_msg',payload:{type:'patch_apply_end',
		turn_id,call_id,status,success:status==='completed',changes:{'private':{}},stdout:'private',stderr:'private'}});
	const usage = {input_tokens:12,cached_input_tokens:7,output_tokens:3,total_tokens:15,prompt_cache_retention:'24h'};
	const {events} = await parse('codex',lines({timestamp,type:'session_meta',payload:{id:'s'}},
		patch('a','completed'),patch('a','completed'),patch('b:c','failed'),patch('c','declined','t:b'),
		{timestamp,type:'token_usage_record',payload:{thread_id:'s',turn_id:'t',session_id:'s',root_turn_id:'t',response_id:'r',
			usage,turn_token_usage:usage,thread_token_usage:usage}},
		{timestamp,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}}}));
	expect(events.map(e=>e.kind)).toEqual(['session','tool','tool_error','tool_error','usage']);
	expect(events[2].errorClass).toBe('工具');
	expect(events[4]).toMatchObject({total:15,cacheRead:7});
	expect(events[4].cacheWriteLong).toBeUndefined();
	expect(JSON.stringify(events)).not.toContain('private');
});

test('Claude subagent segments share one request and split cache accounting', async () => {
	const row = { type: 'assistant', timestamp, sessionId: 's', requestId: 'req', message: { id: 'msg', model: 'm', usage: { input_tokens: 2, output_tokens: 4, cache_creation_input_tokens: 1, cache_read_input_tokens: 8 } } };
	const { events } = await parse('claude', lines(row, { ...row, uuid: 'other' }), 0, 'project/s/subagents/agent-ab.jsonl');
	expect(events.filter(e => e.kind === 'usage')).toHaveLength(1);
	expect(events.find(e => e.kind === 'usage')).toMatchObject({ parent: 's', origin: 'child', request: 'req', total: 15 });
});
test('Claude keeps aggregate writes and prices, accepting only consistent explicit one-hour counts', async () => {
	const row = (id: string, usage: object) => ({type:'assistant',timestamp,sessionId:'s',costUSD:0.25,
		message:{id,usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:4,...usage}}});
	const split = {cache_creation:{ephemeral_5m_input_tokens:5,ephemeral_1h_input_tokens:6}};
	const prefix = lines(row('a',split));
	const data = prefix + lines(row('a',split),row('b',{...split,cache_creation_input_tokens:0}),
		row('c',{...split,cache_creation_input_tokens:17}),row('d',{...split,total_tokens:31}),
		row('e',{cache_creation:{ephemeral_1h_input_tokens:2}}),row('f',{cache_creation:{ephemeral_5m_input_tokens:0}}),
		row('g',{cache_creation_input_tokens:11,...split}),row('h',{cache_creation_input_tokens:11}),
		row('i',{cache_creation_input_tokens:5,cache_creation:{ephemeral_5m_input_tokens:5,ephemeral_1h_input_tokens:0}}));
	const {events} = await parse('claude',data);
	expect(events.map(e=>[e.cacheWrite,e.cacheWriteLong,e.total,e.amount])).toEqual([
		[11,6,20,0.25],[0,undefined,9,0.25],[17,undefined,26,0.25],[11,6,31,0.25],[2,2,11,0.25],
		[0,undefined,9,0.25],[11,6,20,0.25],[11,undefined,20,0.25],[5,0,14,0.25],
	]);
	expect((await parse('claude',data,Buffer.byteLength(prefix))).events).toEqual(events.slice(1));
	expect((await parse('claude',data,0,'log.jsonl.gz')).events).toEqual(events);
	const other = {...message,message:{...message.message,usage:{input:2,output:3,...split}}};
	expect((await parse('pi',lines(header,other))).events[1].total).toBe(5);
});

test('Claude rejects partial malformed or overflowing cache splits without inventing writes', async () => {
	const splits = [{}, ...[-1,1.5,'5',Number.MAX_SAFE_INTEGER].map(value=>({ephemeral_5m_input_tokens:value,ephemeral_1h_input_tokens:1}))];
	const rows = splits.map((cache_creation,i)=>({type:'assistant',timestamp,sessionId:'s',
		message:{id:`m${i}`,usage:{input_tokens:2,output_tokens:3,cache_creation}}}));
	const {events} = await parse('claude',lines(...rows));
	expect(events.map(e=>[e.cacheWrite,e.cacheWriteLong,e.total])).toEqual(splits.map(()=>[undefined,undefined,5]));
	const overflow = {input_tokens:1,output_tokens:1,cache_creation:{ephemeral_1h_input_tokens:Number.MAX_SAFE_INTEGER}};
	const batch = await parse('claude',lines({...rows[0],message:{id:'overflow',usage:overflow}}));
	expect(batch.events[0].total).toBeUndefined();
});

test('Claude reads finite nonnegative per-response USD estimates without importing session totals or other tools’ prices', async () => {
	const values = [0, 0.0125, null, -1, '0.01', undefined];
	const rows = values.map((costUSD, i) => ({ type:'assistant', sessionId:'s', timestamp, costUSD, total_cost_usd:99,
		message:{id:`m${i}`,usage:{input_tokens:2,output_tokens:3}} }));
	const overflow = {...rows[1],costUSD:'overflow',message:{...rows[1].message,id:'overflow-id'}};
	const data = lines(...rows,rows[1],{...rows[1], type:'result',total_cost_usd:100},overflow,
		{...rows[1], isApiErrorMessage:true, message:{id:'failure'}}).replace('"overflow"','1e999');
	for (const relative of ['log.jsonl','log.jsonl.gz']) {
		const {events} = await parse('claude',data,0,relative);
		expect(events.map(e=>e.amount)).toEqual([0,0.0125,undefined,undefined,undefined,undefined,undefined,undefined]);
		expect(events[0]).toMatchObject({kind:'usage',currency:'USD',amountType:'estimated',total:5});
		expect(events.at(-1)?.kind).toBe('error');
	}
	const nested = {...message,costUSD:9};
	expect((await parse('pi',lines(header,nested))).events[1].amount).toBe(0.1);
});

test('Claude project and entry metadata never cross session boundaries', async () => {
	const message = { type:'assistant', timestamp, message: {id:'m',usage:{input_tokens:1,output_tokens:2}} };
	const {events} = await parse('claude',lines({...message,sessionId:'a',cwd:'a',entrypoint:'cli'}, {...message,sessionId:'b'}));
	expect(events.map(row=>[row.session,row.project,row.entry])).toEqual([['a','a','cli'],['b',undefined,undefined]]);
});

test('Claude fills cache writes once across batches, hot and cold resumes, and archives', async () => {
	const row = (id: string, usage: object, costUSD?: number) => ({type:'assistant',timestamp,sessionId:'s',costUSD,
		message:{id,usage:{input_tokens:2,output_tokens:3,...usage}}});
	const prefix = lines(row('a',{},0),row('b',{}),row('c',{cache_creation_input_tokens:0}),row('d',{cache_creation_input_tokens:6},0));
	const aggregate = {cache_creation_input_tokens:7};
	const ttl = {cache_creation:{ephemeral_5m_input_tokens:2,ephemeral_1h_input_tokens:4}};
	const data = prefix + lines({...row('a',aggregate),timestamp:'2026-01-02T03:00:01Z'},
		row('a',{...aggregate,input_tokens:9}),row('a',aggregate,1),row('a',aggregate),
		row('b',ttl),row('b',ttl),row('b',ttl,0.25),row('c',aggregate),
		row('d',{cache_creation:{ephemeral_1h_input_tokens:7}}),row('d',ttl,1),row('d',ttl));
	const {events} = await parse('claude',data);
	expect(events.map(e=>[e.id,e.cacheWrite,e.cacheWriteLong,e.total,e.amount])).toEqual([
		['a',undefined,undefined,5,0],['b',undefined,undefined,5,undefined],['c',0,undefined,5,undefined],['d',6,undefined,11,0],
		['a',7,undefined,12,0],['b',6,4,11,undefined],['b',6,4,11,0.25],['d',6,4,11,0],
	]);
	const offset = Buffer.byteLength(prefix);
	expect((await parse('claude',data,offset)).events).toEqual(events.slice(4));
	expect((await parse('claude',data,0,'log.jsonl.gz')).events).toEqual(events);
	const dir = await mkdtemp('.tmp/lines-');
	const input = {tool:'claude',file:`${dir}/log`,relative:'log.jsonl',offset:0,modified:0,size:offset};
	try {
		await writeFile(input.file,data);
		const first = await read(input);
		const second = await read({...input,offset:first.next,size:Buffer.byteLength(data)});
		expect([...first.events,...second.events]).toEqual(events);
	} finally { await rm(dir,{recursive:true}); }
});
test('same Claude response split across scans is counted once with a later completion', async () => {
	const dir = await mkdtemp('.tmp/lines-');
	const file = `${dir}/log`;
	const row = { type: 'assistant', timestamp, sessionId: 's', requestId: 'req', message: { id: 'm', usage: { input_tokens: 4, output_tokens: 1 } } };
	const prefix = lines(row);
	const input = { tool: 'claude', file, relative: 'log.jsonl', offset: 0, modified: 0, size: Buffer.byteLength(prefix) };
	try {
		await writeFile(file, prefix);
		const first = await read(input);
		const text = prefix + lines({ ...row, timestamp: '2026-01-02T03:00:02Z', message: { ...row.message, stop_reason: 'end_turn' } });
		await writeFile(file, text);
		const second = await read({ ...input, offset: first.next, size: Buffer.byteLength(text) });
		expect([...first.events, ...second.events].map(e => e.kind)).toEqual(['usage', 'completed']);
	} finally { await rm(dir, { recursive: true }); }
});
test('omp reads split UTF-8 characters, multi-block lines and partial tails at exact byte offsets', async () => {
	const prefix = lines(header);
	const block = 512 * 1024;
	const body = JSON.stringify({...message, id:undefined, message:{...message.message,content:'MARK'}});
	const before = Buffer.byteLength(prefix + body.slice(0,body.indexOf('MARK')));
	const large = body.replace('MARK','x'.repeat(block-before-1)+'界'+'y'.repeat(block))+'\r\n';
	const complete = prefix + large;
	const partial = complete + '{"type":"mess';
	const batch = await parse('omp',partial);
	expect(batch.next).toBe(Buffer.byteLength(complete));
	expect(batch.events.map(e=>e.id)).toEqual(['session',`line-${Buffer.byteLength(prefix)}`]);
	const resumed = await parse('omp',complete+lines(message),batch.next);
	expect(resumed.events.map(e=>e.total)).toEqual([18]);
	await expect(parse('omp',partial+'\n')).rejects.toThrow('malformed');
});

test('invalid complete records cannot advance cursor silently', async () => {
	await expect(parse('pi', lines(header) + '{private\n')).rejects.toThrow('malformed');
	await expect(parse('pi', lines({ unrelated: true }))).rejects.toThrow('unsupported');
});
