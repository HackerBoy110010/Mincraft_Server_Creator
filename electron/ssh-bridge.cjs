const { Client } = require('ssh2');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { resolveOpenSshProfile } = require('./ssh-config.cjs');

const REMOTE_BRIDGE_COMMAND = [
  'if command -v mcsc >/dev/null 2>&1; then',
  '  exec mcsc dashboard-bridge --stdio',
  'elif [ -x "$HOME/.venvs/mcsc-beta/bin/mcsc" ]; then',
  '  exec "$HOME/.venvs/mcsc-beta/bin/mcsc" dashboard-bridge --stdio',
  'else',
  '  printf "MCSC CLI not found in PATH or ~/.venvs/mcsc-beta/bin/mcsc\\n" >&2',
  '  exit 127',
  'fi',
].join('\n');

const FINAL_AUTH_FAILURE = /^All configured authentication methods failed$/i;

function isRecoverableAuthenticationError(error) {
  if (!error || typeof error.message !== 'string') return false;
  return error.level === 'agent'
    || (error.level === 'client-authentication' && !FINAL_AUTH_FAILURE.test(error.message));
}

function normalizeSshError(error, { agentError = null, keySource = 'system-agent' } = {}) {
  const original = error instanceof Error ? error : new Error(String(error));
  if (FINAL_AUTH_FAILURE.test(original.message)) {
    if (keySource === 'password') {
      return new Error('SSH-Passwortanmeldung fehlgeschlagen. Prüfe SSH-Benutzername und Passwort und ob der Server Passwortanmeldung erlaubt. Passwörter werden nie im Verbindungsprofil im Klartext gespeichert.');
    }
    const agentDetail = agentError
      ? 'Der lokale SSH-Agent ist nicht erreichbar oder enthält keinen passenden Schlüssel. '
      : '';
    return new Error(`${agentDetail}SSH-Schlüsselanmeldung fehlgeschlagen. Prüfe den Benutzernamen und den Schlüssel. Wenn du normalerweise einen Alias aus ~/.ssh/config verwendest, gib diesen statt der IP ein; alternativ wähle „Lokale Schlüsseldatei auswählen“. Der öffentliche Schlüssel muss auf Ubuntu in ~/.ssh/authorized_keys stehen. Falls dein Server SSH-Passwörter verlangt, wähle die Passwort-Anmeldemethode.`);
  }
  if (/failed to connect to agent|failed to retrieve identities from agent/i.test(original.message)) {
    return new Error('Der lokale SSH-Agent ist nicht erreichbar. Starte den OpenSSH-Agent und lade den passenden Schlüssel (ssh-add -l), oder wähle „Lokale Schlüsseldatei auswählen“ beziehungsweise SSH-Passwort.');
  }
  if (/timed out while waiting for handshake/i.test(original.message)) {
    return new Error('Zeitüberschreitung beim SSH-Verbindungsaufbau. Prüfe Host/IP, SSH-Port, Netzwerk und ob der SSH-Dienst auf Ubuntu erreichbar ist.');
  }
  if (/encrypted.*key|passphrase.*required|requires.*passphrase/i.test(original.message)) {
    return new Error('Der SSH-Schlüssel ist verschlüsselt. Gib seine Passphrase ein und verbinde erneut.');
  }
  return original;
}

const MCSC_PYTHON_RESOLVER = [
  'set -eu',
  'MCSC_PATH="$(command -v mcsc 2>/dev/null || true)"',
  'if [ -z "$MCSC_PATH" ] && [ -x "$HOME/.venvs/mcsc-beta/bin/mcsc" ]; then MCSC_PATH="$HOME/.venvs/mcsc-beta/bin/mcsc"; fi',
  'if [ -z "$MCSC_PATH" ]; then printf "MCSC CLI not found in PATH or ~/.venvs/mcsc-beta/bin/mcsc\\n" >&2; exit 127; fi',
  'MCSC_REAL="$(readlink -f "$MCSC_PATH" 2>/dev/null || printf "%s" "$MCSC_PATH")"',
  'MCSC_BIN="${MCSC_REAL%/*}"',
  'PYTHON="$MCSC_BIN/python"',
  'if [ ! -x "$PYTHON" ]; then PYTHON="$MCSC_BIN/python3"; fi',
  'if [ ! -x "$PYTHON" ]; then printf "Python-Interpreter der MCSC-Installation nicht gefunden.\\n" >&2; exit 126; fi',
].join('\n');

