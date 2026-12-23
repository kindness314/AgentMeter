const {contextBridge,ipcRenderer} = require('electron');
const send = (name,value) => ipcRenderer.send('surface:command',name,value);
contextBridge.exposeInMainWorld('surface', {
	read: () => ipcRenderer.invoke('surface:read'),
	open: tool => send('open',tool), hide: () => send('hide'),
	mode: value => send('mode',value), dock: () => send('dock'), restore: () => send('restore'),
	start: () => send('start'), move: () => send('move'), end: () => send('end'),
	dropdown: expand => send('dropdown',expand),
	over: inside => send('over',inside),
	onDropdown: fn => { ipcRenderer.on('surface:dropdown', (_, direction) => fn(direction)); },
	onLayout: fn => { ipcRenderer.on('surface:layout', (_, value) => fn(value)); },
	onAccent: fn => { ipcRenderer.on('surface:accent', (_,color) => fn(color)); },
	onRefresh: fn => { ipcRenderer.on('surface:refresh', () => fn()); },
	onVisibility: fn => { ipcRenderer.on('surface:visibility', (_, visible) => fn(visible)); },
	onGlass: fn => { ipcRenderer.on('surface:glass', (_, value) => fn(value)); },
	onOverview: fn => { ipcRenderer.on('surface:overview', () => fn()); }
});
