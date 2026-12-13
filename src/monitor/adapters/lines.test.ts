import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { matches, read } from './lines';

await mkdir('.tmp', { recursive: true });
const timestamp = '2026-01-02T03:00:00Z';
const header = { type: 'session', id: 'child', timestamp, cwd: 'D:/中文', parentSession: 'C:/old/2026-01-01T00-00-00Z_parent.jsonl', forkTrigger: 'task' };
const usage = { input: 3, output: 2, cacheRead: 9, cacheWrite: 4, cost: { total: 0.1 } };
const message = { type: 'message', id: 'a', timestamp, message: { role: 'assistant', model: 'm', provider: 'p', api: 'responses', usage, content: 'private' } };
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\r\n').join('');
async function parse(tool: string, text: string, offset = 0, relative = 'session.jsonl') {
	const dir = await mkdtemp('.tmp/lines-');
	const file = `${dir}/log`;
	try {
		const data = relative.endsWith('.gz') ? gzipSync(text) : Buffer.from(text);
		await writeFile(file, data);
		return await read({ tool, file, relative, offset, modified: 0, size: data.length });
	} finally { await rm(dir, { recursive: true }); }
}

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

test('omp helper usage, tool failures and error metadata stay separate', async () => {
	const { events } = await parse('omp', lines(header, { type: 'model_usage', id: 'helper', timestamp, usage, duration: 49 },
		{ type: 'message', timestamp, id: 'b', message: { role: 'toolResult', isError: true } },
		{ type: 'message', timestamp, id: 'c', message: { role: 'assistant', stopReason: 'error', errorMessage: '429 private' } }));
	expect(events.map(e => e.kind)).toEqual(['session','usage','tool_error','error']);
	expect(events[1].durationMs).toBe(49);
	expect(events[3].errorClass).toBe('限流');
	expect(JSON.stringify(events)).not.toContain('private');
});
test('Codex handles repeated cumulative counts across resume, cache inclusion and reset', async () => {
	const count = (input: number, sec: number) => ({ timestamp: `2026-01-02T03:00:0${sec}Z`, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 2, output_tokens: sec, total_tokens: input + sec } } } });
	const prefix = lines({ timestamp, type: 'session_meta', payload: { id: 's', source: { subagent: { thread_spawn: { parent_thread_id: 'p' } } } } }, { timestamp, type: 'turn_context', payload: { model: 'm' } }, count(10,1));
	const tail = lines({ ...count(10,1), timestamp: '2026-01-02T03:00:02Z' }, count(15,3), count(4,4));
	const { events } = await parse('codex', prefix + tail, Buffer.byteLength(prefix), 'archived_sessions/rollout-x.jsonl');
	expect(events.map(e => e.total)).toEqual([7,8]);
	expect(events[0]).toMatchObject({ parent: 'p', model: 'm', input: 5, output: 2 });
});
test('a new Codex header resets cumulative usage and model context in a joined archive', async () => {
	const session = (id: string) => ({ timestamp, type: 'session_meta', payload: { id } });
	const tokens = { timestamp, type:'event_msg', payload:{type:'token_count',info:{total_token_usage:{total_tokens:7}}} };
	const archive = lines(session('old'), {timestamp,type:'turn_context',payload:{model:'old-model'}},tokens,session('new'),tokens);
	const { events } = await parse('codex',archive,0,'rollout-archive.jsonl.gz');
	expect(events.filter(e=>e.kind==='usage').map(e=>[e.session,e.model,e.total])).toEqual([['old','old-model',7],['new',undefined,7]]);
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
	const usage = {input_tokens:12,cached_input_tokens:7,output_tokens:3,total_tokens:15};
	const {events} = await parse('codex',lines({timestamp,type:'session_meta',payload:{id:'s'}},
		patch('a','completed'),patch('a','completed'),patch('b:c','failed'),patch('c','declined','t:b'),
		{timestamp,type:'token_usage_record',payload:{thread_id:'s',turn_id:'t',session_id:'s',root_turn_id:'t',response_id:'r',
			usage,turn_token_usage:usage,thread_token_usage:usage}},
		{timestamp,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}}}));
	expect(events.map(e=>e.kind)).toEqual(['session','tool','tool_error','tool_error','usage']);
	expect(events[2].errorClass).toBe('工具');
	expect(events[4]).toMatchObject({total:15,cacheRead:7});
	expect(JSON.stringify(events)).not.toContain('private');
});

test('Claude subagent segments share one request and split cache accounting', async () => {
	const row = { type: 'assistant', timestamp, sessionId: 's', requestId: 'req', message: { id: 'msg', model: 'm', usage: { input_tokens: 2, output_tokens: 4, cache_creation_input_tokens: 1, cache_read_input_tokens: 8 } } };
	const { events } = await parse('claude', lines(row, { ...row, uuid: 'other' }), 0, 'project/s/subagents/agent-ab.jsonl');
	expect(events.filter(e => e.kind === 'usage')).toHaveLength(1);
	expect(events.find(e => e.kind === 'usage')).toMatchObject({ parent: 's', origin: 'child', request: 'req', total: 15 });
});
test('Claude uses cache creation TTLs only when no aggregate is reported and keeps recorded costs', async () => {
	const row = (id: string, usage: object) => ({type:'assistant',timestamp,sessionId:'s',costUSD:0.25,
		message:{id,usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:4,...usage}}});
	const split = {cache_creation:{ephemeral_5m_input_tokens:5,ephemeral_1h_input_tokens:6}};
	const prefix = lines(row('a',split));
	const data = prefix + lines(row('a',split),row('b',{...split,cache_creation_input_tokens:0}),
		row('c',{...split,cache_creation_input_tokens:17}),row('d',{...split,total_tokens:31}),
		row('e',{cache_creation:{ephemeral_1h_input_tokens:2}}),row('f',{cache_creation:{ephemeral_5m_input_tokens:0}}));
	const {events} = await parse('claude',data);
	expect(events.map(e=>[e.cacheWrite,e.total,e.amount])).toEqual([
		[11,20,0.25],[0,9,0.25],[17,26,0.25],[11,31,0.25],[2,11,0.25],[0,9,0.25],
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
	expect(events.map(e=>[e.cacheWrite,e.total])).toEqual(splits.map(()=>[undefined,5]));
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
