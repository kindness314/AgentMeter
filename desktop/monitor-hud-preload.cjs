const {contextBridge,ipcRenderer} = require('electron');
const send = (name,value) => ipcRenderer.send('surface:command',name,value);
contextBridge.exposeInMainWorld('surface', {
	read: () => ipcRenderer.invoke('surface:read'),
	open: tool => send('open',tool), hide: () => send('hide'),
	mode: () => send('mode'), dock: () => send('dock'), restore: () => send('restore'),
	start: () => send('start'), move: () => send('move'), end: () => send('end'),
	onRefresh: fn => { ipcRenderer.on('surface:refresh', () => fn()); },
	onVisibility: fn => { ipcRenderer.on('surface:visibility', (_, visible) => fn(visible)); },
	onGlass: fn => { ipcRenderer.on('surface:glass', (_, value) => fn(value)); },
	onOverview: fn => { ipcRenderer.on('surface:overview', () => fn()); }
});