function shellQuote(value) {
  const text = String(value);
  if (!/^[A-Za-z0-9_./-]+$/.test(text)) throw new Error('Remote MCSC-Updatepfad enthält unzulässige Zeichen.');
  return `'${text}'`;
}

function stableHostKey(host, port) {
  return `${String(host).trim().toLowerCase()}:${Number(port)}`;
}

function buildMCSCInfoCommand() {
  return [
    MCSC_PYTHON_RESOLVER,
    'INFO="$(\"$PYTHON\" -c \'import importlib.util, json, sys; from importlib.metadata import version; print(json.dumps({"version": version("minecraft-server-creator"), "venv": sys.prefix != sys.base_prefix, "pip_available": importlib.util.find_spec("pip") is not None}))\')"',
    'printf "MCSC_UPDATE_INFO:%s\\n" "$INFO"',
  ].join('\n');
}

function buildMCSCInstallCommand(remotePath, targetVersion) {
  if (typeof targetVersion !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(targetVersion)) throw new Error('MCSC-Zielversion ist ungültig.');
  if (typeof remotePath !== 'string') throw new Error('Remote MCSC-Updatepfad ist ungültig.');
  const remoteDirectory = path.posix.dirname(remotePath);
  const directoryMatch = /^\/tmp\/mcsc-dashboard-update-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(remoteDirectory);
  const expectedWheel = `minecraft_server_creator-${targetVersion}-py3-none-any.whl`;
  if (!directoryMatch || path.posix.basename(remotePath) !== expectedWheel) throw new Error('Remote MCSC-Updatepfad oder Wheel-Dateiname ist ungültig.');
  const directory = shellQuote(remoteDirectory);
  const wheel = shellQuote(remotePath);
  const version = shellQuote(targetVersion);
  return [
    MCSC_PYTHON_RESOLVER,
    `TEMP_DIR=${directory}`,
    `TEMP_WHEEL=${wheel}`,
    `trap 'rm -rf -- "$TEMP_DIR"' EXIT HUP INT TERM`,
    `"$PYTHON" -c 'import sys; raise SystemExit(0 if sys.prefix != sys.base_prefix else 42)'`,
    '"$PYTHON" -m pip --version >/dev/null',
    '"$PYTHON" -m pip --isolated install --disable-pip-version-check --no-cache-dir --index-url https://pypi.org/simple --only-binary=:all: --upgrade "$TEMP_WHEEL"',
    'INSTALLED_VERSION="$("$PYTHON" -c \'from importlib.metadata import version; print(version("minecraft-server-creator"))\')"',
    `if [ "$INSTALLED_VERSION" != ${version} ]; then printf "Unerwartete installierte Version: %s\\n" "$INSTALLED_VERSION" >&2; exit 1; fi`,
    'printf "MCSC_UPDATE_RESULT:%s\\n" "$INSTALLED_VERSION"',
  ].join('\n');
}

class SshBridge {
  constructor({ profile, userDataPath, parentWindow, onEvent, passphrase, password, createClient = () => new Client() }) {
    this.profile = profile;
    this.createClient = createClient;
    this.passphrase = typeof passphrase === 'string' ? passphrase : null;
    this.password = typeof password === 'string' ? password : null;
    this.userDataPath = userDataPath;
    this.parentWindow = parentWindow;
    this.onEvent = onEvent;
    this.client = null;
    this.channel = null;
    this.pending = new Map();
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.nextId = 0;
    this.ready = false;
    this.stderr = '';
    this.closed = false;
    this.resolvedProfile = null;
  }

  knownHostsPath() {
    return path.join(this.userDataPath, 'ssh-host-fingerprints.json');
  }

  readKnownHosts() {
    let text;
    try { text = fs.readFileSync(this.knownHostsPath(), 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') return {};
      throw new Error('Die lokal gespeicherten SSH-Fingerabdrücke können nicht gelesen werden.');
    }
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* A corrupt trust store must never silently reset host-key verification. */ }
    throw new Error('Die lokal gespeicherten SSH-Fingerabdrücke sind beschädigt. Aus Sicherheitsgründen wurde die Verbindung abgebrochen.');
  }

