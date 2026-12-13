import { isAbsolute } from "node:path";
import { discover, type Catalog } from "./discovery";
import { startMonitor } from "./service";
import { desktopWatches } from "./watch";
import { dimensions, measures } from "./events";
import type { HistoryRow } from "./history";

const fields = ['tool','instance','session','id','time','kind', ...dimensions, ...measures] as const;

// One scalar per constant column. Mixed columns keep null slots so row indexes stay aligned.
function sendPage(rows: HistoryRow[]) {
	const columns: Record<string, unknown> = {};
	for (const key of fields) {
		const first = rows[0][key];
		if (rows.every(row => row[key] === first)) {
			if (first != null) columns[key] = first;
		} else {
			// Event fields are strings or numbers. false repeats the preceding string, null stays missing.
			columns[key] = rows.map((row, i) => {
				const value = row[key];
				return i && typeof value === 'string' && value === rows[i - 1][key] ? false : value;
			});
		}
	}
	console.log(JSON.stringify([rows.length,columns]));
	rows.length = 0;
}

function parse(line: string, desktop: boolean) {
	let input;
	try { input = JSON.parse(line); } catch { return; }
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	const count = Object.keys(input).length;
	if (desktop && Number.isSafeInteger(input.id) && input.id > 0) {
		if (count === 2 && input.type === 'watchError') return input;
		if (count === 3 && input.type === 'wake' && (input.files === null ||
			(Array.isArray(input.files) && input.files.length > 0 && input.files.length <= 64 &&
			input.files.every((file:unknown) => typeof file === 'string')))) return input;
	}
	if (count === 1 && ["snapshot", "shutdown", "rebuild"].includes(input.type)) return input;
	if (input.type === "events") {
		const { cursor, ranges } = input;
		if (count !== 1 + Number(cursor !== undefined) + Number(ranges !== undefined)) return;
		if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1)) return;
		if (ranges !== undefined) {
			if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 2) return;
			for (const range of ranges) {
				if (!range || typeof range !== "object" || Array.isArray(range) || Object.keys(range).length !== 2
					|| !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from >= range.to) return;
			}
		}
		return input;
	}
	if (count === 3 && input.type === "overview" && Number.isSafeInteger(input.from) && Number.isSafeInteger(input.to)
		&& input.from >= 0 && input.to > input.from) return input;
	if (count !== 3 || typeof input.tool !== "string") return;
	if (input.type === "add" && typeof input.root === "string" && !input.root.includes("\0")) return input;
	if (input.type === "remove" && typeof input.instance === "string") return input;
}

export async function serve(path: string, catalog: Catalog, useDesktopWatch = false) {
	if (!path || !isAbsolute(path)) throw new Error("Invalid storage path");
	const importing = Promise.withResolvers<void>();
	const desktop = useDesktopWatch ? desktopWatches(message => console.log(JSON.stringify(message))) : undefined;
	const monitor = startMonitor(path, catalog, importing.resolve, () => console.log('{"type":"changed"}'), desktop?.listen);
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
				const request = line.length <= 4096 && parse(line, useDesktopWatch);
				line = "";
				if (!request) { console.log('{"type":"invalid"}'); continue; }
				if (request.type === "shutdown") return;
				if (desktop && (request.type === 'wake' || request.type === 'watchError')) {
					desktop.receive(request);
					continue;
				}
				await readable;
				if (request.type === "snapshot") {
					console.log(JSON.stringify({ type: "summary", ...monitor.snapshot() }));
				} else if (request.type === "overview") {
					console.log(JSON.stringify({type:"overview", ...monitor.overview(request.from, request.to)}));
				} else if (request.type === "events") {
					const rows: HistoryRow[] = [];
					const response = monitor.sync(request.cursor, request.ranges);
					for (const row of response.rows) {
						rows.push(row);
						if (rows.length === 512) sendPage(rows);
					}
					if (rows.length) sendPage(rows);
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
		await serve(process.argv[2], discover(home), process.argv[3] === '--desktop-watch');
	} catch {
		console.error("Monitor unavailable");
		process.exitCode = 1;
	}
}
