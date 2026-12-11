const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcsc', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getConnection: () => ipcRenderer.invoke('mcsc:connection:get'),
  getRememberedPasswordStatus: (profile) => ipcRenderer.invoke('mcsc:connection:password-status', profile),
  forgetRememberedPassword: () => ipcRenderer.invoke('mcsc:connection:password-forget'),
  saveConnection: (profile) => ipcRenderer.invoke('mcsc:connection:save', profile),
  connectToServer: (profile, credentials, options) => ipcRenderer.invoke('mcsc:connection:connect', profile, credentials, options),
  request: (method, params) => ipcRenderer.invoke('mcsc:bridge:request', method, params),
  disconnect: () => ipcRenderer.invoke('mcsc:connection:disconnect'),
  onBridgeEvent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('mcsc:bridge:event', handler);
    return () => ipcRenderer.removeListener('mcsc:bridge:event', handler);
  },
  beginLocalDownload: (fileName, size, sha256) => ipcRenderer.invoke('mcsc:download:begin', fileName, size, sha256),
  writeLocalDownloadChunk: (transferId, offset, data) => ipcRenderer.invoke('mcsc:download:chunk', transferId, offset, data),
  finishLocalDownload: (transferId, sha256) => ipcRenderer.invoke('mcsc:download:finish', transferId, sha256),
  cancelLocalDownload: (transferId) => ipcRenderer.invoke('mcsc:download:cancel', transferId),
  choosePrivateKey: () => ipcRenderer.invoke('mcsc:key:choose'),
  getAppVersion: () => ipcRenderer.invoke('mcsc:app:update:version'),
  getAppUpdateState: () => ipcRenderer.invoke('mcsc:app:update:state'),
  checkAppUpdates: () => ipcRenderer.invoke('mcsc:app:update:check'),
  downloadAppUpdate: () => ipcRenderer.invoke('mcsc:app:update:download'),
  installAppUpdate: () => ipcRenderer.invoke('mcsc:app:update:install'),
  onAppUpdateEvent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('mcsc:app:update:event', handler);
    return () => ipcRenderer.removeListener('mcsc:app:update:event', handler);
  },
}));
