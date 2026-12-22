import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {appendFileSync,copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Database} from 'bun:sqlite';
import {openProtectedHistory} from '../../src/monitor/history';
import {openPaged} from '../../src/monitor/history-store';
import {applyPrices,priceBook} from '../../web/pricing.js';
import * as databases from '../../src/monitor/adapters/databases';
import * as lines from '../../src/monitor/adapters/lines';

const root=mkdtempSync(resolve('.tmp/desktop-persistent-'));
const logs=join(root,'logs'),store=join(root,'collector.db'),history=join(root,'history.db'),prices=join(root,'prices.json');
const exe=resolve(process.argv[2]);
mkdirSync(logs);
const opts=[logs,'--store',store,'--prices',prices];
const time=1750000000000;
const base={tool:'pi',provider:'p',model:'m',currency:'USD',input:2,output:4,cacheRead:1,cacheWrite:3};
const rates=[base,{...base,tool:'codex',cacheWrite:0,currency:'EUR'}];
const setPrices=()=>writeFileSync(prices,JSON.stringify({rules:rates}));
setPrices();
const jsonl=(...rows:object[])=>rows.map(row=>JSON.stringify(row)+'\n').join('');
const msg=(id:string,n:number)=>({type:'message',id,timestamp:time+n,message:{role:'assistant',content:'PRIVATE_BODY',usage:{input:n,output:2,cacheRead:3,cacheWrite:4}}});
function start(args=opts) {
	const child=spawn(exe,args,{stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:30000});
	const done=once(child,'exit');
	const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
	const send=async(tool:string,relative?:string,fail=false)=>{
		child.stdin.write(JSON.stringify({tool,instance:'test',...(relative?{relative}:{type:'snapshot'})})+'\n');
		const {value}=await lines.next();
		assert.ok(value&&!value.includes('PRIVATE_'),`No safe reply for ${tool}`);
		const reply=JSON.parse(value);
		assert.equal(!!reply.error,fail,JSON.stringify({tool,relative,reply}));
		return reply;
	};
	return {send,async stop(kill=false){if(kill)child.kill();else child.stdin.end();const [code]=await done;if(!kill)assert.equal(code,0);}};
}
function rejected(args:string[]) {
	const res=spawnSync(exe,args,{input:'',encoding:'utf8',windowsHide:true,timeout:15000});
	assert.ifError(res.error);assert.notEqual(res.status,0);assert.equal(res.stdout,'');assert.ok(!res.stderr.includes(root));
}
function cost(tool:string,input:number) {
	const rows=[{tool,time,model:'m',provider:'p',kind:'usage',input,output:2,cacheRead:3,cacheWrite:4}];
	applyPrices(rows,priceBook(rates));return rows[0].amount;
}
const pi=join(logs,'pi.jsonl'),codex=join(logs,'run.jsonl');
const call={type:'message',id:'ask',timestamp:time+10,message:{role:'assistant',content:[{type:'toolCall',name:'ask',id:'call'}]}};
const counter=(n:number)=>({type:'event_msg',timestamp:time+n,payload:{type:'token_count',info:{total_token_usage:{input_tokens:n,output_tokens:n/5,cached_input_tokens:n/10}}}});
let client:ReturnType<typeof start>|undefined;
try {
	const {history:old}=openProtectedHistory(history);
	old.appendBatch({tool:'pi',instance:'test',stream:'old',generation:1},{from:0,to:1,events:[
		{session:'PRIVATE_ID',id:'a',kind:'usage',time:time+5,model:'m',provider:'p',input:5,output:2,cacheRead:3,cacheWrite:4,total:14},
		{session:'old',id:'err',kind:'error',time,amount:0.25,currency:'EUR',total:7},
		{session:'old',id:'closed',kind:'exited',time:time+8},
	]});old.close();
	const original=readFileSync(history);
	writeFileSync(pi,jsonl({type:'session',id:'PRIVATE_ID',timestamp:time},{type:'model_change',modelId:'m',provider:'p',timestamp:time},msg('a',5),call));
	writeFileSync(codex,jsonl({type:'session_meta',timestamp:time,payload:{id:'x',model_provider:'p'}},{type:'turn_context',timestamp:time,payload:{model:'m'}},counter(10)));
	client=start([...opts,'--history',history]);
	const first=await client.send('pi','pi.jsonl');
	assert.deepEqual([first.count,first.known,first.total,first.states.waiting,first.states.exited],[2,2,21,1,1]);
	assert.equal(Number(first.costs.USD),cost('pi',5));assert.equal(Number(first.costs.EUR),0.25);
	const cx=await client.send('codex','run.jsonl');assert.equal(cx.total,12);
	await client.stop(true);client=undefined;
	assert.deepEqual(readFileSync(history),original);
	assert.ok(!readFileSync(store).includes('PRIVATE_ID'));
	assert.ok(!readFileSync(store).includes('SQLite format 3'));
	const db=openPaged(store);
	try {assert.equal(db.query('PRAGMA integrity_check').values()[0][0],'ok');} finally {db.close(true);}
	client=start();
	const warm=await client.send('pi','pi.jsonl');assert.equal(warm.read,0);assert.equal(warm.states.waiting,1);
	const add=jsonl({type:'message',id:'reply',timestamp:time+11,message:{role:'toolResult',toolCallId:'call'}},msg('b',20),msg('b',20));
	appendFileSync(pi,add);
	const update=await client.send('pi','pi.jsonl');
	assert.deepEqual([update.from,update.read,update.count,update.total,update.states.waiting,update.states.active],[first.next,Buffer.byteLength(add),3,50,0,1]);
	assert.ok(Math.abs(Number(update.costs.USD)-cost('pi',5)-cost('pi',20))<1e-14);
	appendFileSync(codex,jsonl(counter(10),counter(20)));
	const more=await client.send('codex','run.jsonl');
	assert.deepEqual([more.from,more.count,more.total,more.unpriced],[cx.next,2,24,0]);
	appendFileSync(pi,jsonl(msg('bad',100))+'{PRIVATE_BODY\n');
	await client.send('pi','pi.jsonl',true);await client.stop();client=undefined;
	rates[0]={...base,input:6};setPrices();client=start();
	const repriced=await client.send('pi');assert.equal(repriced.total,50);
	assert.ok(Math.abs(Number(repriced.costs.USD)-cost('pi',5)-cost('pi',20))<1e-14);
	assert.equal(repriced.costs.EUR,0.25);
	const open=join(logs,'opencode.db'),writer=new Database(open);
	try {
		writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE message(id TEXT,session_id TEXT,data TEXT);`);
		const row=JSON.stringify({role:'assistant',time:{created:time,completed:time+10},tokens:{input:3,output:5,reasoning:2,cache:{read:1,write:0}},cost:0.1,content:'PRIVATE_BODY'});
		writer.run(`INSERT INTO message VALUES('a','s',?)`,[row]);
		writer.exec('BEGIN IMMEDIATE;DELETE FROM message;');
		const wal=readFileSync(open+'-wal');
		const r=await client.send('opencode','opencode.db');assert.equal(r.total,11);assert.equal(r.costs.USD,0.1);
		assert.deepEqual(wal,readFileSync(open+'-wal'));writer.exec('ROLLBACK');
		writer.run(`INSERT INTO message VALUES('b','s',?)`,[row]);
		assert.equal((await client.send('opencode','opencode.db')).total,22);
	} finally {writer.close();}
	const uuid='11111111-1111-4111-8111-111111111111.db';
	mkdirSync(join(logs,'.segments'));
	for(const [tool,relative,sql,total] of [
		['omp','stats.db',`CREATE TABLE messages(session_file TEXT,entry_id TEXT,timestamp INTEGER,input_tokens INTEGER,output_tokens INTEGER); INSERT INTO messages VALUES ('s.jsonl','e',${time},7,2)`,9],
		['dsh','.segments/sessions.sqlite',`CREATE TABLE sessions(session_id TEXT,head_segment_id INTEGER,created_at INTEGER,cwd TEXT,parent_session TEXT,inherited_count INTEGER);INSERT INTO sessions VALUES('session',1,${time},'example',NULL,1);CREATE TABLE llm_calls(segment_id INTEGER,seq INTEGER,time INTEGER,turn INTEGER,step INTEGER,provider TEXT,model TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER); INSERT INTO llm_calls VALUES (1,0,${time},1,1,'p','m',999,0,0,0),(1,2,${time},1,2,'p','m',4,6,1,2)`,13],
		['antigravity',uuid,`CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,metadata BLOB,step_payload TEXT); INSERT INTO steps VALUES (1,15,3,X'0A060880C3BBC2064A0E100C18072001280548035A024142','PRIVATE_BODY')`,25],
	] as const){
		const file=join(logs,relative);const source=new Database(file);source.exec(sql);source.close();
		const expected=await databases.read({tool,relative,file,size:statSync(file).size,offset:0,modified:time});
		assert.equal(expected.events.filter(e=>e.kind==='usage').reduce((n,e)=>n+(e.total??0),0),total);
		const actual=await client.send(tool,relative);assert.equal(actual.total,total,tool);
		assert.equal((await client.send(tool,relative)).read,0);
	}
	await client.stop();client=undefined;
	writeFileSync(join(logs,'s.jsonl'),jsonl({type:'session',id:'bound',timestamp:time-1},{type:'message',id:'e',timestamp:time,message:{role:'assistant',usage:{input:7,output:2}}}));
	client=start();
	const bound=await client.send('omp','s.jsonl');assert.deepEqual([bound.sessions,bound.total],[1,9]);
	const stats=new Database(join(logs,'stats.db'));
	stats.exec(`INSERT INTO messages VALUES('s.jsonl','new',${time+1},7,2),('s.jsonl','older',${time-5},1,2)`);stats.close();
	const backfill=await client.send('omp','stats.db');assert.deepEqual([backfill.sessions,backfill.total],[1,12]);
	await client.stop();client=undefined;
	client=start([logs,'--store',join(root,'reverse.db')]);
	assert.equal((await client.send('omp','s.jsonl')).total,9);
	assert.equal((await client.send('omp','stats.db')).total,12);
	await client.stop();client=undefined;
	const pair=[{type:'session',timestamp:time,id:'paired',parentSessionId:'parent'},call];
	const transitions=[{type:'message',id:'resume',timestamp:time+11,message:{role:'toolResult',toolCallId:'call'}},
		{...msg('finish',12),message:{...msg('finish',12).message,stopReason:'stop'}},
		{...msg('failed',13),message:{...msg('failed',13).message,stopReason:'error'}},
		{type:'session_shutdown',timestamp:time+14},
		{...msg('retry',15),message:{...msg('retry',15).message,errorMessage:'PRIVATE_FAILURE'}}];
	const states=join(logs,'paired.jsonl');writeFileSync(states,jsonl(...pair));
	const stateArgs=[logs,'--store',join(root,'states.db')];
	client=start(stateArgs);
	for(const next of [null,...transitions]) {
		if(next)appendFileSync(states,jsonl(next));
		const {events}=await lines.read({tool:'pi',relative:'paired.jsonl',file:states,offset:0,size:statSync(states).size,modified:time+100});
		const latest=events.findLast(e=>['waiting','active','completed','failed','exited'].includes(e.kind));
		assert.ok(latest);
		const result=await client.send('pi','paired.jsonl');
		assert.equal(result.states[latest.kind],1,latest.kind);assert.equal(result.children,1);
	}
	const dsh='session.v4.jsonl';const file=join(logs,dsh);
	const step=(seq:number,type:string,inputTokens:number)=>({seq,time:time+seq,type,data:{turn:1,step:1,usage:{inputTokens,outputTokens:1}}});
	writeFileSync(file,jsonl({type:'session',id:'d',version:4,createdAt:time},step(1,'assistant/attempt',2)));
	assert.equal((await client.send('dsh',dsh)).total,3);
	await client.stop();client=undefined;
	client=start(stateArgs);appendFileSync(file,jsonl(step(2,'assistant/message',4)));
	assert.equal((await client.send('dsh',dsh)).total,5);
	writeFileSync(file,jsonl({type:'session',id:'d',version:4,createdAt:time},step(1,'assistant/attempt',2)));
	assert.equal((await client.send('dsh',dsh)).total,5);
	await client.stop();client=undefined;
	rejected([logs,'--store',join(logs,'bad.db')]);
	const earlier=join(root,'earlier.db');
	const {history:older}=openProtectedHistory(earlier);
	older.appendBatch({tool:'omp',instance:'test',stream:'stats.db',generation:1},{from:0,to:1,events:[{session:'s',id:'a',kind:'usage',time,total:8}]});
	older.close();
	const fixture=openPaged(earlier,false);
	try {fixture.exec('DROP TABLE omp_pending_paths; DROP TABLE omp_log_sessions');} finally {fixture.close(true);}
	client=start([logs,'--store',join(root,'imported.db'),'--history',earlier]);
	assert.equal((await client.send('omp')).total,8);await client.stop();client=undefined;
	const other=join(root,'other');mkdirSync(other);rejected([other,'--store',store]);
	rejected([logs,'--store',history]);assert.deepEqual(readFileSync(history),original);
	const broken=join(root,'broken.db');copyFileSync(store,broken);copyFileSync(history+'.key',broken+'.key');rejected([logs,'--store',broken]);
	console.log('SQLCipher import, DPAPI, crash recovery, rates, status, four source databases and WAL parity passed');
} finally { if(client)await client.stop(true);rmSync(root,{recursive:true,force:true}); }
