const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("monitor", { snapshot: () => ipcRenderer.invoke("monitor:snapshot") });
