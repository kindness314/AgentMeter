import { readFile } from "node:fs/promises";
import type { Catalog } from "../discovery";

export function fixtureSource(root: string) {
	const opened: string[] = [];
	const start = Date.now() - 3000;
	const catalog: Catalog = {
		defaults: async () => [{ tool: "codex", instance: "i1", root }],
		readers: [{
			matches: (_, relative) => relative === "rows",
			async read({ file, relative }) {
				opened.push(relative);
				const lines = (await readFile(file, "utf8")).split("\n");
				return { next: lines.length - 1, events: lines.slice(0, -1).map((line, n) => ({
					session: n === 1 ? "child" : "root", parent: n === 1 ? "root" : null, project: "p",
					id: "e" + (n + 1), time: start + n, origin: n === 1 ? "child" : "main", kind: "usage", total: JSON.parse(line),
				})) };
			},
		}],
	};
	return { ...catalog, opened };
}
