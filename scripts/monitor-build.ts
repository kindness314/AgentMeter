import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
// A release is always compiled into fresh staging, never copied from the local cache.
const release = process.argv[2];
const output = release ? resolve(release) : join(root, '.tmp');
const filename = 'monitor-runtime.exe';
const runtime = join(output, filename);
const stamp = join(output, 'monitor-runtime.sha256');
const build = {entrypoints:[join(root, 'src/monitor/runtime.ts')], target:'bun' as const, naming:filename};
const compile = {autoloadDotenv:false, autoloadBunfig:false};

async function bundle(options: Bun.BuildConfig) {
	const {outputs} = await Bun.build(options);
	if (outputs.length !== 1) throw Error('Expected one self-contained module');
	return new Uint8Array(await outputs[0].arrayBuffer());
}

function digest(path: string) {
	if (!lstatSync(path, {throwIfNoEntry:false})?.isFile()) return;
	const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024);
	const fd = openSync(path, 'r');
	try {
		let n;
		while ((n = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n));
		return hash.digest('hex');
	} finally { closeSync(fd); }
}

function matches(path: string, value: string) {
	const stat = lstatSync(path, {throwIfNoEntry:false});
	return stat?.isFile() && stat.size === value.length && readFileSync(path, 'utf8') === value;
}

function releaseFlags(target: string) {
	const env = process.env;
	const cargoHome = env.CARGO_HOME || join(env.USERPROFILE!, '.cargo');
	const flags = env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? (env.RUSTFLAGS || '').split(/\s+/).filter(Boolean);
	// rustc uses the last matching textual prefix. Cargo may use either separator on Windows.
	for (const [path, alias] of [[root,'/agentmeter'],[target,'/target'],[resolve(cargoHome),'/cargo']]) {
		for (const prefix of [path, path.replaceAll('\\','/')]) flags.push(`--remap-path-prefix=${prefix}=${alias}`);
	}
	return flags.join('\x1f');
}

function writeNotices(messages: string) {
	// Cargo emits compiler-artifact for cached crates too. The lockfile also lists unused targets.
	const crates = new Map<string,string>();
	for (const line of messages.trim().split('\n')) {
		const event = JSON.parse(line);
		if (event.reason !== 'compiler-artifact' || resolve(event.manifest_path) === join(root,'bench/usage/Cargo.toml')) continue;
		const id = event.package_id.split('#').at(-1);
		if (!/^[\w-]+@[\w.+-]+$/.test(id)) throw Error(`Unknown Cargo artifact: ${event.package_id}`);
		crates.set(id,dirname(event.manifest_path));
	}
	if (!crates.size) throw Error('Missing native dependency records');
	const sections = ['AgentMeter — Rust third-party notices'];
	for (const id of [...crates.keys()].sort()) {
		const dir = crates.get(id)!;
		const files = readdirSync(dir).filter(file => /^(?:licen[cs]e|unlicense|copyright|copying|notices?)(?:[.-]|$)/i.test(file)).sort();
		if (!files.some(file => /^licen[cs]e/i.test(file))) throw Error(`Missing license for ${id}`);
		sections.push(`===== ${id} =====`);
		for (const file of files) {
			const text = readFileSync(join(dir,file),'utf8').trim();
			if (!text) throw Error(`Empty ${file} for ${id}`);
			sections.push(`${file}\n${text}`);
		}
	}
	writeFileSync(join(output,'Rust-THIRD-PARTY.txt'),sections.join('\n\n')+'\n',{flag:'wx'});
}

function buildNative() {
	const name = 'monitor-native.dll';
	const dest = join(output,name);
	// Authenticode changes the DLL bytes. Pin the verified, signed copy in release staging.
	if (release && process.argv[3] === '--signed-native') {
		const hash = digest(dest);
		if (!hash || hash !== process.argv[4]) throw Error('Signed native library digest mismatch');
		return hash;
	}
	const target = resolve(root,process.env.CARGO_TARGET_DIR || 'bench/usage/target');
	const args = ['build','--locked','--release','--lib','--manifest-path','bench/usage/Cargo.toml'];
	const env: NodeJS.ProcessEnv = {...process.env,CARGO_TARGET_DIR:target};
	if (release) {
		env.CARGO_ENCODED_RUSTFLAGS = releaseFlags(target);
		args.push('--message-format=json-render-diagnostics');
	}
	const messages = execFileSync(process.env.CARGO || 'cargo', args,
		{cwd:root,stdio:['ignore',release ? 'pipe' : 'inherit','inherit'],encoding:'utf8',env});
	if (release) writeNotices(messages);
	const source = join(target,'release','usage_bench.dll');
	const hash = digest(source);
	if (!hash) throw Error('Missing compiled native library');
	if (!release && digest(dest) === hash) return hash;
	const dir = mkdtempSync(join(output,'native-build-'));
	try {
		const next = join(dir,name);
		copyFileSync(source,next);
		if (digest(next) !== hash) throw Error('Native library changed during build');
		renameSync(next,dest);
	} finally { rmSync(dir,{recursive:true,force:true}); }
	return hash;
}

async function main() {
	mkdirSync(output, {recursive:true});
	const native = process.platform === 'win32' ? buildNative() : undefined;
	if (release && process.argv[3] === '--native-only') return;
	// This module runs as the entry point, although it is loaded from verified bytes.
	const code = await bundle({entrypoints:[join(root,'src/monitor/worker.ts')], target:'bun',
		minify:true, define:{'import.meta.main':'true', ...(native && {AGENTMETER_NATIVE_SHA256:JSON.stringify(native)})}});
	const hash = createHash('sha256').update(code).digest('hex');
	const module = join(output,'monitor-worker.js');
	const key = createHash('sha256').update(JSON.stringify([Bun.version,Bun.revision,process.platform,process.arch,build,compile]))
		.update(await bundle(build)).digest('hex');
	const current = release ? undefined : digest(runtime);
	const rebuild = !current || !matches(stamp, `${key} ${current}\n`);
	const update = release || digest(module) !== hash || !matches(module+'.sha256',hash);
	if (!rebuild && !update) {
		console.log('Reused verified runtime and worker');
		return;
	}
	const dir = mkdtempSync(join(output,'worker-build-'));
	try {
		function publish(name: string, bytes: string | Uint8Array) {
			const temp = join(dir,name);
			writeFileSync(temp,bytes,{flag:'wx'});
			renameSync(temp,join(output,name));
		}
		if (rebuild) {
			const next = join(dir,filename);
			await Bun.build({...build,compile:{...compile,outfile:next}});
			const built = digest(next);
			if (!built) throw Error('Missing compiled runtime');
			if (built !== current) renameSync(next,runtime);
			if (!release) publish('monitor-runtime.sha256',`${key} ${built}\n`);
		}
		if (update) {
			publish('monitor-worker.js',code);
			publish('monitor-worker.js.sha256',hash);
		}
		console.log(`${rebuild ? 'Built' : 'Reused'} runtime, ${update ? 'updated' : 'reused'} worker`);
	} finally { rmSync(dir,{recursive:true,force:true}); }
}

await main();
