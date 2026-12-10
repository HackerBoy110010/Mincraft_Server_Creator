const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopUpdater } = require('../electron/app-updater.cjs');

class FakeUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  checks = 0;
  downloads = 0;
  installs = [];
  nextCheck;
  nextDownload;

  async checkForUpdates() {
    this.checks += 1;
    return this.nextCheck ? this.nextCheck() : { isUpdateAvailable: false };
  }

  async downloadUpdate() {
    this.downloads += 1;
    return this.nextDownload ? this.nextDownload() : [];
  }

  quitAndInstall(...args) {
    this.installs.push(args);
  }
}

test('updates are disabled outside packaged Windows builds', async () => {
  const updater = new FakeUpdater();
  const desktop = createDesktopUpdater({ updater, platform: 'linux', isPackaged: true, version: '0.1.0' });
  assert.deepEqual(desktop.getState(), { status: 'unsupported', currentVersion: '0.1.0' });
  assert.deepEqual(await desktop.check(), desktop.getState());
  assert.equal(updater.checks, 0);

  const development = createDesktopUpdater({ updater, platform: 'win32', isPackaged: false, version: '0.1.0' });
  assert.equal(development.getState().status, 'development');
});

test('checks stable updates, downloads only after an explicit request, and installs after confirmation', async () => {
  const updater = new FakeUpdater();
  const events = [];
  const desktop = createDesktopUpdater({
    updater,
    platform: 'win32',
    isPackaged: true,
    version: '0.1.0',
    onState: (state) => events.push(state),
  });

  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowPrerelease, false);
  updater.nextCheck = async () => {
    updater.emit('checking-for-update');
    updater.emit('update-available', { version: '0.2.0', releaseName: 'MCSC 0.2.0' });
    return { isUpdateAvailable: true, updateInfo: { version: '0.2.0' } };
  };
  assert.equal((await desktop.check()).status, 'available');
  assert.equal(desktop.getState().version, '0.2.0');
  assert.ok(events.some((state) => state.status === 'available'));

  updater.nextDownload = async () => {
    updater.emit('download-progress', { percent: 32.5 });
    updater.emit('update-downloaded', { version: '0.2.0' });
    return ['installer.exe'];
  };
  const download = await desktop.download();
  assert.equal(download.ok, true);
  assert.equal(updater.downloads, 1);
  assert.equal(desktop.getState().status, 'downloaded');
  assert.deepEqual(desktop.install(), { ok: true, state: desktop.getState() });
  assert.deepEqual(updater.installs, [[false, true]]);
});

test('overlapping update checks share the active check instead of starting duplicate requests', async () => {
  const updater = new FakeUpdater();
  const desktop = createDesktopUpdater({ updater, platform: 'win32', isPackaged: true, version: '0.1.0' });
  let finishCheck;
  updater.nextCheck = () => new Promise((resolve) => { finishCheck = resolve; });

  const firstCheck = desktop.check();
  assert.equal(desktop.getState().status, 'checking');
  assert.equal((await desktop.check()).status, 'checking');
  assert.equal(updater.checks, 1);
  finishCheck({ isUpdateAvailable: false });
  assert.equal((await firstCheck).status, 'not-available');
});

test('update errors are surfaced and cannot be downloaded or installed', async () => {
  const updater = new FakeUpdater();
  const desktop = createDesktopUpdater({ updater, platform: 'win32', isPackaged: true, version: '0.1.0' });
  updater.nextCheck = async () => { throw new Error('GitHub unavailable'); };
  const result = await desktop.check();
  assert.equal(result.status, 'error');
  assert.equal(result.message, 'GitHub unavailable');
  assert.equal((await desktop.download()).ok, false);
  assert.equal(desktop.install().ok, false);
  assert.equal(updater.downloads, 0);
  assert.equal(updater.installs.length, 0);
});
