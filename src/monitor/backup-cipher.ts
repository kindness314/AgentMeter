import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { protect, unprotect } from '../user-protection.cjs';

type Seal = { iv:string; tag:string };

// Keep SQLite snapshots bounded in memory. Decrypted output stays in private staging
// until every file has authenticated successfully.
function transform(from:string, to:string, key:Buffer, seal?:Seal) {
	const iv = seal ? Buffer.from(seal.iv,'base64') : randomBytes(12);
	const encrypt = seal ? null : createCipheriv('aes-256-gcm',key,iv);
	const cipher = encrypt ?? createDecipheriv('aes-256-gcm',key,iv,{authTagLength:16}).setAuthTag(Buffer.from(seal!.tag,'base64'));
	const input = openSync(from,'r');
	try {
		const output = openSync(to,'wx',0o600);
		try {
			const buf = Buffer.allocUnsafe(128*1024);
			function emit(bytes:Buffer) {
				for (let i=0; i<bytes.length;) {
					const n = writeSync(output,bytes,i,bytes.length-i);
					if (!n) throw Error('Backup write failed');
					i += n;
				}
			}
			let n;
			while ((n = readSync(input,buf,0,buf.length,null))) emit(cipher.update(buf.subarray(0,n)));
			emit(cipher.final());
			fsyncSync(output);
		} finally { closeSync(output); }
	} finally { closeSync(input); }
	if (encrypt) return {iv:iv.toString('base64'),tag:encrypt.getAuthTag().toString('base64')};
}

// DPAPI authenticates the file set, names, snapshot identity and every GCM tag together.
export function encryptFiles(source:string, target:string, names:string[], id:string, count:number) {
	const key = randomBytes(32);
	try {
		const files:Record<string,Seal> = {};
		for (const name of names) files[name] = transform(join(source,name),join(target,name),key)!;
		return protect(Buffer.from(JSON.stringify({id,count,key:key.toString('base64'),files}))).toString('base64');
	} finally { key.fill(0); }
}

export function decryptFiles(source:string, target:string, names:string[], id:string, count:number, envelope:string) {
	const data = JSON.parse(unprotect(Buffer.from(envelope,'base64')).toString('utf8'));
	if (data.id !== id || data.count !== count || names.length !== Object.keys(data.files).length ||
		names.some(name => !Object.hasOwn(data.files,name))) throw Error('Backup metadata mismatch');
	const key = Buffer.from(data.key,'base64');
	try {
		for (const name of names) transform(join(source,name),join(target,name),key,data.files[name]);
	} finally { key.fill(0); }
}
