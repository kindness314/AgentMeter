import { readFile } from "node:fs/promises";
import { join } from "node:path";

export function fixtureSource(root: string) {
	const opened: string[] = [];
	return {
		root, opened,
		key: { tool: "fixture", instance: "i1", stream: "s", generation: 1 },
		async read(from: number) {
			opened.push("rows");
			const lines = (await readFile(join(root, "rows"), "utf8")).split("\n");
			const to = lines.length - 1;
			if (to <= from) return null;
			return { from, to, events: lines.slice(from, to).map((line, i) => {
				const n = from + i;
				return { session: n === 1 ? "child" : "root", parent: n === 1 ? "root" : null, project: "p",
					id: "e" + (n + 1), time: 1700000000000 + n, kind: "usage", total: JSON.parse(line) };
			}) };
		},
	};
}
