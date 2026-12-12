import { isAbsolute } from "node:path";
import { startMonitor } from "./service";

function command(line: string) {
	try {
		const input = JSON.parse(line);
		if (input && typeof input === "object" && Object.keys(input).length === 1) return input.type;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
}

export async function serve(path: string, sources: Parameters<typeof startMonitor>[1]) {
	if (!path || !isAbsolute(path)) throw new Error("Invalid storage path");
	const monitor = startMonitor(path, sources);
	try {
		await monitor.refresh();
		console.log('{"type":"ready"}');
		let line = "";
		for await (const chunk of process.stdin) {
			for (const byte of chunk) {
				if (byte !== 10) {
					if (line.length <= 1024) line += String.fromCharCode(byte);
					continue;
				}
				const type = line.length <= 1024 && command(line);
				line = "";
				if (type === "shutdown") return;
				if (type === "snapshot") console.log(JSON.stringify({ type: "summary", ...monitor.snapshot() }));
				else console.log('{"type":"invalid"}');
			}
		}
	} finally {
		await monitor.stop();
		console.log('{"type":"stopped"}');
	}
}

if (import.meta.main) {
	try {
		await serve(process.argv[2], []);
	} catch {
		console.error("Monitor unavailable");
		process.exitCode = 1;
	}
}
