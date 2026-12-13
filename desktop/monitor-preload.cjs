const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("monitor", {
	snapshot: () => ipcRenderer.invoke("monitor:snapshot"),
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
	onVisibility(callback) { ipcRenderer.on("monitor:visibility", (_, visible) => callback(visible)); },
	onFilter(callback) { ipcRenderer.on("monitor:filter", (_, tool) => callback(tool)); },
});