  writeKnownHosts(hosts) {
    fs.mkdirSync(this.userDataPath, { recursive: true, mode: 0o700 });
    const destination = this.knownHostsPath();
    const temporary = `${destination}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(hosts, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, destination);
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* It was already renamed or could not be created. */ }
    }
  }

  verifyHostKey(key) {
    const fingerprint = `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    const keyId = stableHostKey(this.resolvedProfile.host, this.resolvedProfile.port);
    let known;
    try { known = this.readKnownHosts(); }
    catch (error) {
      const { dialog } = require('electron');
      dialog.showMessageBoxSync(this.parentWindow, {
        type: 'error', buttons: ['Schließen'], defaultId: 0, title: 'SSH-Vertrauensspeicher nicht verfügbar',
        message: 'Die Serveridentität kann nicht sicher geprüft werden.',
        detail: error instanceof Error ? error.message : 'Der lokale SSH-Fingerabdruckspeicher ist ungültig.',
      });
      return false;
    }
    const previous = known[keyId];
    if (typeof previous === 'string') {
      if (previous === fingerprint) return true;
      const { dialog } = require('electron');
      const choice = dialog.showMessageBoxSync(this.parentWindow, {
        type: 'error',
        buttons: ['Gespeicherten Fingerabdruck zurücksetzen', 'Abbrechen'],
        defaultId: 1,
        cancelId: 1,
        title: 'SSH-Serveridentität hat sich geändert',
        message: 'Der Hostschlüssel stimmt nicht mehr mit dem lokal gespeicherten Fingerabdruck überein.',
        detail: `Gespeichert: ${previous}\nEmpfangen: ${fingerprint}\n\nMCSC bricht die Verbindung ab. Setze den Fingerabdruck nur zurück, wenn du den neuen Wert außerhalb dieser App geprüft hast. Danach musst du erneut verbinden und den neuen Fingerabdruck bestätigen.`,
      });
      if (choice === 0) {
        delete known[keyId];
        this.writeKnownHosts(known);
        dialog.showMessageBoxSync(this.parentWindow, {
          type: 'info', buttons: ['OK'], defaultId: 0, title: 'Fingerabdruck zurückgesetzt',
          message: 'Die Verbindung wurde nicht hergestellt.',
          detail: 'Verbinde erneut, um den Fingerabdruck nach einer neuen externen Prüfung zu bestätigen.',
        });
      }
      return false;
    }

    const { dialog } = require('electron');
    const choice = dialog.showMessageBoxSync(this.parentWindow, {
      type: 'warning',
      buttons: ['Fingerabdruck prüfen & vertrauen', 'Abbrechen'],
      defaultId: 1,
      cancelId: 1,
      title: 'Erste Verbindung zu diesem Server',
      message: `SSH-Hostschlüssel von ${this.profile.host} bestätigen`,
      detail: `${fingerprint}\n\nErstverbindungen können nicht automatisch authentifiziert werden. Vergleiche den Fingerabdruck mit einer vertrauenswürdigen Quelle (z. B. direkt auf dem Ubuntu-Server). Nur wenn er stimmt, wähle „Fingerabdruck prüfen & vertrauen“.`,
    });
    if (choice !== 0) return false;
    known[keyId] = fingerprint;
    this.writeKnownHosts(known);
    return true;
  }

