import { test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { protect, unprotect } from '../user-protection.cjs';
import { join, resolve } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, linkSync, writeFileSync } from 'node:fs';
import { openHistory, openProtectedHistory } from './history';
import { openPaged } from './history-store';
import { applyPendingRestore, createBackup, scheduleRestore, verifyBackup } from './backups';

const roots:string[] = [];
function fixture() {
	const root = mkdtempSync(resolve('.tmp/protected-'));
	roots.push(root);
	return join(root,'history.db');
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir,{recursive:true}); });
const key = { tool:'pi', instance:'private-instance', stream:'private-stream', generation:1 };
const source = {...key,root:'private-directory'};
const batch = (n:number) => ({from:n-1,to:n,events:[{session:'private-session',id:String(n),time:n,kind:'usage',total:n}]});
const win = test.if(process.platform === 'win32');
win('Windows Worker and Node can open each other’s DPAPI envelopes without exposing keys in argv',()=>{
	const data = randomBytes(1024);
	const result = execFileSync('node',['-e',`
		const {protect,unprotect}=require('./src/user-protection.cjs');
		process.stdout.write(protect(unprotect(require('node:fs').readFileSync(0))));
	`],{input:protect(data),windowsHide:true});
	expect(unprotect(result).equals(data)).toBe(true);
},15000);
win('migration and committed writes survive reopening from disk without a graceful shutdown', () => {
	const path = fixture();
	const plain = openHistory(path);
	plain.record(key,batch(1),'old','old');
	plain.close();
	const {history} = openProtectedHistory(path);
	try {
		history.register(source);
		history.markSuccess(source,123);
		let errors = 0;
		history.recordMany([[key,batch(2),'two','a'],[key,batch(5),'bad','bad'],[key,batch(3),'three','b']],()=>errors++);
		expect(errors).toBe(1);
		for (const name of readdirSync(roots[0])) expect(readFileSync(join(roots[0],name)).includes('private-')).toBe(false);
		const disk = new Database(path,{readonly:true});
		try { expect(()=>disk.query('SELECT * FROM sqlite_schema').all()).toThrow(); } finally { disk.close(true); }
		const db = openPaged(path);
		try {
			expect(db.query('SELECT sum(total) total FROM events').get()).toEqual({total:6});
			expect(db.query('SELECT root FROM roots').get()).toEqual({root:source.root});
			expect(db.query('SELECT time FROM successes').get()).toEqual({time:123});
		} finally { db.close(true); }
		history.unregister(source);
	} finally { history.close(); }
	const next = openProtectedHistory(path);
	try {
		expect(next.history.registrations()).toEqual([]);
		expect(next.history.checkpoint(key)).toMatchObject({offset:3,stamp:'three',anchor:'b'});
		expect(next.history.summary().total).toBe(6);
	} finally { next.history.close(); }
});
win('migration preserves every block of a large snapshot and detects damage in its partial tail',()=>{
	const path = fixture();
	const plain = openHistory(path);
	plain.record(key,batch(1),'large','a');
	plain.close();
	const db = new Database(path);
	const marker = randomBytes(2*1024*1024+39);
	try {
		db.exec('CREATE TABLE sample (value BLOB)');
		db.query('INSERT INTO sample VALUES (?)').run(marker);
	} finally { db.close(true); }
	const migrated = openProtectedHistory(path);
	try {
		expect(migrated.history.summary().total).toBe(1);
		expect(marker.equals(migrated.db.query<{value:Uint8Array},[]>('SELECT value FROM sample').get()!.value)).toBe(true);
	} finally { migrated.history.close(); }
	const bytes = readFileSync(path);
	bytes[bytes.length-64] ^= 1;
	writeFileSync(path,bytes);
	// The last page may hold a schema index or blob data, depending on export order.
	expect(()=>{
		const disk = openPaged(path);
		try { disk.query('PRAGMA integrity_check').all(); } finally { disk.close(true); }
	}).toThrow();
},15000);

