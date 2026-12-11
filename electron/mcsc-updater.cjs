const crypto = require('node:crypto');

const OWNER = 'HackerBoy110010';
const REPOSITORY = 'Mincraft_Server_Creator';
const PROJECT = 'minecraft-server-creator';
const RELEASE_API = `https://api.github.com/repos/${OWNER}/${REPOSITORY}/releases/latest`;
const RELEASE_BASE = `https://github.com/${OWNER}/${REPOSITORY}/releases/download`;
const MANIFEST_NAME = 'mcsc-release-manifest.json';
const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_WHEEL_BYTES = 128 * 1024 * 1024;
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = VERSION_RE.exec(value.replace(/^v/, ''));
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error('Eine MCSC-Version hat kein unterstütztes X.Y.Z-Format.');
  for (let index = 0; index < 3; index += 1) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
}

function validateUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); }
  catch { throw new Error('GitHub hat eine ungültige MCSC-Update-URL geliefert.'); }
  if (url.protocol !== 'https:' || url.username || url.password || !ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error('MCSC-Updates werden nur über HTTPS von GitHub geladen.');
  }
  if (url.hostname === 'api.github.com' && url.href !== RELEASE_API) {
    throw new Error('Der GitHub-API-Endpunkt für MCSC-Updates ist nicht freigegeben.');
  }
  if (url.hostname === 'github.com' && !url.pathname.startsWith(`/${OWNER}/${REPOSITORY}/releases/download/`)) {
    throw new Error('MCSC-Pakete müssen aus einem offiziellen GitHub-Release stammen.');
  }
  return url.href;
}

async function readGithubUrl(rawUrl, { accept, maxBytes, progress } = {}) {
  let url = validateUrl(rawUrl);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    let response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: accept || 'application/vnd.github+json',
          'User-Agent': 'MCSC-Desktop-Update/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirects === 5) throw new Error('GitHub hat eine ungültige oder zu lange Weiterleitung zurückgegeben.');
        url = validateUrl(new URL(location, url).href);
        continue;
      }
      if (!response.ok) {
        if (response.status === 404 && url === RELEASE_API) return null;
        throw new Error(`GitHub konnte MCSC-Updates nicht laden (HTTP ${response.status}).`);
      }
      const contentLength = Number(response.headers.get('content-length'));
      // Content-Length is only a progress hint: fetch may transparently decode a response,
      // so the header can differ from the bytes delivered by the response stream.
      // Enforce the limit on bytes actually read and verify release assets with their SHA-256.
      const total = Number.isSafeInteger(contentLength) && contentLength > 0 && contentLength <= maxBytes ? contentLength : 0;
      if (!response.body) {
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > maxBytes) throw new Error('Das MCSC-Update überschreitet die zulässige Downloadgröße.');
        if (progress) progress({ phase: 'Download', received: data.length, total: data.length });
        return data;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        received += chunk.length;
        if (received > maxBytes) {
          await reader.cancel();
          throw new Error('Das MCSC-Update überschreitet die zulässige Downloadgröße.');
        }
        chunks.push(chunk);
        if (progress) progress({ phase: 'Download', received, total });
      }
      // The response stream ending is not proof of asset integrity. SHA-256 validation by the
      // caller is authoritative; report the actual byte count so the progress UI settles correctly.
      if (progress) progress({ phase: 'Download', received, total: received });
      return Buffer.concat(chunks, received);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('Der GitHub-Download wurde wegen einer Zeitüberschreitung abgebrochen.');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error('GitHub hat zu viele Weiterleitungen für das MCSC-Update zurückgegeben.');
}

