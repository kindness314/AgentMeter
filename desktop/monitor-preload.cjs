const { contextBridge, ipcRenderer } = require("electron");
let visible, visibility;
ipcRenderer.on('monitor:visibility', (_, value) => { visible = value; visibility?.(value); });
contextBridge.exposeInMainWorld("monitor", {
	snapshot: () => ipcRenderer.invoke("monitor:snapshot"),
	restored: () => ipcRenderer.invoke('monitor:restored'),
	preferences: value => ipcRenderer.invoke('monitor:preferences', value),
	backups: () => ipcRenderer.invoke('monitor:backups'),
	backup: () => ipcRenderer.invoke('monitor:backup'),
	verify: id => ipcRenderer.invoke('monitor:verify', id),
	restore: id => ipcRenderer.invoke('monitor:restore', id),
	cancelRestore: () => ipcRenderer.invoke('monitor:cancelRestore'),
	layout: () => ipcRenderer.invoke('monitor:layout'),
	configureLayout: value => ipcRenderer.invoke('monitor:configureLayout', value),
	rescan: (tool, instance) => ipcRenderer.invoke('monitor:rescan', tool, instance),
	events: (...args) => ipcRenderer.invoke("monitor:events", ...args),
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
