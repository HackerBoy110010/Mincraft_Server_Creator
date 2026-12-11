const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('node:fs');
const path = require('node:path');
const { createDesktopUpdater } = require('./app-updater.cjs');
const { applyRemoteMCSCUpdate, checkRemoteMCSCUpdate } = require('./mcsc-updater.cjs');
const { LocalDownloadStore } = require('./download-store.cjs');
const { validateSshCredentials } = require('./ssh-auth.cjs');
const { SshBridge } = require('./ssh-bridge.cjs');

const APP_NAME = 'MCSC Dashboard';
const PROFILE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const USERNAME = /^[a-zA-Z0-9._-]{1,32}$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,64}$/;
const HOST = /^(?:[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]{0,251}[a-zA-Z0-9_])?|\[[0-9a-fA-F:.]+\])$/;
const BRIDGE_METHODS = new Set([
  'bridge.hello', 'profiles.list', 'dashboard.snapshot', 'server.logs', 'server.start', 'server.stop',
  'server.restart', 'server.autostart', 'eula.accept', 'settings.get', 'settings.update', 'rcon.enable', 'players.list',
  'players.permissions', 'players.permission_action', 'library.search', 'library.install', 'library.installed',
  'files.list', 'files.trash.list', 'files.read', 'files.write', 'files.mkdir', 'files.rename', 'files.delete', 'files.restore',
  'files.upload.begin', 'files.upload.chunk', 'files.upload.finish', 'files.upload.cancel',
  'files.download.begin', 'files.download.chunk', 'files.download.finish',
]);

let mainWindow;
let activeBridge = null;
let activeProfile = null;
let desktopUpdater = null;
const downloadStore = new LocalDownloadStore();

function profileFile() {
  return path.join(app.getPath('userData'), 'connection-profile.json');
}

function validateProfile(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Das Verbindungsprofil ist ungültig.');
  }
  const label = typeof candidate.label === 'string' ? candidate.label.trim() : '';
  const host = typeof candidate.host === 'string' ? candidate.host.trim() : '';
  const username = typeof candidate.username === 'string' ? candidate.username.trim() : '';
  const mcscProfile = typeof candidate.mcscProfile === 'string' ? candidate.mcscProfile.trim() : '';
  const serverPath = typeof candidate.serverPath === 'string' ? candidate.serverPath.trim() : '';
  const port = Number(candidate.port);
  const keySource = candidate.keySource;
  const keyPath = typeof candidate.keyPath === 'string' ? candidate.keyPath.trim() : '';

  if (!LABEL.test(label)) throw new Error('Der Anzeigename darf 1–64 sichtbare Zeichen enthalten.');
  if (!HOST.test(host)) throw new Error('Host oder IP-Adresse ist ungültig. Verwende einen Hostnamen oder eine IP-Adresse.');
  if (!USERNAME.test(username)) throw new Error('Der SSH-Benutzername ist ungültig.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Der SSH-Port muss zwischen 1 und 65535 liegen.');
  if (!PROFILE_SLUG.test(mcscProfile)) throw new Error('Das MCSC-Profil muss ein gültiger Slug wie eriks-server sein.');
  if (!serverPath.startsWith('/') || serverPath.length > 1024 || serverPath.split('/').includes('..') || /[\u0000-\u001f\u007f]/.test(serverPath)) {
    throw new Error('Der Serverpfad muss absolut sein und darf keine Steuerzeichen oder .. enthalten.');
  }
  if (!['system-agent', 'key-file', 'password'].includes(keySource)) throw new Error('Die SSH-Anmeldemethode ist ungültig.');
  if (keySource === 'key-file') {
    if (!path.isAbsolute(keyPath)) throw new Error('Wähle eine absolute lokale Schlüsseldatei aus.');
    let info;
    try { info = fs.statSync(keyPath); } catch { throw new Error('Die ausgewählte lokale Schlüsseldatei wurde nicht gefunden.'); }
    if (!info.isFile()) throw new Error('Die ausgewählte Schlüsseldatei ist keine reguläre Datei.');
  }

  return {
    label,
    host,
    username,
    port,
    serverPath,
    mcscProfile,
    keySource,
    ...(keySource === 'key-file' ? { keyPath } : {}),
  };
}

function readConnection() {
  try {
    const text = fs.readFileSync(profileFile(), 'utf8');
    return validateProfile(JSON.parse(text));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return null;
  }
}

