const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const TRUSTED_LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);
const MAX_PASSWORD_LENGTH = 4096;

function normalizeIdentity(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Das SSH-Profil für den Passwortspeicher ist ungültig.');
  }
  const host = typeof profile.host === 'string' ? profile.host.trim() : '';
  const username = typeof profile.username === 'string' ? profile.username.trim() : '';
  const port = Number(profile.port);
  if (!host || host.length > 253 || !username || username.length > 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Host, Benutzername oder SSH-Port für den Passwortspeicher sind ungültig.');
  }
  return { host, username, port };
}

function createSshPasswordStore({ safeStorage, filePath, platform = process.platform }) {
  const resolveFilePath = typeof filePath === 'function' ? filePath : () => filePath;

  function getUnavailableReason() {
    return platform === 'linux'
      ? 'Sicheres Passwortspeichern ist nicht verfügbar. Aktiviere einen unterstützten System-Schlüsselbund (GNOME Keyring/libsecret oder KWallet); Klartext- und In-Memory-Verschlüsselung werden nicht verwendet.'
      : 'Die Betriebssystem-Verschlüsselung für den SSH-Passwortspeicher ist nicht verfügbar.';
  }

  async function isEncryptionAvailable() {
    if (!safeStorage || typeof safeStorage.isAsyncEncryptionAvailable !== 'function'
      || typeof safeStorage.encryptStringAsync !== 'function'
      || typeof safeStorage.decryptStringAsync !== 'function') return false;
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) return false;
      if (platform === 'linux') {
        if (typeof safeStorage.getSelectedStorageBackend !== 'function') return false;
        return TRUSTED_LINUX_BACKENDS.has(safeStorage.getSelectedStorageBackend());
      }
      return platform === 'win32' || platform === 'darwin';
    } catch {
      return false;
    }
  }

  async function readEncryptedRecord() {
    let text;
    try {
      text = await fs.readFile(resolveFilePath(), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw new Error('Der verschlüsselte SSH-Passwortspeicher kann nicht gelesen werden.');
    }

    let envelope;
    try { envelope = JSON.parse(text); }
    catch { throw new Error('Der verschlüsselte SSH-Passwortspeicher ist beschädigt.'); }
    if (!envelope || envelope.schema_version !== 1 || typeof envelope.encrypted !== 'string'
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(envelope.encrypted)) {
      throw new Error('Der verschlüsselte SSH-Passwortspeicher hat ein unbekanntes Format.');
    }
    const encrypted = Buffer.from(envelope.encrypted, 'base64');
    if (!encrypted.length || encrypted.toString('base64') !== envelope.encrypted) {
      throw new Error('Der verschlüsselte SSH-Passwortspeicher ist ungültig.');
    }

    let decrypted;
    try { decrypted = await safeStorage.decryptStringAsync(encrypted); }
    catch { throw new Error('Das gespeicherte SSH-Passwort konnte mit dem Betriebssystem-Schlüsselbund nicht entschlüsselt werden.'); }
    const plaintext = typeof decrypted === 'string' ? decrypted : decrypted?.result;
    if (typeof plaintext !== 'string') throw new Error('Das gespeicherte SSH-Passwort konnte nicht sicher gelesen werden.');

    let record;
    try { record = JSON.parse(plaintext); }
    catch { throw new Error('Der entschlüsselte SSH-Passworteintrag ist beschädigt.'); }
    if (!record || record.schema_version !== 1 || typeof record.password !== 'string'
      || record.password.length < 1 || record.password.length > MAX_PASSWORD_LENGTH) {
      throw new Error('Der entschlüsselte SSH-Passworteintrag ist ungültig.');
    }
    const identity = normalizeIdentity(record);
    return { ...identity, password: record.password };
  }

  function matchesProfile(record, profile) {
    const identity = normalizeIdentity(profile);
    return record.host === identity.host && record.username === identity.username && record.port === identity.port;
  }

  async function status(profile) {
    const available = await isEncryptionAvailable();
    if (!available) return { available: false, saved: false, message: getUnavailableReason() };
    try {
      const record = await readEncryptedRecord();
      return { available: true, saved: Boolean(record && matchesProfile(record, profile)) };
    } catch (error) {
      return {
        available: true,
        saved: false,
        message: error instanceof Error ? error.message : 'Das gespeicherte SSH-Passwort konnte nicht gelesen werden.',
      };
    }
  }

  async function get(profile) {
    if (!await isEncryptionAvailable()) throw new Error(getUnavailableReason());
    const record = await readEncryptedRecord();
    if (!record || !matchesProfile(record, profile)) return null;
    return record.password;
  }

  async function save(profile, password) {
    if (typeof password !== 'string' || password.length < 1 || password.length > MAX_PASSWORD_LENGTH) {
      throw new Error('Das SSH-Passwort ist leer oder ungültig.');
    }
    if (!await isEncryptionAvailable()) throw new Error(getUnavailableReason());
    const identity = normalizeIdentity(profile);
    let encrypted;
    try {
      encrypted = await safeStorage.encryptStringAsync(JSON.stringify({ schema_version: 1, ...identity, password }));
    } catch {
      throw new Error('Das SSH-Passwort konnte nicht mit dem Betriebssystem-Schlüsselbund verschlüsselt werden.');
    }
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      throw new Error('Der Betriebssystem-Schlüsselbund lieferte keinen gültigen verschlüsselten SSH-Eintrag.');
    }

    const destination = resolveFilePath();
    const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, `${JSON.stringify({ schema_version: 1, encrypted: encrypted.toString('base64') })}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      if (platform !== 'win32') await fs.chmod(temporary, 0o600);
      await fs.rename(temporary, destination);
    } catch {
      try { await fs.unlink(temporary); } catch { /* Best-effort cleanup of the temporary encrypted file. */ }
      throw new Error('Das verschlüsselte SSH-Passwort konnte nicht sicher auf diesem Gerät gespeichert werden.');
    }
    return { ok: true };
  }

  async function forget() {
    try { await fs.unlink(resolveFilePath()); }
    catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true };
      throw new Error('Das gespeicherte SSH-Passwort konnte nicht entfernt werden.');
    }
    return { ok: true };
  }

  return Object.freeze({ isEncryptionAvailable, status, get, save, forget });
}

module.exports = { createSshPasswordStore, normalizeIdentity };
