const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSshPasswordStore } = require('../electron/ssh-password-store.cjs');

const profile = { host: 'mc.example.net', username: 'erik', port: 2222 };

function encryptedMock(backend = 'gnome_libsecret') {
  const key = crypto.randomBytes(32);
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => backend,
    encryptStringAsync: async (plaintext) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decryptStringAsync: async (encrypted) => {
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return {
        result: Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8'),
        shouldReEncrypt: false,
      };
    },
  };
}

test('SSH password is OS-encrypted before it is written, bound to its profile and removable', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcsc-password-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'ssh-password.safe');
  const store = createSshPasswordStore({ safeStorage: encryptedMock(), filePath: file, platform: process.platform });
  const password = 'private-test-password-42';

  assert.deepEqual(await store.status(profile), { available: true, saved: false });
  await store.save(profile, password);
  const contents = await fs.readFile(file, 'utf8');
  assert.equal(contents.includes(password), false);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await store.status(profile), { available: true, saved: true });
  assert.equal(await store.get(profile), password);
  assert.equal(await store.get({ ...profile, host: 'other.example.net' }), null);
  assert.deepEqual(await store.forget(), { ok: true });
  assert.equal(await store.get(profile), null);
});

test('Linux basic_text and unknown backends are never treated as secure storage', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcsc-password-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const backend of ['basic_text', 'unknown']) {
    const file = path.join(root, `${backend}.safe`);
    const store = createSshPasswordStore({ safeStorage: encryptedMock(backend), filePath: file, platform: 'linux' });
    const status = await store.status(profile);
    assert.equal(status.available, false);
    assert.match(status.message, /Klartext- und In-Memory-Verschlüsselung werden nicht verwendet/);
    await assert.rejects(store.save(profile, 'private-test-password'), /Sicheres Passwortspeichern ist nicht verfügbar/);
    await assert.rejects(fs.access(file));
  }
});

test('an OS encryption failure leaves no plaintext or fallback credential file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcsc-password-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'ssh-password.safe');
  const safeStorage = encryptedMock();
  safeStorage.encryptStringAsync = async () => { throw new Error('mock failure'); };
  const store = createSshPasswordStore({ safeStorage, filePath: file, platform: 'win32' });
  await assert.rejects(store.save(profile, 'private-test-password'), /nicht mit dem Betriebssystem-Schlüsselbund verschlüsselt/);
  await assert.rejects(fs.access(file));
});
