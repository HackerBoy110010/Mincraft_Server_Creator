const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSshCredentials } = require('../electron/ssh-auth.cjs');

test('SSH password credentials are accepted only for password profiles and are not mixed with key passphrases', () => {
  assert.deepEqual(validateSshCredentials({ password: 'session-only-test' }, 'password'), {
    password: 'session-only-test',
    keyPassphrase: undefined,
  });
  assert.deepEqual(validateSshCredentials({ keyPassphrase: 'session-only-test' }, 'key-file'), {
    password: undefined,
    keyPassphrase: 'session-only-test',
  });
  assert.throws(() => validateSshCredentials(undefined, 'password'), /SSH-Anmeldepasswort/);
  assert.deepEqual(validateSshCredentials(undefined, 'password', { allowMissingPassword: true }), {
    password: undefined,
    keyPassphrase: undefined,
  });
  assert.throws(() => validateSshCredentials({ password: 'session-only-test' }, 'system-agent'), /nur mit der Passwort-Anmeldemethode/);
  assert.throws(() => validateSshCredentials({ password: 'x', keyPassphrase: 'y' }, 'password'), /nicht beides/);
  assert.throws(() => validateSshCredentials({ password: 'x', token: 'y' }, 'password'), /unbekanntes Feld/);
  assert.throws(() => validateSshCredentials({ password: 'x'.repeat(4097) }, 'password'), /zu lang/);
});
