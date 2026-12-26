/**
 * Sandboxed preload: exposes a minimal, typed API as `window.ip`. No Node APIs, no ipcRenderer, no token.
 * Every argument is validated again in the main process; this layer only forwards.
 */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { CH, type IpBridge, type UploadProgress } from '../shared/ipc';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const bridge: IpBridge = {
  request: (method, path, body, query) => ipcRenderer.invoke(CH.request, method, path, body, query),
  health: () => ipcRenderer.invoke(CH.health),
  setup: (username, displayName, password) => ipcRenderer.invoke(CH.setup, username, displayName, password),
  login: (username, password) => ipcRenderer.invoke(CH.login, username, password),
  loginMfa: (code) => ipcRenderer.invoke(CH.loginMfa, code),
  logout: () => ipcRenderer.invoke(CH.logout),
  pageImage: (docId, page, dpi) => ipcRenderer.invoke(CH.pageImage, docId, page, dpi),
  chooseAndUploadFiles: (target) => ipcRenderer.invoke(CH.upload, target),
  // only File objects backed by a file on disk (a real drop) have a path; anything else resolves to ''
  uploadDroppedFiles: (target, files) =>
    ipcRenderer.invoke(
      CH.uploadPaths,
      target,
      Array.from(files, (f) => webUtils.getPathForFile(f)).filter((p) => p.length > 0),
    ),
  saveExport: (exportId, sha256, part, mastersSha256) =>
    ipcRenderer.invoke(CH.saveExport, exportId, sha256, part, mastersSha256),
  showSavedFile: (path) => ipcRenderer.invoke(CH.showSavedFile, path),
  copyText: (text) => ipcRenderer.invoke(CH.copyText, text),
  chooseTallyMasters: (companyId, previous) => ipcRenderer.invoke(CH.readTallyMasters, companyId, previous),
  saveUsersTemplate: (kind) => ipcRenderer.invoke(CH.saveUsersTemplate, kind),
  chooseUsersFile: () => ipcRenderer.invoke(CH.readUsersFile),
  appInfo: () => ipcRenderer.invoke(CH.appInfo),
  restartUpdated: (version) => ipcRenderer.invoke(CH.restartUpdated, version),
  onSessionExpired: (cb) => subscribe<string>(CH.sessionExpired, cb),
  onUploadProgress: (cb) => subscribe<UploadProgress>(CH.uploadProgress, cb),
};

contextBridge.exposeInMainWorld('ip', bridge);