win('encrypted online backup restores the committed cursor and accepts subsequent writes', () => {
	const path = fixture();
	const {history} = openProtectedHistory(path);
	let id:string;
	try {
		history.record(key,batch(1),'one','a');
		id = createBackup(path,JSON.stringify({monitorPeriod:null,monitorPrices:null,monitorBudget:null})).id;
		history.record(key,batch(2),'two','b');
	} finally { history.close(); }
	expect(verifyBackup(path,id).count).toBe(1);
	scheduleRestore(path,id);
	applyPendingRestore(path);
	const next = openProtectedHistory(path);
	try {
		expect(next.history.checkpoint(key)?.offset).toBe(1);
		next.history.record(key,batch(2),'two','b');
		expect(next.history.summary().total).toBe(3);
	} finally { next.history.close(); }
},30000);
for (const change of ['first page','missing key','wrong key']) {
	win(`damaged encrypted history is never reset or opened as plaintext (${change})`,()=>{
		const path = fixture();
		const {history} = openProtectedHistory(path);
		history.record(key,batch(1),'one','a');
		history.close();
		if (change === 'missing key') rmSync(path+'.key');
		else if (change === 'wrong key') writeFileSync(path+'.key',protect(randomBytes(32)));
		else {
			const bytes = readFileSync(path);
			bytes[64] ^= 1;
			writeFileSync(path,bytes);
		}
		const before = readFileSync(path);
		expect(()=>openProtectedHistory(path)).toThrow();
		expect(readFileSync(path).equals(before)).toBe(true);
	});
}
win('checkpointing many changes retains encrypted events, cursors and subsequent writes',()=>{
	const path = fixture();
	const {history} = openProtectedHistory(path);
	try {
		history.recordMany(Array.from({length:8192},(_,i)=>[key,batch(i+1),'stamp','a']),error=>{throw error;});
		history.record(key,batch(8193),'new','b');
	} finally { history.close(); }
	const disk = openPaged(path);
	try { expect(disk.query('SELECT count(*) AS n FROM events').get()).toEqual({n:8193}); } finally { disk.close(true); }
	expect(readFileSync(path).includes('private-')).toBe(false);
	const next = openProtectedHistory(path);
	try {
		expect(next.history.summary().total).toBe(8193*8194/2);
		expect(next.history.checkpoint(key)?.offset).toBe(8193);
	} finally { next.history.close(); }
},30000);
win('legacy encrypted snapshot and committed journal migrate together',()=>{
	const path = fixture(), original = path+'.original';
	const plain = openHistory(original);
	plain.record(key,batch(1),'old','a');
	plain.close();
	const image = readFileSync(original), epoch = randomUUID(), secret = randomBytes(32);
	// Legacy snapshots used SQLite's in-memory journal mode.
	image[18] = image[19] = 1;
	function seal(label:string, data:Buffer) {
		const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',secret,iv);
		cipher.setAAD(Buffer.from(label));
		return Buffer.concat([iv,cipher.update(data),cipher.final(),cipher.getAuthTag()]);
	}
	const old = new Database(path);
	try {
		old.exec('CREATE TABLE vault(id,epoch,seq,size,envelope,tag); CREATE TABLE frames(id INTEGER PRIMARY KEY,body); PRAGMA user_version=1006');
		old.query('INSERT INTO vault VALUES(1,?,1,?,?,?)').run(epoch,image.length,protect(secret),seal(`AgentMeter/1/${epoch}/1/${image.length}`,Buffer.alloc(0)));
		old.query('INSERT INTO frames VALUES(-1,?)').run(seal(`${epoch}/-1`,image));
		old.query('INSERT INTO frames VALUES(1,?)').run(seal(`${epoch}/1`,Buffer.from(JSON.stringify(['record',key,batch(2),'new','b']))));
	} finally { old.close(true); }
	const current = openProtectedHistory(path);
	try {
		expect(current.history.summary().total).toBe(3);
		expect(current.history.checkpoint(key)?.offset).toBe(2);
	} finally { current.history.close(); }
});
win('migration refuses linked files and leaves the old history intact',()=>{
	const path = fixture();
	openHistory(path).close();
	linkSync(path,path+'.copy');
	const before = readFileSync(path);
	expect(()=>openProtectedHistory(path)).toThrow();
	expect(readFileSync(path).equals(before)).toBe(true);
});
