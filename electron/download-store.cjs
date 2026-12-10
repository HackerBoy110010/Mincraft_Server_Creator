const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function safeBasename(fileName) {
  const value = path.posix.basename(String(fileName || 'download.bin').replaceAll('\\', '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
  return value || 'download.bin';
}

class LocalDownloadStore {
  constructor() {
    this.transfers = new Map();
  }

  async begin(fileName, size, sha256, chooseDestination) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Die Serverdatei hat eine ungültige Größe.');
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Die Serverdatei hat keine gültige SHA-256-Prüfsumme.');
    if (typeof chooseDestination !== 'function') throw new Error('Ein lokaler Speicherort muss ausgewählt werden.');
    const selected = await chooseDestination(safeBasename(fileName));
    if (!selected) return null;
    const target = path.resolve(selected);
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.mcsc-download.tmp`);
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    } catch (error) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Ignore cleanup errors. */ }
      try { fs.unlinkSync(temporary); } catch { /* Nothing was created. */ }
      throw new Error(`Lokale Download-Datei konnte nicht sicher angelegt werden: ${error.message}`);
    }
    const transferId = crypto.randomUUID();
    this.transfers.set(transferId, { target, temporary, fd, size, expectedSha256: sha256, offset: 0, hash: crypto.createHash('sha256') });
    return { transfer_id: transferId };
  }

  write(transferId, offset, encodedData) {
    const session = this.transfers.get(transferId);
    if (!session) throw new Error('Der lokale Download wurde abgebrochen oder ist abgelaufen.');
    if (!Number.isSafeInteger(offset) || offset !== session.offset) throw new Error('Lokale Download-Blöcke sind nicht mehr in der richtigen Reihenfolge.');
    if (typeof encodedData !== 'string' || encodedData.length > 262_200 || encodedData.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedData)) {
      throw new Error('Der lokale Download-Block ist ungültig oder zu groß.');
    }
    const data = Buffer.from(encodedData, 'base64');
    if (data.length > 192 * 1024 || data.toString('base64') !== encodedData || session.offset + data.length > session.size) {
      throw new Error('Der lokale Download-Block ist ungültig oder überschreitet die angekündigte Dateigröße.');
    }
    try {
      let written = 0;
      while (written < data.length) written += fs.writeSync(session.fd, data, written, data.length - written, session.offset + written);
      session.hash.update(data);
      session.offset += data.length;
      return { received: session.offset };
    } catch (error) {
      this.cancel(transferId);
      throw new Error(`Download konnte nicht auf dem PC geschrieben werden: ${error.message}`);
    }
  }

  finish(transferId, expectedSha256) {
    const session = this.transfers.get(transferId);
    if (!session) throw new Error('Der lokale Download wurde abgebrochen oder ist abgelaufen.');
    const actualSha256 = session.hash.digest('hex');
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== session.expectedSha256 || actualSha256 !== session.expectedSha256 || session.offset !== session.size) {
      this.cancel(transferId);
      throw new Error('Größe oder SHA-256-Prüfung des Downloads stimmt nicht. Die unvollständige lokale Datei wurde entfernt.');
    }
    try {
      fs.fsyncSync(session.fd);
      fs.closeSync(session.fd);
      fs.renameSync(session.temporary, session.target);
      this.transfers.delete(transferId);
      return { saved: true, path: session.target, size: session.offset };
    } catch (error) {
      this.cancel(transferId);
      throw new Error(`Download konnte nicht sicher abgeschlossen werden: ${error.message}`);
    }
  }

  cancel(transferId) {
    const session = this.transfers.get(transferId);
    if (!session) return { cancelled: true };
    this.transfers.delete(transferId);
    try { fs.closeSync(session.fd); } catch { /* The descriptor may already be closed. */ }
    try { fs.unlinkSync(session.temporary); } catch { /* It may already have been renamed or removed. */ }
    return { cancelled: true };
  }

  close() {
    for (const transferId of [...this.transfers.keys()]) this.cancel(transferId);
  }
}

module.exports = { LocalDownloadStore, safeBasename };
