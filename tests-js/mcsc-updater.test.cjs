const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyRemoteMCSCUpdate,
  checkRemoteMCSCUpdate,
  compareVersions,
  parseVersion,
  readGithubUrl,
} = require('../electron/mcsc-updater.cjs');

const currentInfo = { version: '0.1.0', venv: true, pip_available: true };

function release(tag = 'v0.2.0') {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { name: 'mcsc-release-manifest.json' },
      { name: `minecraft_server_creator-${tag.slice(1)}-py3-none-any.whl` },
    ],
  };
}

function stubFetch(t, routes) {
  const original = global.fetch;
  global.fetch = async (rawUrl) => {
    const url = String(rawUrl);
    const route = routes.find((item) => item.match(url));
    if (!route) throw new Error(`Unexpected URL ${url}`);
    return route.respond(url);
  };
  t.after(() => { global.fetch = original; });
}

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

function manifestFor(version, wheelBytes) {
  return JSON.stringify({
    schema_version: 1,
    project: 'minecraft-server-creator',
    version,
    wheel: `minecraft_server_creator-${version}-py3-none-any.whl`,
    sha256: crypto.createHash('sha256').update(wheelBytes).digest('hex'),
  });
}

test('semantic version parsing and comparisons reject malformed values', () => {
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0', '0.3.0'), -1);
  assert.equal(parseVersion('main'), null);
  assert.throws(() => compareVersions('1.0', '1.0.0'), /X\.Y\.Z/);
});

test('rejects non-HTTPS and non-GitHub update sources before making a request', async () => {
  await assert.rejects(readGithubUrl('http://github.com/HackerBoy110010/Mincraft_Server_Creator/releases/download/v0.2.0/file.whl', { maxBytes: 100 }), /HTTPS/);
  await assert.rejects(readGithubUrl('https://example.com/file.whl', { maxBytes: 100 }), /HTTPS von GitHub/);
});

test('server update check reports no release without modifying the remote environment', async (t) => {
  stubFetch(t, [{
    match: (url) => url.includes('/releases/latest'),
    respond: () => response('', 404),
  }]);
  const bridge = { getMCSCInstallInfo: async () => currentInfo };
  const result = await checkRemoteMCSCUpdate(bridge);
  assert.equal(result.status, 'no-release');
  assert.equal(result.current_version, '0.1.0');
  assert.equal(result.update_available, false);
});

test('server update check marks an available release but refuses a global Python install', async (t) => {
  const wheel = Buffer.from('signed-by-hash-wheel');
  stubFetch(t, [
    { match: (url) => url.includes('/releases/latest'), respond: () => response(JSON.stringify(release())) },
    { match: (url) => url.endsWith('/mcsc-release-manifest.json'), respond: () => response(manifestFor('0.2.0', wheel)) },
  ]);
  const bridge = { getMCSCInstallInfo: async () => ({ ...currentInfo, venv: false }) };
  const result = await checkRemoteMCSCUpdate(bridge);
  assert.equal(result.status, 'unsupported');
  assert.equal(result.update_available, true);
  assert.equal(result.install_supported, false);
  assert.match(result.reason, /globale Installation/);
});

test('remote server update verifies release manifest and wheel hash before installation', async (t) => {
  const wheel = Buffer.from('verified-wheel-content');
  stubFetch(t, [
    { match: (url) => url.includes('/releases/latest'), respond: () => response(JSON.stringify(release())) },
    { match: (url) => url.endsWith('/mcsc-release-manifest.json'), respond: () => response(manifestFor('0.2.0', wheel)) },
    { match: (url) => url.endsWith('minecraft_server_creator-0.2.0-py3-none-any.whl'), respond: () => response(wheel) },
  ]);
  const installations = [];
  const bridge = {
    getMCSCInstallInfo: async () => currentInfo,
    installMCSCWheel: async (bytes, version) => {
      installations.push({ bytes, version });
      return { version };
    },
  };
  const result = await applyRemoteMCSCUpdate(bridge, { version: '0.2.0', confirmed: true });
  assert.equal(result.updated, true);
  assert.equal(result.previous_version, '0.1.0');
  assert.equal(result.current_version, '0.2.0');
  assert.equal(installations.length, 1);
  assert.deepEqual(installations[0].bytes, wheel);
});

test('remote update aborts on checksum mismatch or missing explicit confirmation', async (t) => {
  const wheel = Buffer.from('unexpected-wheel');
  stubFetch(t, [
    { match: (url) => url.includes('/releases/latest'), respond: () => response(JSON.stringify(release())) },
    { match: (url) => url.endsWith('/mcsc-release-manifest.json'), respond: () => response(manifestFor('0.2.0', Buffer.from('expected-wheel'))) },
    { match: (url) => url.endsWith('minecraft_server_creator-0.2.0-py3-none-any.whl'), respond: () => response(wheel) },
  ]);
  let installs = 0;
  const bridge = {
    getMCSCInstallInfo: async () => currentInfo,
    installMCSCWheel: async () => { installs += 1; return { version: '0.2.0' }; },
  };
  await assert.rejects(applyRemoteMCSCUpdate(bridge, { version: '0.2.0', confirmed: false }), /ausdrückliche Bestätigung/);
  await assert.rejects(applyRemoteMCSCUpdate(bridge, { version: '0.2.0', confirmed: true }), /SHA-256/);
  assert.equal(installs, 0);
});
