const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('node:fs');
const path = require('node:path');
const { createDesktopUpdater } = require('./app-updater.cjs');
const { applyRemoteMCSCUpdate, checkRemoteMCSCUpdate } = require('./mcsc-updater.cjs');
const { LocalDownloadStore } = require('./download-store.cjs');
const { validateSshCredentials } = require('./ssh-auth.cjs');
const { createSshPasswordStore } = require('./ssh-password-store.cjs');
const { SshBridge } = require('./ssh-bridge.cjs');
const { BRIDGE_METHODS } = require('./bridge-allowlist.cjs');

const APP_NAME = 'MCSC Dashboard';
const PROFILE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const USERNAME = /^[a-zA-Z0-9._-]{1,32}$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,64}$/;
const HOST = /^(?:[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]{0,251}[a-zA-Z0-9_])?|\[[0-9a-fA-F:.]+\])$/;
const LONG_RUNNING_BRIDGE_METHODS = new Set(['library.install', 'library.update', 'server.backup', 'server.version.update']);

let mainWindow;
let activeBridge = null;
let activeProfile = null;
let desktopUpdater = null;
let sshPasswordStore = null;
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

function validatePasswordIdentity(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Das SSH-Profil für den Passwortspeicher ist ungültig.');
  }
  const host = typeof candidate.host === 'string' ? candidate.host.trim() : '';
  const username = typeof candidate.username === 'string' ? candidate.username.trim() : '';
  const port = Number(candidate.port);
  if (!HOST.test(host) || !USERNAME.test(username) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Gib einen gültigen SSH-Host, Benutzernamen und Port ein, bevor der Passwortspeicher geprüft wird.');
  }
  return { host, username, port };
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

async function connectToServer(candidate, credentials, options = {}) {
  let profile;
  let secrets;
  let rememberPassword = false;
  try {
    // validateProfile returns an allowlisted profile; passwords remain separate from the saved connection profile.
    profile = validateProfile(candidate);
    if (!options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some((key) => key !== 'rememberPassword')
      || (options.rememberPassword !== undefined && typeof options.rememberPassword !== 'boolean')) {
      throw new Error('Die Option zum sicheren Merken des SSH-Passworts ist ungültig.');
    }
    rememberPassword = options.rememberPassword === true;
    if (rememberPassword && profile.keySource !== 'password') {
      throw new Error('Nur SSH-Passwörter können im Betriebssystem-Schlüsselbund gespeichert werden.');
    }
    secrets = validateSshCredentials(credentials, profile.keySource, { allowMissingPassword: true });
    if (profile.keySource === 'password' && secrets.password === undefined) {
      const remembered = await sshPasswordStore?.get(profile);
      if (typeof remembered !== 'string' || remembered.length === 0) {
        throw new Error('Gib das SSH-Anmeldepasswort ein oder speichere es nach einer erfolgreichen Anmeldung sicher auf diesem Gerät.');
      }
      secrets = { ...secrets, password: remembered };
    }
    if (rememberPassword && (!sshPasswordStore || !await sshPasswordStore.isEncryptionAvailable())) {
      throw new Error('Das Passwort kann auf diesem Gerät nicht sicher gespeichert werden. Verwende einen unterstützten Betriebssystem-Schlüsselbund oder verbinde ohne Speicheroption.');
    }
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
    let credentialWarning;
    if (rememberPassword) {
      try { await sshPasswordStore.save(profile, secrets.password); }
      catch (error) {
        credentialWarning = error instanceof Error
          ? error.message
          : 'Das SSH-Passwort konnte nicht sicher gespeichert werden.';
      }
    }
    return { ok: true, hello, profile: selected, ...(credentialWarning ? { credentialWarning } : {}) };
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
  sshPasswordStore = createSshPasswordStore({
    safeStorage,
    platform: process.platform,
    filePath: () => path.join(app.getPath('userData'), 'ssh-password.safe'),
  });
  desktopUpdater = createDesktopUpdater({
    updater: autoUpdater,
    platform: process.platform,
    isPackaged: app.isPackaged,
    version: app.getVersion(),
    onState: (state) => mainWindow?.webContents.send('mcsc:app:update:event', state),
  });
  ipcMain.handle('mcsc:connection:get', () => readConnection());
  ipcMain.handle('mcsc:connection:password-status', async (_event, candidate) => {
    try {
      const identity = validatePasswordIdentity(candidate);
      return await sshPasswordStore.status(identity);
    } catch (error) {
      return {
        available: false,
        saved: false,
        message: error instanceof Error ? error.message : 'Das SSH-Profil ist für den Passwortspeicher ungültig.',
      };
    }
  });
  ipcMain.handle('mcsc:connection:password-forget', async () => {
    try { return await sshPasswordStore.forget(); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'Passwort konnte nicht entfernt werden.' }; }
  });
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
  ipcMain.handle('mcsc:connection:connect', (_event, profile, credentials, options) => connectToServer(profile, credentials, options));
  ipcMain.handle('mcsc:bridge:request', async (_event, method, params = {}) => {
    if (!activeBridge) throw new Error('Es besteht keine SSH-Verbindung. Verbinde zuerst das gespeicherte Serverprofil.');
    if (!activeProfile) throw new Error('Das verbundene lokale Profil fehlt.');
    const bridge = activeBridge;
    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    if (method === 'mcsc.update.check') return checkRemoteMCSCUpdate(bridge);
    if (method === 'mcsc.update.apply') {
      try {
        const result = await applyRemoteMCSCUpdate(bridge, {
          version: safeParams.version,
          confirmed: safeParams.confirmed,
        }, (data) => mainWindow?.webContents.send('mcsc:bridge:event', { event: 'progress', id: 'mcsc-update', data }));
        if (result.updated === true) {
          activeBridge = null;
          activeProfile = null;
          bridge.close(true, 'MCSC wurde aktualisiert. Verbinde das gespeicherte Serverprofil erneut, damit die neue CLI-Version geladen wird.');
        }
        return result;
      } finally {
        mainWindow?.webContents.send('mcsc:bridge:event', { event: 'request.complete', id: 'mcsc-update' });
      }
    }
    if (!BRIDGE_METHODS.has(method)) throw new Error('Diese Dashboard-Funktion ist nicht freigegeben.');
    const timeoutMs = LONG_RUNNING_BRIDGE_METHODS.has(method) ? 600_000 : 30_000;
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
