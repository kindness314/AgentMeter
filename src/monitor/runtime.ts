import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

try {
	const dir = dirname(process.execPath);
	const expected = readFileSync(join(dir, 'monitor-worker.js.sha256'), 'utf8');
	const code = readFileSync(join(dir, 'monitor-worker.js'));
	if (createHash('sha256').update(code).digest('hex') !== expected) throw Error('Invalid worker');
	// Load the verified bytes directly so replacing the file after validation cannot change the module.
	const url = URL.createObjectURL(new Blob([code], {type:'text/javascript'}));
	try { await import(url); } finally { URL.revokeObjectURL(url); }
} catch {
	console.error('Monitor unavailable');
	process.exitCode = 1;
}
