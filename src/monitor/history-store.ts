import { Database } from 'bun:sqlite';
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { connectCipher } from './sqlcipher';
import { protect, unprotect } from '../user-protection.cjs';
import { historyVersion, type Batch, type StreamKey } from './events';
import type { Registration } from './history';

export const legacyVersion = 1006;
export const sealedVersion = 2006;
export type Mutation = ['record',StreamKey,Batch,string,string] | ['append',StreamKey,Batch] |
	['register'|'unregister',Registration] | ['success',Registration,number] | ['reconcile'] | ['day',number,number,string,number];
const block = 1024 * 1024;
type Head = { epoch:string; seq:number; size:number; envelope:Uint8Array; tag:Uint8Array };
function check(value:unknown): asserts value {
	if (!value) throw Error('History protection failed');
}
function open(key:Buffer, label:string, bytes:Uint8Array) {
	check(bytes.length >= 28);
	const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12),{authTagLength:16});
	cipher.setAAD(Buffer.from(label));
	cipher.setAuthTag(bytes.subarray(-16));
	const plain = cipher.update(bytes.subarray(12,-16));
	// GCM has no trailing partial block. Authenticate before returning any plaintext.
	check(cipher.final().length === 0);
	return plain;
}
function headLabel(epoch:string, seq:number, size:number) { return `AgentMeter/1/${epoch}/${seq}/${size}`; }
function file(path:string) {
	const stat = lstatSync(path,{throwIfNoEntry:false});
	if (stat) check(stat.isFile() && stat.nlink === 1);
	return stat;
}
// The original 1006 format contains a serialized SQLite image and a change log.
// It is decoded only for one-time migration or explicit legacy backup verification.
function readBlocks(store:Database, key:Buffer, {epoch,size}:Head, consume:(offset:number,bytes:Buffer)=>void) {
	const chunk = store.query<{body:Uint8Array},[number]>('SELECT body FROM frames WHERE id=?');
	for (let i=0; i<size; i+=block) {
		const id = -1-i/block, bytes = open(key,`${epoch}/${id}`,chunk.get(id)!.body);
		check(bytes.length === Math.min(block,size-i));
		consume(i,bytes);
	}
}

function withHead<T>(store:Database, use:(key:Buffer, head:Head)=>T):T {
	return store.transaction(()=>{
		const head = store.query<Head,[]>('SELECT * FROM vault WHERE id=1').get();
		check(head && head.envelope.length <= 16384);
		const {epoch,seq,size,envelope,tag} = head;
		const key = unprotect(Buffer.from(envelope));
		try {
			check(key.length === 32 && open(key,headLabel(epoch,seq,size),tag).length === 0);
			return use(key,head);
		} finally { key.fill(0); }
	})();
}

function loadSnapshot(store:Database, key:Buffer, head:Head) {
	const image = Buffer.allocUnsafe(head.size);
	readBlocks(store,key,head,(offset,bytes)=>image.set(bytes,offset));
	return Database.deserialize(image);
}

export function readStore<T>(store:Database, use:(db:Database, replay:Iterable<Mutation>, key:Buffer, head:Head)=>T):T {
	return withHead(store,(key,head)=>{
		function* replay():Generator<Mutation> {
			let next = 1;
			for (const {id,body} of store.query<{id:number;body:Uint8Array},[]>('SELECT * FROM frames WHERE id>0 ORDER BY id').iterate()) {
				check(id === next++ && id <= head.seq);
				yield JSON.parse(open(key,`${head.epoch}/${id}`,body).toString('utf8'));
			}
			check(next === head.seq+1);
		}
		return use(loadSnapshot(store,key,head),replay(),key,head);
	});
}

export function paged(path:string) {
	const existing = file(path);
	for (const suffix of ['-wal','-shm','-journal']) if (file(path+suffix)) check(existing?.size);
	if (!existing) return false;
	check(existing.size >= 16);
	const header = Buffer.alloc(16), fd = openSync(path,'r');
	try { check(readSync(fd,header,0,16,0) === 16); } finally { closeSync(fd); }
	return !header.equals(Buffer.from('SQLite format 3\0'));
}
function rawKey(path:string) {
	const keyFile = path+'.key';
	check((file(keyFile)?.size ?? Infinity) <= 16384);
	const key = unprotect(readFileSync(keyFile));
	try {
		check(key.length === 32);
		return Buffer.from(`x'${key.toString('hex')}'`);
	} finally { key.fill(0); }
}
export function openPaged(path:string, readonly = true) {
	check(paged(path));
	const key = rawKey(path);
	try { return connectCipher(path,key,readonly?'read':'write'); } finally { key.fill(0); }
}
function validate(db:Database) {
	const v = Number(db.query('PRAGMA user_version').values()[0][0]);
	check(v >= 1 && v <= historyVersion && db.query('PRAGMA integrity_check').values()[0][0] === 'ok');
	return {v, stats:db.query('SELECT count(*),sum(total),min(time),max(time) FROM events').values()[0]};
}
function migrate(source:Database, temp:string, key:Buffer) {
	const {v,stats} = validate(source);
	// ATTACH inherits the source connection's no-create flag.
	closeSync(openSync(temp,'wx',0o600));
	source.query('ATTACH DATABASE ? AS encrypted KEY ?').run(temp,key.toString());
	try {
		source.exec('PRAGMA encrypted.synchronous=FULL; PRAGMA encrypted.journal_mode=DELETE');
		source.transaction(()=>{
			source.query("SELECT sqlcipher_export('encrypted')").get();
			source.exec(`PRAGMA encrypted.user_version=${v}`);
		})();
	} finally { source.exec('DETACH DATABASE encrypted'); }
	const current = connectCipher(temp,key,'read');
	try {
		const copy = validate(current);
		check(copy.v === v && stats.every((value,i)=>value === copy.stats[i]));
	} finally { current.close(true); }
}
export function prepareStore(path:string, legacy:(db:Database)=>Buffer, initialize:(db:Database)=>void) {
	if (paged(path)) return;
	// Install the protected key first. Until the last rename the original database
	// remains readable. A retry after interruption reuses the same DPAPI envelope.
	const temp = `${path}.${randomUUID()}`;
	if (!file(path+'.key')) {
		const secret = randomBytes(32);
		try {
			writeFileSync(temp+'.key',protect(secret),{flag:'wx',flush:true});
			renameSync(temp+'.key',path+'.key');
		} finally { secret.fill(0); if (file(temp+'.key')) unlinkSync(temp+'.key'); }
	}
	const key = rawKey(path);
	try {
		if (!file(path)) initialize(connectCipher(temp,key,'create'));
		else {
			const old = new Database(path,{readwrite:true});
			let image:Buffer | undefined;
			try {
				old.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
				check(old.query('PRAGMA journal_mode=DELETE').values()[0][0] === 'delete');
				if (old.query('PRAGMA user_version').values()[0][0] === legacyVersion) image = legacy(old);
			} finally { old.close(true); }
			try {
				const source = connectCipher(image ? ':memory:' : path,null,image?'create':'write',image);
				try { migrate(source,temp,key); } finally { source.close(true); }
			} finally { image?.fill(0); }
		}
		for (const suffix of ['-wal','-shm','-journal']) check(!file(path+suffix) && !file(temp+suffix));
		check(paged(temp));
		renameSync(temp,path);
	} finally {
		key.fill(0);
		for (const suffix of ['','-wal','-shm','-journal']) if (file(temp+suffix)) unlinkSync(temp+suffix);
	}
}
