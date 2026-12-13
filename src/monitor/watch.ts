import fs from "node:fs";

type Subscription = { ino: number; watcher: fs.FSWatcher | null; retryAt: number };

function changeHint(name: unknown): string | undefined {
	if (typeof name !== "string" || !/[^/\\]\.jsonl$/i.test(name)) return;
	if (name.includes("\\") && name.includes("/")) return;
	const relative = name.replaceAll("\\", "/");
	// Reject empty segments, Windows aliases and dot segments before any path resolution.
	if (/^\/|\/\/|[. ]\/|[<>:"|?*\x00-\x1f\uFFFD]/.test(relative)) return;
	if (/(?:^|\/)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|\/|$)/i.test(relative)) return;
	return relative;
}

export function watchSources(wake: (root: string, relative?: string) => void) {
	const sources = new Map<string, Subscription>();
	let closed = false;

	function release(root: string, source: Subscription) {
		sources.delete(root);
		const watcher = source.watcher;
		source.watcher = null;
		watcher?.close();
	}

	return {
		observe(root: string, ino: number) {
			if (closed) return;
			const previous = sources.get(root);
			if (previous) {
				if (previous.ino === ino && (previous.watcher || Date.now() < previous.retryAt)) return;
				release(root, previous);
			}

			// Scans still reconcile this root while a failed watch cools down.
			const source: Subscription = { ino, watcher: null, retryAt: 0 };
			sources.set(root, source);
			function failed() {
				if (sources.get(root) !== source) return;
				release(root, source);
				sources.set(root, { ino, watcher: null, retryAt: Date.now() + 30_000 });
			}
			try {
				source.watcher = fs.watch(root, { recursive: true });
				source.watcher.on("change", (event, name) => {
					if (!source.watcher) return;
					const relative = event === "change" ? changeHint(name) : undefined;
					if (relative) wake(root, relative);
					else wake(root);
				});
				source.watcher.on("error", failed);
			} catch {
				failed();
			}
		},
		prune(active: ReadonlySet<string>) {
			for (const [root, source] of sources) if (!active.has(root)) release(root, source);
		},
		close() {
			closed = true;
			for (const [root, source] of sources) release(root, source);
		},
	};
}
