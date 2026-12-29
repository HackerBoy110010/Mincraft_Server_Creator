const test = require('node:test');
const assert = require('node:assert/strict');
const { BRIDGE_METHODS } = require('../electron/bridge-allowlist.cjs');

test('desktop IPC explicitly allows implemented settings, backup, version, Geyser and library routes', () => {
  const requiredMethods = [
    'server.backup',
    'settings.memory.set',
    'settings.zgc.set',
    'server.version.options',
    'server.version.update',
    'geyser.config.get',
    'geyser.config.update',
    'geyser.config.update_yaml',
    'library.update',
  ];
  for (const method of requiredMethods) {
    assert.equal(BRIDGE_METHODS.has(method), true, `${method} must be permitted by the desktop IPC allowlist`);
  }
});

test('desktop IPC allowlist remains explicit rather than permitting unknown or prefix-matched methods', () => {
  assert.equal(BRIDGE_METHODS.has('server.version.options.extra'), false);
  assert.equal(BRIDGE_METHODS.has('server.version.delete'), false);
  assert.equal(BRIDGE_METHODS.has('mcsc.update.unknown'), false);
});
