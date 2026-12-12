// The page's only access to the host: window.cpcDesktop, used by
// js/io/filesave.js and js/ui/updatetoast.js. See main.js for the handlers.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('cpcDesktop', {
  // Where a File from an <input> or a drop lives on disk, or null.
  pathOf: (file) => {
    try { return webUtils.getPathForFile(file) || null; } catch { return null; }
  },
  // Writes bytes back to a file that exists.
  save: (filePath, bytes) => ipcRenderer.invoke('cpc:save', filePath, bytes),
  // Save dialog suggesting `name`; resolves to the chosen path, or null.
  saveAs: (name, bytes) => ipcRenderer.invoke('cpc:save-as', name, bytes),
  // Starts an OS drag of [{ name, bytes }] (Disk Files rows); call it from
  // dragstart, while the mouse button is down.
  startDrag: (files) => ipcRenderer.send('cpc:drag-out', files),
  // { current, latest, url } when the website has a newer version, or null.
  checkUpdate: () => ipcRenderer.invoke('cpc:check-update'),
});