function assetUrl(tag, name) {
  return `${RELEASE_BASE}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

async function getUpdatePlan(bridge) {
  const [remote, releaseBytes] = await Promise.all([
    bridge.getMCSCInstallInfo(),
    readGithubUrl(RELEASE_API, { accept: 'application/vnd.github+json', maxBytes: MAX_API_BYTES }),
  ]);
  if (!releaseBytes) {
    return {
      remote,
      result: {
        status: 'no-release',
        current_version: remote.version,
        latest_version: null,
        update_available: false,
        install_supported: false,
        reason: 'Es gibt noch kein veröffentlichtes stabiles MCSC-Release.',
      },
    };
  }

  let release;
  try { release = JSON.parse(releaseBytes.toString('utf8')); }
  catch { throw new Error('Die Antwort von GitHub ist keine gültige Releasebeschreibung.'); }
  if (!release || typeof release !== 'object' || Array.isArray(release) || release.draft === true || release.prerelease === true) {
    throw new Error('GitHub hat keine gültige stabile MCSC-Version geliefert.');
  }
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !parseVersion(tag)) throw new Error('Das neueste GitHub-Release hat kein unterstütztes Tag-Format vX.Y.Z.');
  const latestVersion = tag.replace(/^v/, '');
  if (compareVersions(latestVersion, remote.version) <= 0) {
    return {
      remote,
      result: {
        status: 'up-to-date',
        current_version: remote.version,
        latest_version: latestVersion,
        update_available: false,
        install_supported: remote.venv === true && remote.pip_available === true,
        reason: compareVersions(latestVersion, remote.version) < 0
          ? 'Die installierte MCSC-Version ist neuer als das neueste stabile GitHub-Release; es wird kein Downgrade angeboten.'
          : 'MCSC ist bereits auf dem neuesten stabilen Release.',
        release_url: `https://github.com/${OWNER}/${REPOSITORY}/releases/tag/${encodeURIComponent(tag)}`,
      },
    };
  }

  const names = new Set(Array.isArray(release.assets) ? release.assets.map((asset) => asset?.name).filter((name) => typeof name === 'string') : []);
  const wheel = `minecraft_server_creator-${latestVersion}-py3-none-any.whl`;
  if (!names.has(MANIFEST_NAME) || !names.has(wheel)) {
    throw new Error('Das neueste Release enthält noch kein MCSC-Wheel mit Update-Manifest. Bitte später erneut prüfen.');
  }
  const manifestBytes = await readGithubUrl(assetUrl(tag, MANIFEST_NAME), { accept: 'application/octet-stream', maxBytes: MAX_MANIFEST_BYTES });
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { throw new Error('Das MCSC-Update-Manifest ist ungültig.'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
      || manifest.schema_version !== 1
      || manifest.project !== PROJECT
      || manifest.version !== latestVersion
      || manifest.wheel !== wheel
      || typeof manifest.sha256 !== 'string'
      || !SHA256_RE.test(manifest.sha256)) {
    throw new Error('Das Update-Manifest passt nicht zum veröffentlichten MCSC-Wheel.');
  }

  const installSupported = remote.venv === true && remote.pip_available === true;
  const reason = !remote.venv
    ? 'MCSC läuft nicht in einer virtuellen Python-Umgebung. Aus Sicherheitsgründen wird keine globale Installation verändert.'
    : !remote.pip_available
      ? 'In der aktiven virtuellen Python-Umgebung ist pip nicht verfügbar.'
      : null;
  return {
    remote,
    tag,
    wheel,
    sha256: manifest.sha256,
    result: {
      status: installSupported ? 'update-available' : 'unsupported',
      current_version: remote.version,
      latest_version: latestVersion,
      update_available: true,
      install_supported: installSupported,
      reason,
      release_url: `https://github.com/${OWNER}/${REPOSITORY}/releases/tag/${encodeURIComponent(tag)}`,
    },
  };
}

async function checkRemoteMCSCUpdate(bridge) {
  const plan = await getUpdatePlan(bridge);
  return plan.result;
}

async function applyRemoteMCSCUpdate(bridge, { version, confirmed }, onProgress = () => {}) {
  if (confirmed !== true) throw new Error('Das MCSC-Update benötigt eine ausdrückliche Bestätigung.');
  if (typeof version !== 'string' || !parseVersion(version)) throw new Error('Die angeforderte MCSC-Zielversion ist ungültig.');
  onProgress({ phase: 'MCSC-Release prüfen', received: 0, total: 0 });
  const plan = await getUpdatePlan(bridge);
  if (!plan.result.update_available) throw new Error('Es ist kein neueres stabiles MCSC-Release verfügbar.');
  if (!plan.result.install_supported) throw new Error(plan.result.reason || 'Die MCSC-Installation kann nicht sicher aktualisiert werden.');
  if (plan.result.latest_version !== version || !plan.tag || !plan.wheel || !plan.sha256) {
    throw new Error('Seit der letzten Prüfung hat sich das MCSC-Release geändert. Prüfe erneut, bevor du aktualisierst.');
  }

  onProgress({ phase: 'MCSC-Wheel herunterladen', file: plan.wheel, received: 0, total: 0 });
  const wheel = await readGithubUrl(assetUrl(plan.tag, plan.wheel), {
    accept: 'application/octet-stream',
    maxBytes: MAX_WHEEL_BYTES,
    progress: (progress) => onProgress({ ...progress, phase: 'MCSC-Wheel herunterladen', file: plan.wheel }),
  });
  const digest = crypto.createHash('sha256').update(wheel).digest('hex');
  if (digest !== plan.sha256) throw new Error('Die SHA-256-Prüfung des MCSC-Wheels ist fehlgeschlagen. Es wurde nichts installiert.');

  onProgress({ phase: 'MCSC-Wheel verifiziert; Installation in der Server-venv beginnt', file: plan.wheel, received: wheel.length, total: wheel.length });
  const installed = await bridge.installMCSCWheel(wheel, version, onProgress);
  return {
    updated: true,
    previous_version: plan.remote.version,
    current_version: installed.version,
    restart_required: true,
    message: 'MCSC wurde aktualisiert. Die SSH-Bridge wurde getrennt; verbinde erneut, damit die neue Version geladen wird.',
  };
}

module.exports = {
  PROJECT,
  RELEASE_API,
  compareVersions,
  parseVersion,
  readGithubUrl,
  checkRemoteMCSCUpdate,
  applyRemoteMCSCUpdate,
};
