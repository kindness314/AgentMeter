const { contextBridge, ipcRenderer } = require("electron");
let visible, visibility;
let nextStream = 0;
const streams = new Map();
ipcRenderer.on('monitor:page', (_, id, index, line) => {
	const stream = streams.get(id);
	if (!stream) return;
	if (index !== stream.count) stream.failed = true;
	if (line === null) { stream.finish(); return; }
	if (stream.failed) return;
	try { stream.receive(line); stream.count++; }
	catch { stream.failed = true; }
});
ipcRenderer.on('monitor:visibility', (_, value) => { visible = value; visibility?.(value); });
contextBridge.exposeInMainWorld("monitor", {
	snapshot: () => ipcRenderer.invoke("monitor:snapshot"),
	restored: () => ipcRenderer.invoke('monitor:restored'),
	preferences: value => ipcRenderer.invoke('monitor:preferences', value),
	catalog: () => ipcRenderer.invoke('monitor:catalog'),
	updateCatalog: () => ipcRenderer.invoke('monitor:updateCatalog'),
	digests: () => ipcRenderer.invoke('monitor:digests'),
	backups: () => ipcRenderer.invoke('monitor:backups'),
	backup: () => ipcRenderer.invoke('monitor:backup'),
	verify: id => ipcRenderer.invoke('monitor:verify', id),
	restore: id => ipcRenderer.invoke('monitor:restore', id),
	cancelRestore: () => ipcRenderer.invoke('monitor:cancelRestore'),
	layout: () => ipcRenderer.invoke('monitor:layout'),
	configureLayout: value => ipcRenderer.invoke('monitor:configureLayout', value),
	rescan: (tool, instance) => ipcRenderer.invoke('monitor:rescan', tool, instance),
	async events(cursor, ranges, receive) {
		if (typeof receive !== 'function' || arguments.length !== 3) return false;
		const id = ++nextStream;
		const {promise, resolve} = Promise.withResolvers();
		const stream = {receive, count:0, finish:resolve};
		streams.set(id, stream);
		try {
			const end = await ipcRenderer.invoke('monitor:events', id, cursor, ranges);
			if (!end) return false;
			const timeout = setTimeout(() => { stream.failed = true; resolve(); }, 10000);
			await promise;
			clearTimeout(timeout);
			if (stream.failed) throw new Error('Incomplete history');
			return end;
		} finally { streams.delete(id); }
	},
	session: (...args) => ipcRenderer.invoke("monitor:session", ...args),
	addSource: tool => ipcRenderer.invoke("monitor:add", tool),
	removeSource: (tool, instance) => ipcRenderer.invoke("monitor:remove", tool, instance),
	rebuild: () => ipcRenderer.invoke("monitor:rebuild"),
	save: (format, text) => ipcRenderer.invoke("monitor:save", format, text),
	copy: text => ipcRenderer.invoke("monitor:copy", text),
	configureBudget: (policy, rates) => ipcRenderer.invoke('monitor:budget', policy, rates),
	toggleHud: () => ipcRenderer.invoke("monitor:hud"),
	toggleQuick: () => ipcRenderer.invoke("monitor:quick"),
	onChange(callback) { ipcRenderer.on("monitor:changed", () => callback()); },
	onVisibility(callback) { visibility = callback; if (visible !== undefined) callback(visible); },
	onFilter(callback) { ipcRenderer.on("monitor:filter", (_, tool) => callback(tool)); },
});
