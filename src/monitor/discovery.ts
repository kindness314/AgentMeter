import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as lines from "./adapters/lines";
import * as documents from "./adapters/documents";
import * as databases from "./adapters/databases";
import type { UsageEvent } from "./events";
import type { Registration } from "./history";

export interface Reader {
	incremental?: boolean;
	matches(tool: string, relative: string): boolean;
	read(input: { tool: string; file: string; relative: string; offset: number; size: number; modified: number;
		ompSessions?: ReadonlyMap<string,string>; ompCutoff?: (session: string) => number; checkParentReplay?:boolean }):
		Promise<{ next: number; events: UsageEvent[]; parentReplay?:UsageEvent[] }>;
	exclude?(tool: string, dir: string): boolean;
}

export interface Catalog {
	home?: string;
	readers: Reader[];
	defaults(): Promise<Registration[]>;
}

const tools = ["omp", "codex", "claude", "opencode", "gemini", "cursor", "antigravity", "pi", "dsh"];
const modules = [lines, documents, databases];

export function discover(home: string): Catalog {
	const entries: Registration[] = [];
	for (const tool of tools) {
		const paths = new Set(modules.flatMap(mod => (mod.roots as Record<string, string[]>)[tool] ?? []));
		for (const path of paths) {
			const target = tool === "omp" && path === ".omp" ? ".omp/stats.db" : path;
			entries.push({ tool, instance: "default", root: resolve(home, target) });
		}
	}
	return {
		home,
		readers: [{ ...lines, incremental: true }, documents, databases],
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
