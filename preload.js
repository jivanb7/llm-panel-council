const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  parsePdfBase64: (base64String) => ipcRenderer.invoke('parse-pdf-base64', base64String),
  saveTempFile: (data) => ipcRenderer.invoke('save-temp-file', data),
  cdpUploadFile: (data) => ipcRenderer.invoke('cdp-upload-file', data),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
});