function saveConnection(candidate) {
  const profile = validateProfile(candidate);
  const file = profileFile();
  const temp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(temp, `${JSON.stringify(profile, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, file);
  return { ok: true };
}

async function beginLocalDownload(fileName, size, sha256) {
  return downloadStore.begin(fileName, size, sha256, async (basename) => {
    const result = await dialog.showSaveDialog(mainWindow, { title: 'Serverdatei lokal speichern', defaultPath: basename });
    return result.canceled ? null : result.filePath;
  });
}

async function connectToServer(candidate, credentials) {
  let profile;
  let secrets;
  try {
    // validateProfile returns an allowlisted profile; credentials remain separate and are never written to disk.
    profile = validateProfile(candidate);
    secrets = validateSshCredentials(credentials, profile.keySource);
    saveConnection(profile);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Verbindungsprofil ist ungültig.' };
  }

  if (activeBridge) {
    activeBridge.close();
    activeBridge = null;
    activeProfile = null;
  }
  const bridge = new SshBridge({
    profile,
    userDataPath: app.getPath('userData'),
    parentWindow: mainWindow,
    passphrase: secrets.keyPassphrase,
    password: secrets.password,
    onEvent: (event) => mainWindow?.webContents.send('mcsc:bridge:event', event),
  });
  try {
    const hello = await bridge.connect();
    const response = await bridge.request('profiles.list', {});
    const profiles = Array.isArray(response?.profiles) ? response.profiles : [];
    const selected = profiles.find((item) => item && item.slug === profile.mcscProfile);
    if (!selected) {
      throw new Error(`Das MCSC-Profil „${profile.mcscProfile}“ wurde auf Ubuntu nicht gefunden.`);
    }
    const remotePath = path.posix.normalize(String(selected.server_dir || ''));
    const expectedPath = path.posix.normalize(profile.serverPath);
    if (!remotePath || remotePath !== expectedPath) {
      throw new Error(`Der gespeicherte MCSC-Ordner stimmt nicht mit dem Verbindungsprofil überein.\nEingegeben: ${expectedPath}\nAuf Ubuntu: ${remotePath || '(kein Pfad zurückgegeben)'}`);
    }
    activeBridge = bridge;
    activeProfile = profile;
    return { ok: true, hello, profile: selected };
  } catch (error) {
    bridge.close();
    return { ok: false, error: error instanceof Error ? error.message : 'SSH-Verbindung fehlgeschlagen.' };
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 940,
    minHeight: 680,
    title: APP_NAME,
    backgroundColor: '#f4f4f4',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.MCSC_DEV_SERVER_URL;
    const isDevOrigin = devUrl && url.startsWith(devUrl);
    const isAppFile = url.startsWith('file://') && url.includes('/dist/index.html');
    if (!isDevOrigin && !isAppFile) event.preventDefault();
  });

  if (process.env.MCSC_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.MCSC_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
  app.setAppUserModelId('de.hackerboy110010.mcsc.dashboard');
  desktopUpdater = createDesktopUpdater({
    updater: autoUpdater,
    platform: process.platform,
    isPackaged: app.isPackaged,
    version: app.getVersion(),
    onState: (state) => mainWindow?.webContents.send('mcsc:app:update:event', state),
  });
  ipcMain.handle('mcsc:connection:get', () => readConnection());
  ipcMain.handle('mcsc:connection:save', (_event, profile) => {
    try {
      const result = saveConnection(profile);
      if (activeProfile && JSON.stringify(activeProfile) !== JSON.stringify(validateProfile(profile))) {
        activeBridge?.close();
        activeBridge = null;
        activeProfile = null;
      }
      return result;
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'Profil konnte nicht gespeichert werden.' }; }
  });
  ipcMain.handle('mcsc:connection:connect', (_event, profile, credentials) => connectToServer(profile, credentials));
  ipcMain.handle('mcsc:bridge:request', async (_event, method, params = {}) => {
    if (!activeBridge) throw new Error('Es besteht keine SSH-Verbindung. Verbinde zuerst das gespeicherte Serverprofil.');
    if (!activeProfile) throw new Error('Das verbundene lokale Profil fehlt.');
    const bridge = activeBridge;
    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    if (method === 'mcsc.update.check') return checkRemoteMCSCUpdate(bridge);
    if (method === 'mcsc.update.apply') {
      const result = await applyRemoteMCSCUpdate(bridge, {
        version: safeParams.version,
        confirmed: safeParams.confirmed,
      }, (data) => mainWindow?.webContents.send('mcsc:bridge:event', { event: 'progress', id: 'mcsc-update', data }));
      if (result.updated === true) {
        activeBridge = null;
        activeProfile = null;
        bridge.close();
      }
      return result;
    }
    if (!BRIDGE_METHODS.has(method)) throw new Error('Diese Dashboard-Funktion ist nicht freigegeben.');
    const timeoutMs = method === 'library.install' ? 300_000 : 30_000;
    return bridge.request(method, { ...safeParams, profile: activeProfile.mcscProfile }, { timeoutMs });
  });
  ipcMain.handle('mcsc:app:update:version', () => app.getVersion());
  ipcMain.handle('mcsc:app:update:state', () => desktopUpdater?.getState() || { status: 'unsupported', currentVersion: app.getVersion() });
  ipcMain.handle('mcsc:app:update:check', () => desktopUpdater?.check() || { status: 'unsupported', currentVersion: app.getVersion() });
  ipcMain.handle('mcsc:app:update:download', () => desktopUpdater?.download() || { ok: false, state: { status: 'unsupported' } });
  ipcMain.handle('mcsc:app:update:install', () => desktopUpdater?.install() || { ok: false, state: { status: 'unsupported' } });
  ipcMain.handle('mcsc:connection:disconnect', () => {
    if (activeBridge) activeBridge.close();
    activeBridge = null;
    activeProfile = null;
    return { ok: true };
  });
  ipcMain.handle('mcsc:download:begin', (_event, fileName, size, sha256) => beginLocalDownload(fileName, size, sha256));
  ipcMain.handle('mcsc:download:chunk', (_event, transferId, offset, data) => downloadStore.write(transferId, offset, data));
  ipcMain.handle('mcsc:download:finish', (_event, transferId, sha256) => downloadStore.finish(transferId, sha256));
  ipcMain.handle('mcsc:download:cancel', (_event, transferId) => downloadStore.cancel(transferId));
  ipcMain.handle('mcsc:key:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Lokalen SSH-Schlüssel auswählen',
      properties: ['openFile'],
      filters: [{ name: 'SSH-Schlüssel', extensions: ['*'] }],
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
  createWindow();
  if (desktopUpdater.supported) setTimeout(() => void desktopUpdater.check(), 8_000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (activeBridge) activeBridge.close();
  activeBridge = null;
  activeProfile = null;
  downloadStore.close();
});

app.on('window-all-closed', () => {
  if (activeBridge) activeBridge.close();
  activeBridge = null;
  if (process.platform !== 'darwin') app.quit();
});
