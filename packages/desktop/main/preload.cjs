'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cp', {
  call: (method, params) => ipcRenderer.invoke('cp:call', method, params),
  onEvent: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('cp:event', handler);
    return () => ipcRenderer.removeListener('cp:event', handler);
  },
  notify: (title, body) => ipcRenderer.invoke('cp:notify', { title, body }),
  openExternal: (url) => ipcRenderer.invoke('cp:openExternal', url),
  updateDownload: (asset) => ipcRenderer.invoke('cp:update.download', asset),
  updateInstall: (payload) => ipcRenderer.invoke('cp:update.install', payload),
  onUpdateProgress: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('cp:updateProgress', handler);
    return () => ipcRenderer.removeListener('cp:updateProgress', handler);
  },
  openPath: (p) => ipcRenderer.invoke('cp:openPath', p),
  exportLogs: () => ipcRenderer.invoke('cp:exportLogs'),
  copyText: (text) => ipcRenderer.invoke('cp:copyText', text),
  onCloseAsk: (cb) => {
    const h = () => cb();
    ipcRenderer.on('cp:closeAsk', h);
    return () => ipcRenderer.removeListener('cp:closeAsk', h);
  },
  closeAnswer: (choice) => ipcRenderer.invoke('cp:closeAnswer', choice),
  titlebar: (opts) => ipcRenderer.invoke('cp:titlebar', opts),
  hostBounds: (payload) => ipcRenderer.invoke('cp:hostBounds', payload),
  hostInfo: () => ipcRenderer.invoke('cp:hostInfo'),
  setActivePlatform: (platform) => ipcRenderer.send('cp:activePlatform', platform || null),
  setHostsSuppressed: (suppressed) => ipcRenderer.send('cp:setHostsSuppressed', !!suppressed),
  getTheme: () => ipcRenderer.invoke('cp:theme.get'),
  setTheme: (patch) => ipcRenderer.invoke('cp:theme.set', patch),
  resetTheme: () => ipcRenderer.invoke('cp:theme.reset'),
  openThemeFile: () => ipcRenderer.invoke('cp:theme.openFile'),
  openThemeCss: () => ipcRenderer.invoke('cp:theme.openCss'),
  openThemeDir: () => ipcRenderer.invoke('cp:theme.openDir'),
  getSettings: () => ipcRenderer.invoke('cp:settings.get'),
  setSettings: (patch) => ipcRenderer.invoke('cp:settings.set', patch),
  createDesktopShortcut: () => ipcRenderer.invoke('cp:createDesktopShortcut'),
  clearCachesNow: () => ipcRenderer.invoke('cp:clearCaches'),
  uninstallApp: () => ipcRenderer.invoke('cp:uninstall'),
});
