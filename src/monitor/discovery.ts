import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import * as lines from "./adapters/lines";
import * as documents from "./adapters/documents";
import * as databases from "./adapters/databases";
import type { Batch } from "./events";
import type { Registration } from "./history";

export interface Reader {
	incremental?: boolean;
	matches(tool: string, relative: string): boolean;
	read(input: { tool: string; file: string; relative: string; offset: number; size: number; modified: number;
		ompSessions?: ReadonlyMap<string,string>; ompCutoff?: (session: string) => number; checkParentReplay?:boolean }):
		Promise<{ next: number } & Pick<Batch, 'events' | 'parentReplay' | 'quotas'>>;
	exclude?(tool: string, dir: string): boolean;
}

export interface Catalog {
	home?: string;
	restricted?: boolean;
	readers: Reader[];
	defaults(): Promise<Registration[]>;
}

const tools = ["omp", "codex", "claude", "opencode", "gemini", "cursor", "antigravity", "pi", "dsh"];
const modules = [lines, documents, databases];

export async function restrictedPath(path:string) {
	const info = await lstat(path);
	if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) || relative(path,await realpath(path)) !== '') throw Error('Unsafe collector path');
	return info;
}

export function discover(home: string, roots?: unknown): Catalog {
	const entries: Registration[] = [];
	for (const tool of tools) {
		const paths = new Set(modules.flatMap(mod => (mod.roots as Record<string, string[]>)[tool] ?? []));
		for (const path of paths) {
			const target = tool === "omp" && path === ".omp" ? ".omp/stats.db" : path;
			entries.push({ tool, instance: "default", root: resolve(home, target) });
		}
	}
	const readers = [{ ...lines, incremental: true }, documents, databases];
	if (roots !== undefined) {
		if (!isAbsolute(home) || resolve(home) !== home || !Array.isArray(roots) || !roots.length) throw Error('Invalid collector scope');
		const allowed = roots.map(root=>{
			if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root) throw Error('Invalid collector root');
			const fixed = entries.find(entry=>relative(entry.root,root)==='');
			if (fixed) return fixed;
			const profile = /^\.omp\/profiles\/([\p{L}\p{N}_-](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_-])?)\/(?:agent\/sessions|stats\.db)$/iu.exec(relative(home,root).split(sep).join('/'));
			if (!profile) throw Error('Unsupported collector root');
			return {tool:'omp',instance:`profile/${profile[1]}`,root};
		});
		// Do not enumerate profiles or probe PID files and hooks outside the grant.
		return {readers,restricted:true,defaults:async()=>allowed};
	}
	return {
		home,
		readers,
		async defaults() {
			const profiles = join(home, ".omp", "profiles");
			const roots = entries.slice();
			try {
				for (const dir of await readdir(profiles, { withFileTypes: true })) {
					if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
					const instance = `profile/${dir.name}`;
					const root = join(profiles, dir.name);
					roots.push({ tool: "omp", root: join(root, "agent", "sessions"), instance },
						{ tool: "omp", root: join(root, "stats.db"), instance });
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					roots.push({ tool: "omp", root: profiles, instance: "profiles" });
				}
			}
			return roots;
		},
	};
}
