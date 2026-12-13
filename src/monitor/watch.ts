import fs from "node:fs";

export type WatchDirectory = (root:string, change:(name:unknown) => void, failed:() => void) => {close():void};
type Subscription = { ino: number; watcher: ReturnType<WatchDirectory> | null; retryAt: number };

const localWatch: WatchDirectory = (root, change, failed) => {
	const watcher = fs.watch(root, {recursive:true});
	watcher.on('change', (event,name) => change(event === 'change' ? name : null));
	watcher.on('error', failed);
	return watcher;
};

// The desktop sends relative names only. An old subscription cannot wake a replacement directory.
export function desktopWatches(send: (message: {type:'watch';id:number;root:string} | {type:'unwatch';id:number}) => void) {
	let serial = 0;
	const active = new Map<number,{change:(name:unknown) => void; failed:() => void}>();
	const listen: WatchDirectory = (root,change,failed) => {
		const id = ++serial;
		active.set(id,{change,failed});
		send({type:'watch',id,root});
		return { close() {
			active.delete(id);
			send({type:'unwatch',id});
		} };
	};
	return { listen, receive(message: {type:'watchError';id:number} | {type:'wake';id:number;files:string[]|null}) {
		const subscription = active.get(message.id);
		if (!subscription) return;
		if (message.type === 'watchError') subscription.failed();
		else if (!message.files) subscription.change(null);
		else for (const file of message.files) subscription.change(file);
	} };
}

function changeHint(name: unknown): string | undefined {
	if (typeof name !== "string" || !/[^/\\]\.jsonl$/i.test(name)) return;
	if (name.includes("\\") && name.includes("/")) return;
	const relative = name.replaceAll("\\", "/");
	// Reject empty segments, Windows aliases and dot segments before any path resolution.
	if (/^\/|\/\/|[. ]\/|[<>:"|?*\x00-\x1f\uFFFD]/.test(relative)) return;
	if (/(?:^|\/)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|\/|$)/i.test(relative)) return;
	return relative;
}

export function watchSources(wake: (root: string, relative?: string) => void, listen: WatchDirectory = localWatch) {
	const sources = new Map<string, Subscription>();
	let closed = false;

	function release(root: string, source: Subscription) {
		sources.delete(root);
		const watcher = source.watcher;
		source.watcher = null;
		watcher?.close();
	}

	return {
		listening(root: string) {
			return !!sources.get(root)?.watcher;
		},
		covers(root: string, ino: number) {
			const current = sources.get(root);
			return current?.ino === ino && !!current.watcher;
		},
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
				source.watcher = listen(root, name => {
					if (!source.watcher) return;
					const relative = changeHint(name);
					if (relative) wake(root, relative);
					else wake(root);
				}, failed);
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
