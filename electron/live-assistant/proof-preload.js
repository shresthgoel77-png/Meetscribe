const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('audioProof', {
  info: () => ipcRenderer.invoke('audio-proof:info'),
  armCapture: request => ipcRenderer.invoke('audio-proof:arm-capture', request),
  orpheus: request => ipcRenderer.invoke('audio-proof:orpheus', request),
  cancel: () => ipcRenderer.invoke('audio-proof:cancel'),
});
