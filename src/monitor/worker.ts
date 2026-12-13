import { isAbsolute } from "node:path";
import { discover, type Catalog } from "./discovery";
import { startMonitor } from "./service";
import { dimensions, measures } from "./events";

const optional = [...dimensions, ...measures];

function parse(line: string) {
	let input;
	try { input = JSON.parse(line); } catch { return; }
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	const count = Object.keys(input).length;
	if (count === 1 && ["snapshot", "shutdown", "events", "rebuild"].includes(input.type)) return input;
	if (count === 2 && input.type === "events" && Number.isSafeInteger(input.cursor) && input.cursor > 0) return input;
	if (count === 3 && input.type === "overview" && Number.isSafeInteger(input.from) && Number.isSafeInteger(input.to)
		&& input.from >= 0 && input.to > input.from) return input;
	if (count !== 3 || typeof input.tool !== "string") return;
	if (input.type === "add" && typeof input.root === "string" && !input.root.includes("\0")) return input;
	if (input.type === "remove" && typeof input.instance === "string") return input;
}

export async function serve(path: string, catalog: Catalog) {
	if (!path || !isAbsolute(path)) throw new Error("Invalid storage path");
	const importing = Promise.withResolvers<void>();
	const monitor = startMonitor(path, catalog, importing.resolve, () => console.log('{"type":"changed"}'));
	try {
		const initial = monitor.refresh();
		const readable = Promise.race([initial, importing.promise]);
		console.log('{"type":"ready"}');
		let line = "";
		process.stdin.setEncoding("utf8");
		for await (const chunk of process.stdin) {
			for (const char of chunk) {
				if (char !== "\n") {
					if (line.length <= 4096) line += char;
					continue;
				}
				const request = line.length <= 4096 && parse(line);
				line = "";
				if (!request) { console.log('{"type":"invalid"}'); continue; }
				if (request.type === "shutdown") return;
				await readable;
				if (request.type === "snapshot") {
					console.log(JSON.stringify({ type: "summary", ...monitor.snapshot() }));
				} else if (request.type === "overview") {
					console.log(JSON.stringify({type:"overview", ...monitor.overview(request.from, request.to)}));
				} else if (request.type === "events") {
					const rows = [];
					const response = monitor.sync(request.cursor);
					for (const row of response.rows) {
						// SQLite returns fresh objects. Omit missing fields on the wire, retaining explicit zeros.
						for (const key of optional) if (row[key] === null) row[key] = undefined;
						rows.push(row);
						if (rows.length === 512) {
							console.log(JSON.stringify(rows));
							rows.length = 0;
						}
					}
					if (rows.length) console.log(JSON.stringify(rows));
					console.log(JSON.stringify({ type:"end", append:response.append, cursor:response.cursor }));
				} else {
					await initial;
					let ok = false;
					try {
						if (request.type === "add") ok = await monitor.add(request.tool, request.root);
						else if (request.type === "remove") ok = await monitor.remove(request.tool, request.instance);
						else ok = await monitor.rebuild();
					} catch { /* A selected directory can disappear before the scan. Never return a raw path error. */ }
					console.log(JSON.stringify({ type: "result", ok }));
				}
			}
		}
	} finally {
		await monitor.stop();
		console.log('{"type":"stopped"}');
	}
}

if (import.meta.main) {
	try {
		const home = process.env.USERPROFILE || process.env.HOME;
		if (!home || !isAbsolute(home)) throw new Error("Home unavailable");
		await serve(process.argv[2], discover(home));
	} catch {
		console.error("Monitor unavailable");
		process.exitCode = 1;
	}
}
