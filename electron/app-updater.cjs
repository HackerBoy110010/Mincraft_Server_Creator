const INITIAL_STATE = Object.freeze({ status: 'idle' });

function createDesktopUpdater({ updater, platform, isPackaged, version, onState = () => {} }) {
  let state = platform !== 'win32'
    ? { status: 'unsupported', currentVersion: version }
    : !isPackaged
      ? { status: 'development', currentVersion: version }
      : { ...INITIAL_STATE, currentVersion: version };
  const supported = platform === 'win32' && isPackaged;

  const publish = (next) => {
    state = { currentVersion: version, ...next };
    onState({ ...state });
    return { ...state };
  };

  if (supported) {
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowPrerelease = false;

    updater.on('checking-for-update', () => publish({ status: 'checking' }));
    updater.on('update-available', (info = {}) => publish({
      status: 'available',
      version: typeof info.version === 'string' ? info.version : '',
      releaseName: typeof info.releaseName === 'string' ? info.releaseName.slice(0, 160) : '',
    }));
    updater.on('update-not-available', (info = {}) => publish({
      status: 'not-available',
      version: typeof info.version === 'string' ? info.version : version,
    }));
    updater.on('download-progress', (progress = {}) => {
      const percent = Number(progress.percent);
      publish({
        status: 'downloading',
        version: state.version || '',
        percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
      });
    });
    updater.on('update-downloaded', (info = {}) => publish({
      status: 'downloaded',
      version: typeof info.version === 'string' ? info.version : state.version || '',
    }));
    updater.on('error', (error) => publish({
      status: 'error',
      message: error instanceof Error ? error.message.slice(0, 500) : 'Die Update-Prüfung ist fehlgeschlagen.',
    }));
  }

  async function check() {
    if (!supported) return { ...state };
    if (['checking', 'available', 'downloading', 'downloaded'].includes(state.status)) return { ...state };
    publish({ status: 'checking' });
    try {
      const result = await updater.checkForUpdates();
      if (state.status === 'checking' && result?.isUpdateAvailable === false) {
        publish({ status: 'not-available', version });
      } else if (state.status === 'checking' && result?.isUpdateAvailable === true) {
        const info = result.updateInfo || {};
        publish({
          status: 'available',
          version: typeof info.version === 'string' ? info.version : '',
          releaseName: typeof info.releaseName === 'string' ? info.releaseName.slice(0, 160) : '',
        });
      }
      return { ...state };
    } catch (error) {
      return publish({
        status: 'error',
        message: error instanceof Error ? error.message.slice(0, 500) : 'Die Update-Prüfung ist fehlgeschlagen.',
      });
    }
  }

  async function download() {
    if (!supported || state.status !== 'available') {
      return { ok: false, state: { ...state } };
    }
    publish({ status: 'downloading', version: state.version || '', percent: 0 });
    try {
      await updater.downloadUpdate();
      return { ok: true, state: { ...state } };
    } catch (error) {
      const next = publish({
        status: 'error',
        message: error instanceof Error ? error.message.slice(0, 500) : 'Das Update konnte nicht heruntergeladen werden.',
      });
      return { ok: false, state: next };
    }
  }

  function install() {
    if (!supported || state.status !== 'downloaded') {
      return { ok: false, state: { ...state } };
    }
    updater.quitAndInstall(false, true);
    return { ok: true, state: { ...state } };
  }

  return {
    getState: () => ({ ...state }),
    check,
    download,
    install,
    supported,
  };
}

module.exports = { createDesktopUpdater };
