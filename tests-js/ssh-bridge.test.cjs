const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { SshBridge, buildMCSCInfoCommand, buildMCSCInstallCommand } = require('../electron/ssh-bridge.cjs');

test('SSH agent errors fall through to a safe authentication failure without an uncaught main-process error', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcsc-ssh-connect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keyPath = path.join(root, 'id_ed25519');
  fs.writeFileSync(keyPath, 'test-only-key-bytes');

  const client = new EventEmitter();
  client.connect = () => {
    queueMicrotask(() => {
      const agentError = new Error('Failed to connect to agent');
      agentError.level = 'agent';
      client.emit('error', agentError);
      const authError = new Error('All configured authentication methods failed');
      authError.level = 'client-authentication';
      client.emit('error', authError);
      client.emit('error', new Error('Timed out while waiting for handshake'));
    });
    return client;
  };
  client.end = () => { client.ended = true; return client; };

  const bridge = new SshBridge({
    profile: {
      label: 'test', host: '192.0.2.9', username: 'erik', port: 22,
      serverPath: '/home/erik/server', mcscProfile: 'test-server',
      keySource: 'key-file', keyPath,
    },
    userDataPath: path.join(root, 'data'),
    parentWindow: null,
    createClient: () => client,
  });

  await assert.rejects(bridge.connect(), /SSH-Agent ist nicht erreichbar.*SSH-Schlüsselanmeldung fehlgeschlagen/);
  assert.equal(client.ended, true);
  assert.equal(client.listenerCount('error'), 1, 'keep the error listener installed to absorb later ssh2 errors');
});

test('SSH password authentication is memory-only and answers only a single password-style keyboard-interactive prompt', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcsc-ssh-password-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const password = 'local-only test password';
  const client = new EventEmitter();
  client.config = {};
  let connectOptions;
  let passwordAnswers;
  let otherAnswers;
  client.connect = (options) => {
    connectOptions = options;
    client.config.password = options.password;
    client.emit('keyboard-interactive', 'login', '', 'en', [{ prompt: 'Verification code:' }], (answers) => { otherAnswers = answers; });
    client.emit('keyboard-interactive', 'login', '', 'en', [{ prompt: 'Password:' }], (answers) => { passwordAnswers = answers; });
    client.emit('ready');
    return client;
  };
  client.exec = (_command, _options, callback) => callback(new Error('test finished after SSH authentication'));
  client.end = () => { client.ended = true; return client; };

  const bridge = new SshBridge({
    profile: {
      label: 'test', host: '192.0.2.10', username: 'erik', port: 22,
      serverPath: '/home/erik/server', mcscProfile: 'test-server', keySource: 'password',
    },
    userDataPath: path.join(root, 'data'),
    parentWindow: null,
    password,
    createClient: () => client,
  });

  await assert.rejects(bridge.connect(), /test finished after SSH authentication/);
  assert.equal(connectOptions.password, password);
  assert.equal(connectOptions.tryKeyboard, true);
  assert.deepEqual(otherAnswers, [], 'never send the login password to OTP or other prompts');
  assert.deepEqual(passwordAnswers, [password]);
  assert.equal(client.config.password, undefined, 'clear ssh2 client configuration after authentication');
  assert.equal(bridge.password, null, 'clear the bridge copy after authentication');
});

test('MCSC install discovery only reports the active CLI interpreter, version and venv capability', () => {
  const command = buildMCSCInfoCommand();
  assert.match(command, /command -v mcsc/);
  assert.match(command, /\.venvs\/mcsc-beta\/bin\/mcsc/);
  assert.match(command, /sys\.prefix != sys\.base_prefix/);
  assert.match(command, /MCSC_UPDATE_INFO:%s/);
  assert.doesNotMatch(command, /sudo/);
});

