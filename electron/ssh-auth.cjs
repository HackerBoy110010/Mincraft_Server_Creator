function validateSshCredentials(candidate, keySource, { allowMissingPassword = false } = {}) {
  const value = candidate === undefined ? {} : candidate;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Die SSH-Zugangsdaten sind ungültig.');
  }
  if (Object.keys(value).some((key) => !['password', 'keyPassphrase'].includes(key))) {
    throw new Error('Die SSH-Zugangsdaten enthalten ein unbekanntes Feld.');
  }
  const password = value.password;
  const keyPassphrase = value.keyPassphrase;
  if (password !== undefined && (typeof password !== 'string' || password.length < 1 || password.length > 4096)) {
    throw new Error('Das SSH-Passwort ist ungültig oder zu lang.');
  }
  if (keyPassphrase !== undefined && (typeof keyPassphrase !== 'string' || keyPassphrase.length > 4096)) {
    throw new Error('Die Schlüssel-Passphrase ist ungültig oder zu lang.');
  }
  if (password !== undefined && keyPassphrase !== undefined) {
    throw new Error('Wähle entweder SSH-Passwort oder Schlüssel-Passphrase, nicht beides.');
  }
  if (keySource === 'password' && password === undefined && !allowMissingPassword) {
    throw new Error('Gib das SSH-Anmeldepasswort ein oder nutze das sicher gespeicherte Passwort.');
  }
  if (keySource !== 'password' && password !== undefined) {
    throw new Error('Das SSH-Passwort darf nur mit der Passwort-Anmeldemethode gesendet werden.');
  }
  return { password, keyPassphrase };
}

module.exports = { validateSshCredentials };
