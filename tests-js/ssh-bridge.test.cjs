const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const { SshBridge, buildMCSCInfoCommand, buildMCSCInstallCommand } = require('../electron/ssh-bridge.cjs');

test('MCSC install discovery only reports the active CLI interpreter, version and venv capability', () => {
  const command = buildMCSCInfoCommand();
  assert.match(command, /command -v mcsc/);
  assert.match(command, /\.venvs\/mcsc-beta\/bin\/mcsc/);
  assert.match(command, /sys\.prefix != sys\.base_prefix/);
  assert.match(command, /MCSC_UPDATE_INFO:%s/);
  assert.doesNotMatch(command, /sudo/);
});

test('remote MCSC installation uses only a validated temporary wheel and the existing venv', () => {
  const command = buildMCSCInstallCommand(
    '/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000.whl',
    '0.2.0',
  );
  assert.match(command, /--no-index --no-deps --upgrade --force-reinstall/);
  assert.match(command, /sys\.prefix != sys\.base_prefix/);
  assert.match(command, /trap 'rm -f -- \"\$TEMP_WHEEL\"'/);
  assert.match(command, /MCSC_UPDATE_RESULT:%s/);
  assert.doesNotMatch(command, /sudo|curl|wget/);
  assert.throws(() => buildMCSCInstallCommand('/tmp/unsafe;touch-owned', '0.2.0'), /Updatepfad ist ungültig/);
  assert.throws(() => buildMCSCInstallCommand('/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000.whl', '0.2.0;id'), /Zielversion ist ungültig/);
});

test('remote MCSC wheel upload streams bounded chunks with progress and private exclusive creation', async () => {
  const sftp = new EventEmitter();
  const writtenChunks = [];
  let createPath;
  let createOptions;
  let sftpClosed = false;
  sftp.createWriteStream = (remotePath, options) => {
    createPath = remotePath;
    createOptions = options;
    return new Writable({
      write(chunk, _encoding, callback) {
        writtenChunks.push(Buffer.from(chunk));
        callback();
      },
    });
  };
  sftp.end = () => { sftpClosed = true; };
  const bridge = Object.create(SshBridge.prototype);
  bridge.client = { sftp: (callback) => callback(null, sftp) };
  bridge.closed = false;

  const bytes = Buffer.alloc(64 * 1024 * 2 + 13, 0x6d);
  const progress = [];
  const remotePath = '/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000.whl';
  await bridge.uploadRemoteWheel(remotePath, bytes, (event) => progress.push(event));

  assert.equal(createPath, remotePath);
  assert.deepEqual(createOptions, { flags: 'wx', mode: 0o600 });
  assert.deepEqual(writtenChunks.map((chunk) => chunk.length), [64 * 1024, 64 * 1024, 13]);
  assert.deepEqual(Buffer.concat(writtenChunks), bytes);
  assert.deepEqual(progress.map(({ received, total }) => [received, total]), [
    [64 * 1024, bytes.length],
    [64 * 1024 * 2, bytes.length],
    [bytes.length, bytes.length],
  ]);
  assert.equal(sftpClosed, true);
});

test('remote MCSC install info parser requires a valid version and capability flags', async () => {
  const bridge = Object.create(SshBridge.prototype);
  bridge.execRemoteCommand = async () => 'login banner\nMCSC_UPDATE_INFO:{"version":"0.1.0","venv":true,"pip_available":true}\n';
  assert.deepEqual(await bridge.getMCSCInstallInfo(), { version: '0.1.0', venv: true, pip_available: true });
  bridge.execRemoteCommand = async () => 'MCSC_UPDATE_INFO:{"version":"development","venv":true,"pip_available":true}\n';
  await assert.rejects(bridge.getMCSCInstallInfo(), /nicht sicher geprüft/);
});