test('remote MCSC installation uses a valid wheel filename inside a private temporary directory and the existing venv', () => {
  const remotePath = '/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000/minecraft_server_creator-0.2.0-py3-none-any.whl';
  const command = buildMCSCInstallCommand(remotePath, '0.2.0');
  assert.match(command, /pip --isolated install --disable-pip-version-check --no-cache-dir --index-url https:\/\/pypi\.org\/simple --only-binary=:all: --upgrade/);
  assert.doesNotMatch(command, /--no-index|--no-deps|--force-reinstall/);
  assert.match(command, /sys\.prefix != sys\.base_prefix/);
  assert.ok(command.includes(`TEMP_WHEEL='${remotePath}'`));
  assert.ok(command.includes(`trap 'rm -rf -- "$TEMP_DIR"' EXIT HUP INT TERM`));
  assert.match(command, /MCSC_UPDATE_RESULT:%s/);
  assert.doesNotMatch(command, /sudo|curl|wget/);
  assert.throws(() => buildMCSCInstallCommand('/tmp/unsafe;touch-owned', '0.2.0'), /Updatepfad oder Wheel-Dateiname ist ungültig/);
  assert.throws(() => buildMCSCInstallCommand('/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000/minecraft_server_creator-0.2.0-py3-none-any.whl', '0.2.0;id'), /Zielversion ist ungültig/);
  assert.throws(() => buildMCSCInstallCommand('/tmp/mcsc-dashboard-update-123e4567-e89b-12d3-a456-426614174000/mcsc-dashboard-update.whl', '0.2.0'), /Updatepfad oder Wheel-Dateiname ist ungültig/);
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

test('bridge progress remains tied to its request until the matching response completes', async () => {
  const events = [];
  let requestLine = '';
  const bridge = Object.create(SshBridge.prototype);
  bridge.channel = {
    write(line, _encoding, callback) {
      requestLine = line;
      callback();
    },
  };
  bridge.closed = false;
  bridge.nextId = 0;
  bridge.pending = new Map();
  bridge.buffer = '';
  bridge.decoder = new StringDecoder('utf8');
  bridge.onEvent = (event) => events.push(event);

  const response = bridge.request('library.update', { confirmed: true });
  assert.deepEqual(JSON.parse(requestLine), { id: 1, method: 'library.update', params: { confirmed: true } });
  bridge.onStdout(Buffer.from(
    '{"event":"progress","id":1,"data":{"phase":"Mod-Update wird geprüft"}}\n'
      + '{"id":1,"ok":true,"result":{"updated":true}}\n',
  ));

  assert.deepEqual(await response, { updated: true });
  assert.deepEqual(events, [
    { event: 'progress', id: 1, data: { phase: 'Mod-Update wird geprüft' } },
    { event: 'request.complete', id: 1 },
  ]);
  assert.equal(bridge.pending.size, 0);
});

test('remote MCSC update uploads a canonical wheel filename into a private unique directory', async () => {
  const commands = [];
  let uploaded;
  const bridge = Object.create(SshBridge.prototype);
  bridge.execRemoteCommand = async (command, timeoutMs) => {
    commands.push({ command, timeoutMs });
    return command.includes('MCSC_UPDATE_RESULT:') ? 'MCSC_UPDATE_RESULT:0.2.8\n' : '';
  };
  bridge.uploadRemoteWheel = async (remotePath, wheelBytes) => {
    uploaded = { remotePath, wheelBytes };
  };

  const wheelBytes = Buffer.from('verified release wheel bytes');
  const result = await bridge.installMCSCWheel(wheelBytes, '0.2.8');
  const remoteDirectory = path.posix.dirname(uploaded.remotePath);
  const directoryPrefix = '/tmp/mcsc-dashboard-update-';
  assert.ok(remoteDirectory.startsWith(directoryPrefix));
  assert.match(remoteDirectory.slice(directoryPrefix.length), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(path.posix.basename(uploaded.remotePath), 'minecraft_server_creator-0.2.8-py3-none-any.whl');
  assert.deepEqual(uploaded.wheelBytes, wheelBytes);
  assert.equal(commands[0].command, `umask 077 && mkdir -m 700 -- '${remoteDirectory}'`);
  assert.equal(commands[0].timeoutMs, 10_000);
  assert.match(commands[1].command, /--index-url https:\/\/pypi\.org\/simple --only-binary=:all: --upgrade/);
  assert.doesNotMatch(commands[1].command, /--no-index|--no-deps|--force-reinstall|sudo/);
  assert.ok(commands[1].command.includes(`TEMP_WHEEL='${uploaded.remotePath}'`));
  assert.equal(commands[1].timeoutMs, 360_000);
  assert.deepEqual(result, { version: '0.2.8' });
});

test('intentional MCSC update disconnect notifies the dashboard that SSH must reconnect', () => {
  const events = [];
  const bridge = Object.create(SshBridge.prototype);
  bridge.closed = false;
  bridge.ready = true;
  bridge.pending = new Map();
  bridge.channel = { close() {} };
  bridge.client = { config: { password: 'secret', passphrase: 'secret' }, end() {} };
  bridge.passphrase = 'secret';
  bridge.password = 'secret';
  bridge.onEvent = (event) => events.push(event);
  const message = 'MCSC wurde aktualisiert. Verbinde das gespeicherte Serverprofil erneut.';

  bridge.close(true, message);

  assert.equal(bridge.ready, false);
  assert.equal(bridge.closed, true);
  assert.equal(bridge.client, null);
  assert.deepEqual(events, [{ event: 'connection.closed', message }]);
});

test('remote MCSC install info parser requires a valid version and capability flags', async () => {
  const bridge = Object.create(SshBridge.prototype);
  bridge.execRemoteCommand = async () => 'login banner\nMCSC_UPDATE_INFO:{"version":"0.1.0","venv":true,"pip_available":true}\n';
  assert.deepEqual(await bridge.getMCSCInstallInfo(), { version: '0.1.0', venv: true, pip_available: true });
  bridge.execRemoteCommand = async () => 'MCSC_UPDATE_INFO:{"version":"development","venv":true,"pip_available":true}\n';
  await assert.rejects(bridge.getMCSCInstallInfo(), /nicht sicher geprüft/);
});
