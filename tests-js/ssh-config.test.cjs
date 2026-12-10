const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { hostPatternMatches, readConfigOptions, resolveOpenSshProfile, tokenize } = require('../electron/ssh-config.cjs');
const { stableHostKey } = require('../electron/ssh-bridge.cjs');

function tempHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcsc-ssh-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ProgramData', 'ssh'), { recursive: true });
  return root;
}

function envFor(root) {
  return { ...process.env, USERPROFILE: root, HOME: root, ProgramData: path.join(root, 'ProgramData'), SSH_AUTH_SOCK: 'test-agent.sock' };
}

test('tokenizer preserves quoted paths and ignores comments', () => {
  assert.deepEqual(tokenize('IdentityFile "~/.ssh/key with spaces" # private key'), ['IdentityFile', '~/.ssh/key with spaces']);
  assert.deepEqual(tokenize('Host mc#prod # alias with hash'), ['Host', 'mc#prod']);
});

test('OpenSSH Host patterns and negations match aliases', () => {
  assert.equal(hostPatternMatches('mc-eu.example.net', '*.example.net'), true);
  assert.equal(hostPatternMatches('not.example.org', '*.example.net'), false);
});

test('resolves alias, HostName, custom port, included config, and identity file', (t) => {
  const root = tempHome(t);
  const config = path.join(root, '.ssh', 'config');
  const includeDirectory = path.join(root, '.ssh', 'conf.d');
  fs.mkdirSync(includeDirectory);
  const identity = path.join(root, '.ssh', 'id_mcsc');
  fs.writeFileSync(identity, 'fake-key');
  fs.writeFileSync(path.join(includeDirectory, 'mcsc.conf'), 'Host ubuntu-mc\n  HostName 203.0.113.42\n  Port 2224\n  IdentityFile ~/.ssh/id_mcsc\n');
  fs.writeFileSync(config, 'Include conf.d/*.conf\nHost *\n  ServerAliveInterval 15\n');
  const resolved = resolveOpenSshProfile({ host: 'ubuntu-mc', username: 'erik', port: 22 }, { env: envFor(root), platform: 'win32' });
  assert.equal(resolved.host, '203.0.113.42');
  assert.equal(resolved.port, 2224);
  assert.equal(resolved.username, 'erik');
  assert.equal(resolved.identityFile, identity);
  assert.equal(resolved.options.serveraliveinterval, '15');
});

test('resolves a conventional OpenSSH identity file when the host has no explicit IdentityFile', (t) => {
  const root = tempHome(t);
  const identity = path.join(root, '.ssh', 'id_ed25519');
  fs.writeFileSync(identity, 'fake-key');
  const resolved = resolveOpenSshProfile(
    { host: '192.0.2.42', username: 'erik', port: 22 },
    { env: envFor(root), platform: 'win32' },
  );
  assert.equal(resolved.identityFile, identity);
});

test('profile values override SSH config port while alias User stays overridable', (t) => {
  const root = tempHome(t);
  fs.writeFileSync(path.join(root, '.ssh', 'config'), 'Host mcsc\n  HostName server.example.net\n  User configured-user\n  Port 2224\n');
  const resolved = resolveOpenSshProfile({ host: 'mcsc', username: 'erik', port: 2200 }, { env: envFor(root), platform: 'win32' });
  assert.equal(resolved.host, 'server.example.net');
  assert.equal(resolved.port, 2200);
  assert.equal(resolved.username, 'erik');
});

test('unsupported ProxyCommand and ProxyJump fail closed', (t) => {
  const root = tempHome(t);
  fs.writeFileSync(path.join(root, '.ssh', 'config'), 'Host proxied\n  ProxyCommand nc %h %p\n');
  assert.throws(
    () => resolveOpenSshProfile({ host: 'proxied', username: 'erik', port: 22 }, { env: envFor(root), platform: 'win32' }),
    /ProxyCommand/,
  );
  fs.writeFileSync(path.join(root, '.ssh', 'config'), 'Host proxied\n  ProxyJump bastion\n');
  assert.throws(
    () => resolveOpenSshProfile({ host: 'proxied', username: 'erik', port: 22 }, { env: envFor(root), platform: 'win32' }),
    /ProxyJump/,
  );
});

test('known-host key identifier is stable and port-aware', () => {
  assert.equal(stableHostKey('Example.NET', 22), 'example.net:22');
  assert.notEqual(stableHostKey('example.net', 22), stableHostKey('example.net', 2222));
});