  authOptions() {
    let privateKey;
    if (this.profile.keySource === 'password') {
      if (typeof this.password !== 'string' || this.password.length === 0 || this.password.length > 4096) {
        throw new Error('Gib das SSH-Anmeldepasswort ein. Es wird nicht gespeichert.');
      }
      return { password: this.password };
    }
    if (this.profile.keySource === 'key-file') {
      try {
        const info = fs.statSync(this.profile.keyPath);
        if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Die ausgewählte Schlüsseldatei muss eine reguläre Datei bis 1 MiB sein.');
        privateKey = fs.readFileSync(this.profile.keyPath);
      } catch (error) {
        throw new Error(`SSH-Schlüsseldatei kann nicht geöffnet werden: ${error.message}`);
      }
      return { privateKey, ...(this.passphrase ? { passphrase: this.passphrase } : {}) };
    }

    const identityPath = this.resolvedProfile.identityFile;
    if (identityPath) {
      try {
        const info = fs.statSync(identityPath);
        if (!info.isFile() || info.size > 1024 * 1024) throw new Error('OpenSSH IdentityFile muss eine reguläre Datei bis 1 MiB sein.');
        privateKey = fs.readFileSync(identityPath);
      } catch (error) {
        throw new Error(`OpenSSH IdentityFile kann nicht geöffnet werden: ${error.message}`);
      }
    }
    const configuredAgent = this.resolvedProfile.identityAgent;
    const agent = configuredAgent === null
      ? null
      : configuredAgent || process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? String.raw`\\.\pipe\openssh-ssh-agent` : null);
    if (!privateKey && !agent) {
      throw new Error('Kein SSH-Schlüssel und kein SSH-Agent gefunden. Starte den OpenSSH-Agent, prüfe ~/.ssh/config, wähle eine lokale Schlüsseldatei oder verwende SSH-Passwortanmeldung.');
    }
    return { ...(privateKey ? { privateKey } : {}), ...(agent ? { agent } : {}), ...(privateKey && this.passphrase ? { passphrase: this.passphrase } : {}) };
  }

  connect() {
    if (this.client) return Promise.reject(new Error('Es ist bereits eine SSH-Verbindung geöffnet.'));
    try {
      this.resolvedProfile = resolveOpenSshProfile(this.profile);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    let auth;
    try {
      auth = this.authOptions();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return new Promise((resolve, reject) => {
      const client = this.createClient();
      this.client = client;
      let settled = false;
      let agentError = null;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        this.close();
        reject(error instanceof Error ? error : new Error(String(error)));
      };

      client.once('ready', () => {
        this.passphrase = null;
        this.password = null;
        if (auth && Object.hasOwn(auth, 'passphrase')) auth.passphrase = undefined;
        if (auth && Object.hasOwn(auth, 'password')) auth.password = undefined;
        if (client.config) {
          client.config.passphrase = undefined;
          client.config.password = undefined;
        }
        client.exec(REMOTE_BRIDGE_COMMAND, { pty: false }, (error, channel) => {
          if (error) return fail(error);
          this.channel = channel;
          channel.on('data', (chunk) => this.onStdout(chunk));
          channel.stderr.on('data', (chunk) => {
            if (this.stderr.length < 16_384) this.stderr += chunk.toString('utf8').slice(0, 16_384 - this.stderr.length);
          });
          channel.once('error', fail);
          channel.once('close', (code, signal) => {
            if (!this.ready) {
              const detail = this.stderr.trim();
              const message = code === 127 || /MCSC CLI not found|unrecognized arguments|invalid choice/i.test(detail)
                ? 'Auf Ubuntu fehlt der MCSC-Dashboard-Bridge-Befehl. MCSC muss zuerst aktualisiert werden; die App ändert den Server nicht automatisch.'
                : `Die SSH-Bridge wurde beendet${code === undefined ? '' : ` (Status ${code})`}${signal ? `, Signal ${signal}` : ''}.${detail ? ` ${detail}` : ''}`;
              fail(new Error(message));
            } else {
              this.rejectPending(new Error('Die SSH-Verbindung wurde beendet.'));
              if (typeof this.onEvent === 'function') this.onEvent({ event: 'connection.closed', code, signal });
              this.close(false);
            }
          });
          this.request('bridge.hello', {}, { timeoutMs: 20_000 })
            .then((hello) => {
              settled = true;
              this.ready = true;
              resolve(hello);
            })
            .catch(fail);
        });
      });
      // ssh2 emits some authentication errors while it is still trying the next
      // configured key or agent. Keep a persistent listener: a later timeout or
      // final authentication error must never become an uncaught main-process error.
      client.on('error', (error) => {
        if (isRecoverableAuthenticationError(error)) {
          if (error.level === 'agent') agentError ||= error;
          return;
        }
        const normalized = normalizeSshError(error, { agentError, keySource: this.profile.keySource });
        if (!settled) {
          fail(normalized);
          return;
        }
        if (!this.ready) return;
        this.rejectPending(normalized);
        if (typeof this.onEvent === 'function') {
          this.onEvent({ event: 'connection.closed', message: normalized.message });
        }
        this.close();
      });
      client.once('end', () => {
        if (!this.ready) fail(new Error('Die SSH-Verbindung wurde vor Abschluss des Handshakes geschlossen.'));
      });
      if (this.profile.keySource === 'password') {
        client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
          const passwordPrompt = Array.isArray(prompts)
            && prompts.length === 1
            && typeof prompts[0]?.prompt === 'string'
            && /password/i.test(prompts[0].prompt);
          finish(passwordPrompt && typeof this.password === 'string' ? [this.password] : []);
        });
      }
      try {
        client.connect({
          host: this.resolvedProfile.host,
          port: this.resolvedProfile.port,
          username: this.resolvedProfile.username,
          ...auth,
          hostVerifier: (key) => this.verifyHostKey(key),
          readyTimeout: 20_000,
          keepaliveInterval: 10_000,
          keepaliveCountMax: 3,
          tryKeyboard: this.profile.keySource === 'password',
          agentForward: false,
        });
      } catch (error) {
        fail(normalizeSshError(error, { agentError, keySource: this.profile.keySource }));
      }
    });
  }

  execRemoteCommand(command, timeoutMs = 30_000) {
    if (!this.client || this.closed) return Promise.reject(new Error('Es besteht keine SSH-Verbindung.'));
    return new Promise((resolve, reject) => {
      let channel = null;
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        try { channel?.close(); } catch { /* The remote command may already have exited. */ }
        finish(new Error('Zeitüberschreitung beim sicheren MCSC-Update über SSH.'));
      }, timeoutMs);
      try {
        this.client.exec(command, { pty: false }, (error, remoteChannel) => {
          if (error) return finish(error);
          channel = remoteChannel;
          if (settled) {
            try { channel.close(); } catch { /* Timed out before the SSH channel was ready. */ }
            return;
          }
          const append = (target, chunk) => {
            const text = chunk.toString('utf8');
            if (target === 'stdout') stdout = (stdout + text).slice(-65_536);
            else stderr = (stderr + text).slice(-16_384);
          };
          channel.on('data', (chunk) => append('stdout', chunk));
          channel.stderr.on('data', (chunk) => append('stderr', chunk));
          channel.once('error', (channelError) => finish(channelError));
          channel.once('close', (code, signal) => {
            if (code === 0 && !signal) return finish(null, stdout);
            const detail = stderr.trim().slice(-1500);
            finish(new Error(`Sicherer SSH-Befehl fehlgeschlagen${code === undefined ? '' : ` (Status ${code})`}${signal ? `, Signal ${signal}` : ''}.${detail ? ` ${detail}` : ''}`));
          });
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async getMCSCInstallInfo() {
    const output = await this.execRemoteCommand(buildMCSCInfoCommand(), 30_000);
    const marker = output.split(/\r?\n/).find((line) => line.startsWith('MCSC_UPDATE_INFO:'));
    if (!marker) throw new Error('Die aktive MCSC-Installation konnte über SSH nicht eindeutig ermittelt werden.');
    let info;
    try { info = JSON.parse(marker.slice('MCSC_UPDATE_INFO:'.length)); }
    catch { throw new Error('Ubuntu hat ungültige Informationen zur MCSC-Installation zurückgegeben.'); }
    if (!info || typeof info.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(info.version)
        || typeof info.venv !== 'boolean' || typeof info.pip_available !== 'boolean') {
      throw new Error('Die aktive MCSC-Version oder Python-Umgebung konnte nicht sicher geprüft werden.');
    }
    return info;
  }

  async uploadRemoteWheel(remotePath, wheelBytes, onProgress = () => {}) {
    if (!this.client || this.closed) throw new Error('Es besteht keine SSH-Verbindung.');
    await new Promise((resolve, reject) => {
      this.client.sftp((error, sftp) => {
        if (error) return reject(error);
        let settled = false;
        const finish = (uploadError) => {
          if (settled) return;
          settled = true;
          try { sftp.end(); } catch { /* The SFTP channel may already be closed. */ }
          if (uploadError) reject(uploadError);
          else resolve();
        };
        sftp.once('error', finish);
        let stream;
        try { stream = sftp.createWriteStream(remotePath, { flags: 'wx', mode: 0o600 }); }
        catch (streamError) { finish(streamError); return; }
        stream.once('error', finish);
        stream.once('close', () => finish());
        void (async () => {
          try {
            const chunkBytes = 64 * 1024;
            for (let offset = 0; offset < wheelBytes.length; offset += chunkBytes) {
              const end = Math.min(offset + chunkBytes, wheelBytes.length);
              await new Promise((writeResolve, writeReject) => {
                stream.write(wheelBytes.subarray(offset, end), (writeError) => {
                  if (writeError) writeReject(writeError);
                  else writeResolve();
                });
              });
              onProgress({ phase: 'MCSC-Wheel sicher über SSH übertragen', received: end, total: wheelBytes.length });
            }
            stream.end();
          } catch (writeError) { finish(writeError); }
        })();
      });
    });
  }

  async installMCSCWheel(wheelBytes, targetVersion, onProgress = () => {}) {
    if (!Buffer.isBuffer(wheelBytes) || wheelBytes.length < 1 || wheelBytes.length > 128 * 1024 * 1024) {
      throw new Error('Das verifizierte MCSC-Wheel hat eine ungültige Größe.');
    }
    if (typeof targetVersion !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(targetVersion)) {
      throw new Error('MCSC-Zielversion ist ungültig.');
    }
    const remoteDirectory = `/tmp/mcsc-dashboard-update-${crypto.randomUUID()}`;
    const remotePath = `${remoteDirectory}/minecraft_server_creator-${targetVersion}-py3-none-any.whl`;
    try {
      await this.execRemoteCommand(`umask 077 && mkdir -m 700 -- ${shellQuote(remoteDirectory)}`, 10_000);
      await this.uploadRemoteWheel(remotePath, wheelBytes, onProgress);
      const output = await this.execRemoteCommand(buildMCSCInstallCommand(remotePath, targetVersion), 360_000);
      const marker = output.split(/\r?\n/).find((line) => line.startsWith('MCSC_UPDATE_RESULT:'));
      const version = marker?.slice('MCSC_UPDATE_RESULT:'.length);
      if (version !== targetVersion) throw new Error('Ubuntu hat die installierte MCSC-Version nicht bestätigt.');
      return { version };
    } catch (error) {
      try { await this.execRemoteCommand(`rm -rf -- ${shellQuote(remoteDirectory)}`, 10_000); } catch { /* The remote EXIT trap also removes the temporary directory. */ }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  onStdout(chunk) {
    this.buffer += this.decoder.write(chunk);
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.close();
      this.rejectPending(new Error('Die SSH-Bridge hat eine unzulässig große Antwort gesendet.'));
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        // Some login shells print a notice before the remote command. Ignore it; the protocol hello must still arrive.
        continue;
      }
      if (message && message.event === 'progress') {
        if (typeof this.onEvent === 'function') this.onEvent(message);
        continue;
      }
      const requestId = message && String(message.id);
      const pending = this.pending.get(requestId);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      if (typeof this.onEvent === 'function') this.onEvent({ event: 'request.complete', id: pending.id });
      if (message.ok === true) pending.resolve(message.result);
      else pending.reject(new Error(message.error && message.error.message ? message.error.message : 'SSH-Bridge-Anfrage fehlgeschlagen.'));
    }
  }

  request(method, params = {}, options = {}) {
    if (!this.channel || this.closed) return Promise.reject(new Error('Es besteht keine SSH-Bridge-Verbindung.'));
    const id = ++this.nextId;
    const timeoutMs = Number.isInteger(options.timeoutMs) ? Math.max(1000, Math.min(600_000, options.timeoutMs)) : 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        if (typeof this.onEvent === 'function') this.onEvent({ event: 'request.complete', id });
        reject(new Error(`Zeitüberschreitung bei ${method}.`));
      }, timeoutMs);
      this.pending.set(String(id), { id, resolve, reject, timer });
      const line = `${JSON.stringify({ id, method, params })}\n`;
      this.channel.write(line, 'utf8', (error) => {
        if (!error) return;
        const pending = this.pending.get(String(id));
        if (pending) clearTimeout(pending.timer);
        this.pending.delete(String(id));
        if (pending && typeof this.onEvent === 'function') this.onEvent({ event: 'request.complete', id });
        reject(error);
      });
    });
  }

  rejectPending(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (typeof this.onEvent === 'function') this.onEvent({ event: 'request.complete', id: pending.id });
      pending.reject(error);
    }
  }

  close(endClient = true, connectionClosedMessage = null) {
    if (this.closed) return;
    const wasReady = this.ready;
    this.closed = true;
    this.ready = false;
    this.rejectPending(new Error('Die SSH-Verbindung wurde geschlossen.'));
    try { if (this.channel) this.channel.close(); } catch { /* The remote may already have exited. */ }
    const client = this.client;
    if (client?.config) {
      client.config.password = undefined;
      client.config.passphrase = undefined;
    }
    if (endClient && client) {
      try { client.end(); } catch { /* The socket may already be closed. */ }
    }
    this.channel = null;
    this.client = null;
    this.passphrase = null;
    this.password = null;
    if (wasReady && typeof connectionClosedMessage === 'string' && connectionClosedMessage.trim() && typeof this.onEvent === 'function') {
      this.onEvent({ event: 'connection.closed', message: connectionClosedMessage });
    }
  }
}

module.exports = { SshBridge, stableHostKey, buildMCSCInfoCommand, buildMCSCInstallCommand };
