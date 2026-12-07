/**
 * Main process: a single hardened window, all network access, and the session token (memory only).
 * No telemetry, no crash reporter, no auto-updater: updates are installed by the server-side agent.
 */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeTheme, session } from 'electron';
import { ApiBaseError, resolveApiBase } from '../shared/api-base';
import { CH } from '../shared/ipc';
import { ApiClient } from './api-client';
import { registerIpc } from './ipc';

const isDev = !app.isPackaged;

// A packaged build must not be debuggable from the command line (CDP could drive window.ip as the user).
if (!isDev && ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk'].some((s) => app.commandLine.hasSwitch(s))) {
  app.exit(1);
}
const rendererFile = resolve(join(__dirname, '../renderer/index.html'));
const rendererFileUrl = pathToFileURL(rendererFile).toString();

/** Dev server URL from electron-vite (development only, loopback only). */
function devServerUrl(): string | null {
  const raw = process.env.ELECTRON_RENDERER_URL;
  if (!isDev || !raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') ? u.origin : null;
  } catch {
    return null;
  }
}
const devUrl = devServerUrl();

function isTrustedUrl(url: string): boolean {
  if (devUrl) return url === devUrl || url.startsWith(`${devUrl}/`);
  // the page is a single file; hash/query are not used for routing
  return url.split('#')[0] === rendererFileUrl;
}

let apiBase: string;
try {
  apiBase = resolveApiBase(process.env.IP_API_URL);
} catch (e) {
  const msg = e instanceof ApiBaseError ? e.message : 'Invalid IP_API_URL.';
  app.whenReady().then(() => {
    dialog.showErrorBox('Invoice Parser', msg);
    app.exit(1);
  });
  apiBase = '';
}

let mainWindow: BrowserWindow | null = null;

const api = new ApiClient(apiBase, `desktop/${app.getVersion()}`, (reason) => {
  mainWindow?.webContents.send(CH.sessionExpired, reason);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

// Defence in depth for every web contents that could ever be created.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-redirect', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_req, callback) => callback({}));
  // The renderer makes no network requests: only its own files (or the dev server), data: and blob: URLs load.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const u = details.url;
    const allowed =
      u.startsWith('data:') ||
      u.startsWith('blob:') ||
      u.startsWith('devtools://') ||
      (devUrl
        ? u === devUrl || u.startsWith(`${devUrl}/`) || u.startsWith(devUrl.replace('http:', 'ws:'))
        : u.startsWith('file://') && decodeURIComponent(new URL(u).pathname).includes('/renderer/'));
    callback({ cancel: !allowed });
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    title: 'Invoice Parser',
    // matches the page background of the theme the window opens in, so there is no flash before it paints
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0c17' : '#f4f5fb',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      safeDialogs: true,
      devTools: isDev,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  if (devUrl) void mainWindow.loadURL(devUrl);
  else void mainWindow.loadFile(rendererFile);
}

app.whenReady().then(() => {
  if (!apiBase) return;
  if (!isDev) Menu.setApplicationMenu(null);
  hardenSession();
  registerIpc({ api, getWindow: () => mainWindow, isTrustedUrl });
  createWindow();
});

app.on('window-all-closed', () => {
  // best effort sign-out so the server session does not linger until its idle timeout
  void api.logout().finally(() => app.quit());
});

app.on('before-quit', () => api.clear());
