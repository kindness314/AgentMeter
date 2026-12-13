const fs = require("node:fs");

function createWatchHost(send) {
	const active = new Map();
	let closed = false;

	function unwatch(id) {
		const source = active.get(id);
		if (!source) return;
		active.delete(id);
		clearImmediate(source.pending);
		source.watcher?.close();
	}

	function watch(id, root) {
		if (closed || active.has(id)) return;
		const source = { watcher: null, pending: null };
		active.set(id, source);
		function failed() {
			if (active.get(id) !== source) return;
			unwatch(id);
			send({ type: "watchError", id });
		}
		try {
			source.watcher = fs.watch(root, { recursive: true });
		} catch {
			return failed();
		}
		const names = new Set();
		let rescan = false;
		function flush() {
			source.pending = null;
			const files = rescan ? null : [...names];
			names.clear();
			rescan = false;
			send({ type: "wake", id, files });
		}
		source.watcher.on("error", failed);
		source.watcher.on("change", (event, name) => {
			if (rescan || active.get(id) !== source) return;
			source.pending ??= setImmediate(flush);
			if (event !== "change" || typeof name !== "string" || !name) rescan = true;
			else rescan = names.add(name).size > 64;
		});
	}

	function close() {
		closed = true;
		for (const id of active.keys()) unwatch(id);
	}
	return { watch, unwatch, close };
}
module.exports = { createWatchHost };
