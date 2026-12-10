import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Button,
  Header,
  HeaderGlobalAction,
  HeaderGlobalBar,
  HeaderMenuButton,
  HeaderName,
  InlineNotification,
  Select,
  SelectItem,
  SideNav,
  SideNavItems,
  SideNavLink,
  Tag,
  TextArea,
  TextInput,
  Theme,
  Tile,
} from '@carbon/react';
import {
  Add,
  Catalog,
  CheckmarkFilled,
  FolderOpen,
  Home,
  Moon,
  PlayFilled,
  Restart,
  Search,
  Settings,
  StopFilled,
  Sun,
  Terminal,
  UserMultiple,
  WarningAlt,
} from '@carbon/icons-react';
import { sha256 } from '@noble/hashes/sha2.js';
import type { BridgeConnectionResult, BridgeEvent, ConnectionProfile, DesktopUpdateState, KeySource, McscUpdateInfo, SshCredentials } from './types';

type Page = 'overview' | 'players' | 'files' | 'library' | 'settings' | 'connection' | 'appearance';
type ThemePair = 'white-g100' | 'g10-g90';
type Notice = { kind: 'info' | 'success' | 'warning' | 'error'; title: string; subtitle?: string };

type ProfileInfo = {
  slug: string;
  name: string;
  server_dir: string;
  server_type: string;
  minecraft_version: string;
  loader_version?: string | null;
  loader_family?: string | null;
  java_major?: number;
  memory_mb?: number;
  java_port?: number;
  autostart?: boolean;
  eula_accepted?: boolean;
};

type Snapshot = {
  profile: ProfileInfo;
  server: { state: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed' | 'unknown'; active_state?: string; sub_state?: string; main_pid?: number | null; memory_bytes?: number | null };
  players_online: number | null;
  players_available: boolean;
  max_players: number | null;
  motd: string;
  world_name: string;
  whitelist_enabled: boolean;
  rcon_enabled: boolean;
  memory_used_mb: number | null;
  captured_at: string;
};

type DirectoryEntry = {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'other';
  size: number | null;
  modified_at: string;
  can_open: boolean;
  can_download: boolean;
  can_edit: boolean;
};

type TrashEntry = { id: string; original_path: string; kind: string; deleted_at: string };
type Project = { source: string; kind: string; project_id: string; slug: string; title: string; summary: string; downloads: number; url: string };
type PlayerRecord = { name?: string; uuid?: string; level?: number; [key: string]: unknown };
type PlayerState = {
  available: boolean;
  online: string[];
  reason?: string;
  operators: PlayerRecord[];
  whitelist: PlayerRecord[];
  banned_players: PlayerRecord[];
  rcon_enabled: boolean;
  server_running: boolean;
};

type FileEditorState = { path: string; content: string; sha256?: string };

const DEFAULT_SERVER_PATH = '/home/erik/MinecraftServers/eriks-server';
const DEFAULT_PROFILE = 'eriks-server';
const TRANSFER_CHUNK_BYTES = 192 * 1024;

const navItems: Array<{ id: Page; label: string; icon: typeof Home }> = [
  { id: 'overview', label: 'Übersicht', icon: Home },
  { id: 'players', label: 'Spieler & Rechte', icon: UserMultiple },
  { id: 'files', label: 'Dateien', icon: FolderOpen },
  { id: 'library', label: 'Bibliothek', icon: Catalog },
  { id: 'settings', label: 'Serveroptionen', icon: Settings },
];

const initialConnection: ConnectionProfile = {
  label: DEFAULT_PROFILE,
  host: '',
  username: '',
  port: 22,
  serverPath: DEFAULT_SERVER_PATH,
  mcscProfile: DEFAULT_PROFILE,
  keySource: 'system-agent',
  keyPath: '',
};

function bridgeCall<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!window.mcsc) return Promise.reject(new Error('Diese Funktion ist nur in der installierten MCSC-Desktop-App verfügbar.'));
  return window.mcsc.request<T>(method, params);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Die Anfrage konnte nicht abgeschlossen werden.';
}

function getStoredThemePair(): ThemePair {
  try {
    const value = window.localStorage.getItem('mcsc.theme-pair.v3');
    return value === 'white-g100' || value === 'g10-g90' ? value : 'white-g100';
  } catch {
    return 'white-g100';
  }
}

function formatBytes(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let amount = value;
  let unit = -1;
  do { amount /= 1024; unit += 1; } while (amount >= 1024 && unit < units.length - 1);
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function playerName(value: PlayerRecord): string {
  return typeof value.name === 'string' && value.name ? value.name : 'Unbekannter Spieler';
}

function getStoredArray(value: unknown): PlayerRecord[] {
  return Array.isArray(value) ? value.filter((item): item is PlayerRecord => typeof item === 'object' && item !== null) : [];
}

function Overview({
  connection,
  connected,
  snapshot,
  logs,
  refreshing,
  busyAction,
  notice,
  onConnect,
  onDisconnect,
  onRefresh,
  onServerAction,
  onPage,
}: {
  connection: ConnectionProfile | null;
  connected: boolean;
  snapshot: Snapshot | null;
  logs: string[];
  refreshing: boolean;
  busyAction: string;
  notice: Notice | null;
  onConnect: () => void;
  onDisconnect: () => void;
  onRefresh: () => void;
  onServerAction: (method: 'server.start' | 'server.stop' | 'server.restart') => void;
  onPage: (page: Page) => void;
}) {
  const serverState = snapshot?.server.state ?? 'unknown';
  const running = serverState === 'running';
  const profile = snapshot?.profile;
  const memory = snapshot?.memory_used_mb;
  const stateTag = connected
    ? running ? <Tag type="green">Läuft</Tag> : serverState === 'starting' ? <Tag type="blue">Startet</Tag> : serverState === 'stopping' ? <Tag type="warm-gray">Stoppt</Tag> : serverState === 'failed' ? <Tag type="red">Fehler</Tag> : serverState === 'stopped' ? <Tag type="cool-gray">Gestoppt</Tag> : <Tag type="cool-gray">Unbekannt</Tag>
    : <Tag type="cool-gray">Nicht verbunden</Tag>;

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">MCSC · SERVERÜBERSICHT</p>
          <h1>Dein Server</h1>
          <p className="page-lede">Status, Spieler, Dateien und Serveraktionen an einem Ort.</p>
        </div>
        {connected ? (
          <Button kind="tertiary" onClick={onDisconnect}>Verbindung trennen</Button>
        ) : (
          <Button kind="primary" renderIcon={Add} onClick={onConnect}>{connection ? 'Server verbinden' : 'Server einmalig verbinden'}</Button>
        )}
      </div>

      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && (
        <InlineNotification
          kind="info"
          lowContrast
          hideCloseButton
          title={connection ? 'Verbindungsprofil lokal gespeichert' : 'Noch kein Server verbunden'}
          subtitle={connection
            ? 'Der SSH-Zugang ist auf diesem PC gespeichert. Verbinde dich, um aktuelle Serverdaten abzurufen.'
            : 'Richte die Verbindung einmal ein. MCSC merkt sich Host, Benutzer und den lokalen Schlüsselverweis auf diesem PC.'}
        />
      )}
      {connected && !snapshot && <InlineNotification kind="info" lowContrast hideCloseButton title="Lade Serverstatus …" subtitle="Der Status wird sicher über die bestehende SSH-Verbindung abgerufen." />}

      <section className="overview-grid" aria-label="Serverstatus">
        <Tile className="hero-status-tile">
          <div className="tile-topline">
            <span className="tile-label">VERBINDUNG &amp; DIENST</span>
            {stateTag}
          </div>
          <div className="hero-status-content">
            <div className="status-icon-wrap"><Terminal size={24} /></div>
            <div>
              <h2>{profile?.name || connection?.label || DEFAULT_PROFILE}</h2>
              <p>{connected
                ? `${profile?.minecraft_version || 'Minecraft'}${profile?.loader_family ? ` · ${profile.loader_family}` : profile?.server_type ? ` · ${profile.server_type}` : ''} · ${profile?.server_dir || connection?.serverPath || DEFAULT_SERVER_PATH}`
                : connection ? `${connection.username}@${connection.host} · SSH ${connection.port}` : 'Füge deinen Ubuntu-Server hinzu, um Live-Daten abzurufen.'}</p>
            </div>
          </div>
          <div className="tile-divider" />
          <div className="status-action-row">
            <span className="connection-indicator"><span className={`status-dot${connected ? '' : ' status-dot--muted'}`} />{connected ? snapshot?.server.sub_state || 'SSH verbunden' : 'SSH-Verbindung ausstehend'}</span>
            {connected ? (
              <div className="server-action-buttons">
                {(serverState === 'stopped' || serverState === 'failed') && <Button kind="primary" size="sm" renderIcon={PlayFilled} disabled={Boolean(busyAction)} onClick={() => onServerAction('server.start')}>{busyAction === 'server.start' ? 'Startet …' : 'Server starten'}</Button>}
                {running && <Button kind="danger" size="sm" renderIcon={StopFilled} disabled={Boolean(busyAction)} onClick={() => onServerAction('server.stop')}>{busyAction === 'server.stop' ? 'Stoppt …' : 'Server stoppen'}</Button>}
                <Button kind="tertiary" size="sm" renderIcon={Restart} disabled={!running || Boolean(busyAction)} onClick={() => onServerAction('server.restart')}>{busyAction === 'server.restart' ? 'Startet neu …' : 'Neu starten'}</Button>
                <Button kind="ghost" size="sm" onClick={onRefresh} disabled={refreshing}>{refreshing ? 'Aktualisiere …' : 'Aktualisieren'}</Button>
              </div>
            ) : (
              <Button kind="tertiary" size="sm" onClick={onConnect}>{connection ? 'Verbindung verwalten' : 'Einrichtung starten'}</Button>
            )}
          </div>
        </Tile>

        <Tile className="metric-tile">
          <div className="metric-header"><span>SPIELER ONLINE</span><UserMultiple size={16} /></div>
          <div className="metric-value">{connected && snapshot?.players_available ? snapshot.players_online ?? 0 : '—'} <span>/ {connected ? snapshot?.max_players ?? '—' : '—'}</span></div>
          <p>{connected ? snapshot?.players_available ? 'Live über lokales RCON' : snapshot?.rcon_enabled ? 'Spielerliste noch nicht verfügbar' : 'RCON für Live-Spieler ausstehend' : 'Wird nach der Verbindung angezeigt'}</p>
        </Tile>
        <Tile className="metric-tile">
          <div className="metric-header"><span>SERVERPROZESSOR</span><Terminal size={16} /></div>
          <div className="metric-value metric-value--small">{connected ? serverState === 'unknown' ? 'Unbekannt' : serverState === 'running' ? 'Aktiv' : serverState === 'starting' ? 'Startet' : serverState === 'stopping' ? 'Stoppt' : serverState === 'failed' ? 'Fehler' : 'Inaktiv' : '—'}</div>
          <p>{connected && snapshot?.server.main_pid ? `PID ${snapshot.server.main_pid} · systemd` : 'Systemd-Status und Laufzeit'}</p>
        </Tile>
        <Tile className="metric-tile">
          <div className="metric-header"><span>ARBEITSSPEICHER</span><Settings size={16} /></div>
          <div className="metric-value">{typeof memory === 'number' ? (memory / 1024).toFixed(1) : '—'} <span>GB</span></div>
          <p>{connected ? `Limit ${profile?.memory_mb ? `${(profile.memory_mb / 1024).toFixed(1)} GB` : 'laut Profil'}` : 'Live-Auslastung des Serverprozesses'}</p>
        </Tile>
      </section>

      <section className="lower-grid">
        <Tile className="section-tile">
          <div className="section-title-row">
            <div><p className="eyebrow">SCHNELLZUGRIFF</p><h2>Was möchtest du tun?</h2></div>
            <Tag type={connected ? 'green' : 'cool-gray'}>{connected ? 'SSH verbunden' : 'Verbindung benötigt'}</Tag>
          </div>
          <div className="quick-action-grid">
            <button className={`quick-action${!connected ? ' quick-action--disabled' : ''}`} type="button" disabled={!connected || !['stopped', 'failed'].includes(serverState) || Boolean(busyAction)} onClick={() => onServerAction('server.start')}><span className="quick-action-icon"><PlayFilled size={20} /></span><span className="quick-action-copy"><strong>Server starten</strong><small>Mit EULA-Prüfung</small></span><span className="quick-action-arrow" aria-hidden="true">›</span></button>
            <button className={`quick-action${!connected ? ' quick-action--disabled' : ''}`} type="button" disabled={!connected || !running || Boolean(busyAction)} onClick={() => onServerAction('server.stop')}><span className="quick-action-icon"><StopFilled size={20} /></span><span className="quick-action-copy"><strong>Server stoppen</strong><small>Mit Bestätigung</small></span><span className="quick-action-arrow" aria-hidden="true">›</span></button>
            <button className={`quick-action${!connected ? ' quick-action--disabled' : ''}`} type="button" disabled={!connected || !running || Boolean(busyAction)} onClick={() => onServerAction('server.restart')}><span className="quick-action-icon"><Restart size={20} /></span><span className="quick-action-copy"><strong>Neu starten</strong><small>Geordnet über systemd</small></span><span className="quick-action-arrow" aria-hidden="true">›</span></button>
            <button className={`quick-action${!connected ? ' quick-action--disabled' : ''}`} type="button" disabled={!connected} onClick={() => onPage('files')}><span className="quick-action-icon"><FolderOpen size={20} /></span><span className="quick-action-copy"><strong>Dateien öffnen</strong><small>Im begrenzten Serverprofil</small></span><span className="quick-action-arrow" aria-hidden="true">›</span></button>
          </div>
        </Tile>
        <Tile className="section-tile profile-summary">
          <div className="section-title-row"><div><p className="eyebrow">MCSC-PROFIL</p><h2>{connection?.mcscProfile || DEFAULT_PROFILE}</h2></div><span className="profile-avatar" aria-hidden="true">M</span></div>
          <dl className="detail-list">
            <div><dt>Serverordner</dt><dd>{profile?.server_dir || connection?.serverPath || DEFAULT_SERVER_PATH}</dd></div>
            <div><dt>SSH-Ziel</dt><dd>{connection ? `${connection.username}@${connection.host}` : 'Noch nicht eingerichtet'}</dd></div>
            <div><dt>Spielwelt</dt><dd>{snapshot?.world_name || '—'}</dd></div>
            <div><dt>Java-Port</dt><dd>{profile?.java_port ?? '—'}</dd></div>
          </dl>
          <Button kind="ghost" renderIcon={Settings} onClick={onConnect}>Verbindung verwalten</Button>
        </Tile>
      </section>

      <Tile className="section-tile page-tile console-tile">
        <div className="section-title-row"><div><p className="eyebrow">SYSTEMD · JOURNALCTL</p><h2>Serverprotokoll</h2></div><Button kind="ghost" size="sm" onClick={onRefresh} disabled={!connected || refreshing}>{refreshing ? 'Lädt …' : 'Protokoll aktualisieren'}</Button></div>
        {logs.length ? <pre className="server-log" aria-label="Letzte Serverlog-Zeilen">{logs.slice(-120).join('\n')}</pre> : <p className="muted-copy">{connected ? 'Noch keine Logzeilen geladen.' : 'Verbinde den Server, um die letzten Logzeilen zu lesen.'}</p>}
        {snapshot?.captured_at && <p className="data-timestamp">Zuletzt aktualisiert: {formatDate(snapshot.captured_at)}</p>}
      </Tile>
    </>
  );
}

function ConnectionPage({
  initial,
  connected,
  onConnected,
}: {
  initial: ConnectionProfile | null;
  connected: boolean;
  onConnected: (profile: ConnectionProfile, result: BridgeConnectionResult) => void;
}) {
  const [form, setForm] = useState<ConnectionProfile>(initial ?? initialConnection);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [keySource, setKeySource] = useState<KeySource>(form.keySource);
  const [passphrase, setPassphrase] = useState('');
  const [password, setPassword] = useState('');
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    setForm(initial ?? initialConnection);
    setKeySource(initial?.keySource ?? 'system-agent');
    setPassphrase('');
    setPassword('');
    setNeedsPassphrase(false);
  }, [initial]);

  const update = <K extends keyof ConnectionProfile,>(key: K, value: ConnectionProfile[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setFormError('');
    setNotice(null);
  };

  const selectKey = async () => {
    if (!window.mcsc) {
      setNotice({ kind: 'info', title: 'Schlüsseldateien wählst du in der installierten Desktop-App aus.', subtitle: 'Die Webvorschau kann aus Sicherheitsgründen keine lokalen SSH-Schlüssel öffnen.' });
      return;
    }
    try {
      const selected = await window.mcsc.choosePrivateKey();
      if (selected) update('keyPath', selected);
    } catch (error) {
      setFormError(errorText(error));
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const host = form.host.trim();
    const username = form.username.trim();
    const label = form.label.trim();
    const mcscProfile = form.mcscProfile.trim();
    const serverPath = form.serverPath.trim();
    if (!label || !host || !username || !mcscProfile || !serverPath) {
      setFormError('Bitte fülle Servername, Host/Alias, SSH-Benutzer, MCSC-Profil und Serverpfad aus.');
      return;
    }
    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(username)) {
      setFormError('Der SSH-Benutzername darf Buchstaben, Ziffern, Punkt, Unterstrich und Bindestrich enthalten.');
      return;
    }
    if (!/^[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]{0,251}[a-zA-Z0-9_])?$/.test(host) && !/^\[[0-9a-fA-F:.]+\]$/.test(host)) {
      setFormError('Verwende einen Hostnamen, eine IP-Adresse oder einen Alias aus ~/.ssh/config (keine Befehle oder Benutzer@Host-Form).');
      return;
    }
    if (!Number.isInteger(form.port) || form.port < 1 || form.port > 65535) {
      setFormError('Der SSH-Port muss zwischen 1 und 65535 liegen.');
      return;
    }
    if (!serverPath.startsWith('/') || serverPath.split('/').includes('..')) {
      setFormError('Der Serverpfad muss absolut sein und darf kein „..“ enthalten.');
      return;
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mcscProfile)) {
      setFormError('Das MCSC-Profil muss ein gültiger Profil-Slug sein, zum Beispiel eriks-server.');
      return;
    }
    if (keySource === 'key-file' && !form.keyPath) {
      setFormError('Wähle zuerst eine lokale Schlüsseldatei aus. Der Schlüsselinhalt wird nicht in die App kopiert.');
      return;
    }
    if (keySource === 'password' && password.length === 0) {
      setFormError('Gib das SSH-Anmeldepasswort ein. Es wird nicht gespeichert.');
      return;
    }

    const cleaned: ConnectionProfile = { ...form, label, host, username, mcscProfile, serverPath, keySource };
    setBusy(true);
    setNotice(null);
    try {
      if (!window.mcsc) {
        setNotice({ kind: 'info', title: 'Webvorschau: SSH ist hier nicht verfügbar.', subtitle: 'In der installierten Desktop-App wird der Hostschlüssel geprüft, eine SSH-Verbindung geöffnet und das MCSC-Profil abgeglichen.' });
        return;
      }
      const credentials: SshCredentials | undefined = keySource === 'password'
        ? { password }
        : passphrase ? { keyPassphrase: passphrase } : undefined;
      const result = await window.mcsc.connectToServer(cleaned, credentials);
      if (!result.ok) {
        const message = result.error || 'Die SSH-Verbindung konnte nicht aufgebaut werden.';
        setFormError(message);
        if (/encrypted|passphrase|private key|decrypt/i.test(message)) setNeedsPassphrase(true);
        return;
      }
      setPassphrase('');
      setPassword('');
      setNeedsPassphrase(false);
      onConnected(cleaned, result);
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-heading">
        <div><p className="eyebrow">EINMAL EINRICHTEN</p><h1>Server verbinden</h1><p className="page-lede">Host und SSH-Zugang einmal speichern. Die App prüft den Server-Fingerabdruck und verwendet das Profil bei künftigen Sitzungen wieder.</p></div>
        {connected ? <Tag type="green" renderIcon={CheckmarkFilled}>Verbunden</Tag> : initial && <Tag type="blue">Profil gespeichert</Tag>}
      </div>

      <div className="connection-layout">
        <Tile className="form-tile">
          <div className="form-intro"><span className="form-intro-icon"><Terminal size={22} /></span><div><h2>SSH-Verbindung</h2><p>Verbindung direkt über SSH, ohne zusätzlichen Port oder Agent auf Ubuntu.</p></div></div>
          {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
          {formError && <InlineNotification kind="error" lowContrast hideCloseButton title="Verbindung nicht hergestellt" subtitle={formError} />}
          <form className="connection-form" onSubmit={submit}>
            <div className="form-row form-row--two">
              <TextInput id="connection-label" labelText="Anzeigename" helperText="Nur in MCSC sichtbar, z. B. Eriks Server" value={form.label} onChange={(event) => update('label', event.target.value)} autoComplete="off" />
              <TextInput id="mcsc-profile" labelText="MCSC-Profil" helperText="Serverprofil auf Ubuntu" value={form.mcscProfile} onChange={(event) => update('mcscProfile', event.target.value)} autoComplete="off" />
            </div>
            <div className="form-row form-row--host">
              <TextInput id="connection-host" labelText="Servername, IP oder SSH-Alias" placeholder="z. B. mc.example.net oder mc-ubuntu" helperText="Einfache Host-Aliase und Identitätsdateien aus ~/.ssh/config werden gelesen." value={form.host} onChange={(event) => update('host', event.target.value)} autoComplete="off" required />
              <TextInput id="connection-port" labelText="SSH-Port" type="number" min={1} max={65535} value={String(form.port)} onChange={(event) => update('port', Number(event.target.value))} autoComplete="off" />
            </div>
            <TextInput id="connection-user" labelText="Ubuntu-Benutzername für SSH" placeholder="z. B. erik" helperText="Wird anstelle des Users aus der SSH-Konfiguration verwendet." value={form.username} onChange={(event) => update('username', event.target.value)} autoComplete="username" required />
            <TextInput id="connection-path" labelText="Serverordner auf Ubuntu" helperText="Muss genau zum ausgewählten MCSC-Profil passen." value={form.serverPath} onChange={(event) => update('serverPath', event.target.value)} autoComplete="off" required />
            <Select id="connection-key-source" labelText="SSH-Anmeldemethode" helperText="SSH-Passwort und Schlüssel-Passphrase werden nur im Arbeitsspeicher gehalten und nie im Verbindungsprofil gespeichert. Agent-Schlüssel mit ssh-add -l prüfen." value={keySource} onChange={(event) => { const value = event.target.value as KeySource; setKeySource(value); setPassphrase(''); setPassword(''); setNeedsPassphrase(false); update('keySource', value); }}>
              <SelectItem value="system-agent" text="OpenSSH-Agent oder Schlüssel aus ~/.ssh/config / ~/.ssh/" />
              <SelectItem value="key-file" text="Lokale Schlüsseldatei auswählen" />
              <SelectItem value="password" text="SSH-Passwort verwenden" />
            </Select>
            {keySource === 'key-file' && <div className="key-picker-row"><div className="key-file-name">{form.keyPath || 'Noch keine Schlüsseldatei ausgewählt'}</div><Button kind="tertiary" type="button" onClick={selectKey}>Schlüsseldatei auswählen</Button></div>}
            {keySource === 'password' && <TextInput id="ssh-login-password" type="password" labelText="SSH-Anmeldepasswort" helperText="Wird nur für diese Verbindung verwendet und niemals im Profil gespeichert." value={password} onChange={(event) => { setPassword(event.target.value); setFormError(''); }} autoComplete="off" required />}
            {needsPassphrase && keySource !== 'password' && <TextInput id="ssh-key-passphrase" type="password" labelText="Passphrase des lokalen SSH-Schlüssels" helperText="Wird nur für diesen Anmeldeversuch im Arbeitsspeicher gehalten und nie gespeichert." value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="off" />}
            <div className="hostkey-note"><WarningAlt size={18} /><p>Beim ersten Verbinden musst du den SSH-Fingerabdruck außerhalb der App prüfen. Ein geänderter Fingerabdruck wird blockiert.</p></div>
            <div className="form-actions"><Button kind="primary" type="submit" disabled={busy}>{busy ? 'SSH-Verbindung wird aufgebaut …' : 'Profil speichern &amp; verbinden'}</Button><p>Keine Schlüssel, Passphrasen oder Zugangsdaten im Chat teilen.</p></div>
          </form>
        </Tile>

        <aside className="connection-aside">
          <Tile className="aside-tile"><p className="eyebrow">SO LÄUFT ES</p><ol className="setup-steps"><li><span>1</span><div><strong>Einmal eintragen</strong><small>SSH-Alias oder Host, Benutzer und MCSC-Profil angeben.</small></div></li><li><span>2</span><div><strong>Serveridentität prüfen</strong><small>Den SHA-256-Fingerabdruck mit einer vertrauenswürdigen Quelle vergleichen.</small></div></li><li><span>3</span><div><strong>Sicher verbinden</strong><small>SSH-Schlüssel oder SSH-Passwort nutzen; Zugangsdaten bleiben lokal.</small></div></li></ol></Tile>
          <Tile className="security-note"><div className="security-note-icon"><WarningAlt size={20} /></div><div><h3>SSH bleibt lokal</h3><p>Die App startet nur den MCSC-CLI-Befehl über die authentifizierte SSH-Sitzung. Es wird kein zusätzlicher öffentlicher Server-Port geöffnet.</p></div></Tile>
        </aside>
      </div>
    </>
  );
}

function AppearancePage({ selectedPair, onChoose }: { selectedPair: ThemePair | null; onChoose: (pair: ThemePair) => void }) {
  return (
    <>
      <div className="page-heading"><div><p className="eyebrow">CARBON · VISUELLE VORSCHAU</p><h1>Hell &amp; dunkel</h1><p className="page-lede">{selectedPair ? `Ausgewählt: ${selectedPair === 'white-g100' ? 'White / G100' : 'G10 / G90'}. Du kannst das Paar jederzeit wechseln.` : 'Vergleiche zwei offizielle Carbon-Theme-Paare.'}</p></div><Tag type="cool-gray">{selectedPair ? 'Vorschau gewählt' : 'Auswahl offen'}</Tag></div>
      <InlineNotification kind="info" lowContrast hideCloseButton title="Erst ansehen, dann auswählen" subtitle="White/G100 ist das voreingestellte Theme-Paar. Der Mond-/Sonnenknopf oben schaltet die große Vorschau um." />
      <div className="theme-pair-grid">
        <ThemePairCard title="White + G100" detail="Klares Weiß für den hellen Modus, tiefes Schwarz für den dunklen Modus." light="white" dark="g100" selected={selectedPair === 'white-g100'} onChoose={() => onChoose('white-g100')} />
        <ThemePairCard title="G10 + G90" detail="Sanft abgetöntes Hellgrau und ein ausgewogenes, dunkles Grau." light="g10" dark="g90" selected={selectedPair === 'g10-g90'} onChoose={() => onChoose('g10-g90')} />
      </div>
      <div className="carbon-note"><span>CARBON DESIGN SYSTEM</span><p>Die hellen Ebenen wechseln zwischen Weiß und G10; dunkle Ebenen werden gestaffelt heller. MCSC verwendet die offiziellen Carbon-Komponenten und Themes.</p></div>
    </>
  );
}

function ThemePairCard({ title, detail, light, dark, selected, onChoose }: { title: string; detail: string; light: 'white' | 'g10'; dark: 'g90' | 'g100'; selected: boolean; onChoose: () => void }) {
  return (
    <Tile className={`theme-pair-card${selected ? ' theme-pair-card--selected' : ''}`}>
      <div className="theme-card-heading"><div><p className="eyebrow">THEME-PAAR</p><h2>{title}</h2><p>{detail}</p></div>{selected && <Tag type="green" renderIcon={CheckmarkFilled}>Ausgewählt</Tag>}</div>
      <div className="mini-theme-grid"><MiniDashboard theme={light} label="Hell" /><MiniDashboard theme={dark} label="Dunkel" /></div>
      <Button kind={selected ? 'secondary' : 'tertiary'} onClick={onChoose}>{selected ? 'Dieses Paar verwenden' : 'Dieses Paar auswählen'}</Button>
    </Tile>
  );
}

function MiniDashboard({ theme, label }: { theme: 'white' | 'g10' | 'g90' | 'g100'; label: string }) {
  return (
    <Theme theme={theme} className={`mini-dashboard mini-dashboard--${theme}`}>
      <div className="mini-dashboard-top"><span className="mini-mark">M</span><span>MCSC DASHBOARD</span><Tag type="green">Läuft</Tag></div>
      <div className="mini-dashboard-body"><div><small>{label} · SERVERSTATUS</small><strong>eriks-server</strong><span className="mini-muted">1.21.4 · Fabric</span></div><div className="mini-stats"><div><small>SPIELER</small><b>4 <i>/ 20</i></b></div><div><small>RAM</small><b>3.2 <i>GB</i></b></div></div><div className="mini-line"><span /><span /><span /></div><div className="mini-footer"><span className="mini-dot" />SSH verbunden <button type="button">Verwalten</button></div></div>
    </Theme>
  );
}

function PlayersPage({ connected, snapshot }: { connected: boolean; snapshot: Snapshot | null }) {
  const [state, setState] = useState<PlayerState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [player, setPlayer] = useState('');
  const [addAction, setAddAction] = useState('whitelist_add');

  const refresh = async () => {
    if (!window.mcsc || !connected) return;
    setLoading(true);
    try {
      const [live, permissions] = await Promise.all([
        bridgeCall<{ available: boolean; online: string[]; reason?: string }>('players.list'),
        bridgeCall<Record<string, unknown>>('players.permissions'),
      ]);
      setState({
        available: live.available,
        online: Array.isArray(live.online) ? live.online : [],
        reason: live.reason,
        operators: getStoredArray(permissions.operators),
        whitelist: getStoredArray(permissions.whitelist),
        banned_players: getStoredArray(permissions.banned_players),
        rcon_enabled: permissions.rcon_enabled === true,
        server_running: permissions.server_running === true,
      });
      setNotice(null);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Spielerdaten konnten nicht geladen werden', subtitle: errorText(error) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (connected) void refresh(); else setState(null); }, [connected]);

  const run = async (action: string, selectedPlayer?: string) => {
    if (!connected || !window.mcsc) return;
    const label = action.replaceAll('_', ' ');
    const description = selectedPlayer ? `${label} für „${selectedPlayer}“` : label;
    if (!window.confirm(`Spieleraktion ausführen?\n\n${description}\n\nDie Änderung wird direkt an den Minecraft-Server gesendet.`)) return;
    setBusy(true);
    try {
      const result = await bridgeCall<{ response?: string }>('players.permission_action', { action, ...(selectedPlayer ? { player: selectedPlayer } : {}), confirmed: true });
      setNotice({ kind: 'success', title: 'Spieleraktion ausgeführt', subtitle: result.response || 'Die Serverantwort wurde empfangen.' });
      await refresh();
    } catch (error) {
      setNotice({ kind: 'error', title: 'Spieleraktion fehlgeschlagen', subtitle: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const enableRcon = async () => {
    if (!window.confirm('Lokales RCON für MCSC einrichten?\n\nRCON wird ausschließlich an 127.0.0.1 gebunden. Es wird kein öffentlicher Port geöffnet. Der Server muss gestoppt sein und anschließend neu gestartet werden.')) return;
    setBusy(true);
    try {
      await bridgeCall('rcon.enable', { confirmed: true });
      setNotice({ kind: 'success', title: 'Lokales RCON wurde eingerichtet', subtitle: 'Die Änderung wird beim nächsten Serverstart aktiv. MCSC öffnet keinen zusätzlichen Server-Port.' });
      await refresh();
    } catch (error) {
      setNotice({ kind: 'error', title: 'RCON konnte nicht eingerichtet werden', subtitle: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const submitPlayer = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const clean = player.trim();
    if (!/^[A-Za-z0-9_]{1,16}$/.test(clean)) {
      setNotice({ kind: 'error', title: 'Ungültiger Spielername', subtitle: 'Ein Minecraft-Java-Spielername muss 1 bis 16 Buchstaben, Ziffern oder Unterstriche enthalten.' });
      return;
    }
    void run(addAction, clean).then(() => setPlayer(''));
  };

  const operators = new Set((state?.operators || []).map((item) => playerName(item).toLowerCase()));
  const whitelist = new Set((state?.whitelist || []).map((item) => playerName(item).toLowerCase()));
  const online = state?.online || [];
  const permissionsReady = connected && state?.rcon_enabled === true && state.server_running === true;
  const rconSupported = snapshot?.profile.server_type === 'vanilla' || snapshot?.profile.server_type === 'fabric';
  const whitelistOn = snapshot?.whitelist_enabled === true;

  return (
    <>
      <div className="page-heading"><div><p className="eyebrow">SPIELER &amp; RECHTE</p><h1>Spielerverwaltung</h1><p className="page-lede">Online-Spieler, Operatorrechte, Whitelist und Moderation.</p></div><Button kind="tertiary" onClick={() => void refresh()} disabled={!connected || loading}>{loading ? 'Lädt …' : 'Aktualisieren'}</Button></div>
      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && <InlineNotification kind="info" lowContrast hideCloseButton title="Wartet auf SSH-Verbindung" subtitle="Verbinde den Server, um Spielerliste und Berechtigungen zu laden." />}
      {connected && state && !state.rcon_enabled && (rconSupported ? <InlineNotification kind="warning" lowContrast hideCloseButton title="Lokales RCON ist noch nicht aktiviert" subtitle={state.server_running ? 'Stoppe den Server und richte RCON hier ein; die Änderung wird beim nächsten Start aktiv.' : 'RCON wird nur an 127.0.0.1 gebunden. Aktiviere es, starte den Server neu und lade danach die Spieler neu.'} /> : <InlineNotification kind="warning" lowContrast hideCloseButton title="Spieleraktionen sind für diesen Servertyp noch nicht freigeschaltet" subtitle="Lokales RCON wird derzeit für Vanilla- und Fabric-Serverprofile unterstützt. Spielerlisten aus den JSON-Dateien bleiben sichtbar." />)}
      <Tile className="section-tile page-tile">
        <div className="section-title-row"><div><p className="eyebrow">LIVE-SPIELER</p><h2>Online-Spieler</h2></div><Tag type={online.length ? 'green' : 'cool-gray'}>{connected ? `${online.length} online` : 'Nicht verbunden'}</Tag></div>
        {!connected ? <div className="empty-state empty-state--compact"><span className="empty-icon"><UserMultiple size={24} /></span><h3>Noch keine Live-Daten</h3><p>Verbinde deinen Server, um Online-Spieler und Minecraft-Rechte zu sehen.</p></div> : online.length ? <div className="player-list">{online.map((name) => <div className="player-row" key={name}><strong>{name}</strong><div className="player-row-actions"><Tag type="green">Online</Tag><Button kind="ghost" size="sm" disabled={busy || !permissionsReady} onClick={() => void run(operators.has(name.toLowerCase()) ? 'operator_remove' : 'operator_add', name)}>{operators.has(name.toLowerCase()) ? 'De-OP' : 'OP'}</Button><Button kind="ghost" size="sm" disabled={busy || !permissionsReady} onClick={() => void run(whitelist.has(name.toLowerCase()) ? 'whitelist_remove' : 'whitelist_add', name)}>{whitelist.has(name.toLowerCase()) ? 'Whitelist entfernen' : 'Whitelist'}</Button><Button kind="ghost" size="sm" disabled={busy || !permissionsReady} onClick={() => void run('kick', name)}>Kicken</Button><Button kind="danger--ghost" size="sm" disabled={busy || !permissionsReady} onClick={() => void run('ban', name)}>Bannen</Button></div></div>)}</div> : <div className="empty-state empty-state--compact"><span className="empty-icon"><UserMultiple size={24} /></span><h3>{state?.server_running ? 'Keine Spieler online' : 'Server ist gestoppt'}</h3><p>{state?.reason || 'Wenn sich ein Spieler anmeldet, erscheint er hier.'}</p></div>}
        {state?.reason && !state.rcon_enabled && <p className="muted-copy">{state.reason}</p>}
      </Tile>

      <div className="players-management-grid">
        <Tile className="section-tile page-tile">
          <div className="section-title-row"><div><p className="eyebrow">RECHTE</p><h2>Spieler hinzufügen</h2></div><Tag type={whitelistOn ? 'green' : 'cool-gray'}>Whitelist {whitelistOn ? 'an' : 'aus'}</Tag></div>
          <form className="player-add-form" onSubmit={submitPlayer}>
            <TextInput id="player-name" labelText="Minecraft-Spielername" placeholder="Spielername" value={player} onChange={(event) => setPlayer(event.target.value)} autoComplete="off" maxLength={16} />
            <Select id="player-add-action" labelText="Aktion" value={addAction} onChange={(event) => setAddAction(event.target.value)}>
              <SelectItem value="operator_add" text="Als Operator hinzufügen" />
              <SelectItem value="whitelist_add" text="Zur Whitelist hinzufügen" />
              <SelectItem value="ban" text="Bannen" />
            </Select>
            <Button kind="primary" type="submit" renderIcon={Add} disabled={!permissionsReady || busy}>Aktion ausführen</Button>
          </form>
          <div className="whitelist-control"><p>Serverweite Whitelist</p><Button kind={whitelistOn ? 'secondary' : 'tertiary'} disabled={!permissionsReady || busy} onClick={() => void run(whitelistOn ? 'whitelist_disable' : 'whitelist_enable')}>{whitelistOn ? 'Whitelist ausschalten' : 'Whitelist einschalten'}</Button></div>
          {connected && state && !state.rcon_enabled && rconSupported && <Button kind="tertiary" disabled={busy || state.server_running} onClick={() => void enableRcon()}>{busy ? 'Richte RCON ein …' : 'Lokales RCON einrichten'}</Button>}
        </Tile>
        <Tile className="section-tile page-tile"><div className="section-title-row"><div><p className="eyebrow">OPERATORRECHTE</p><h2>Operatoren</h2></div><Tag type="cool-gray">{state?.operators.length || 0}</Tag></div><PlayerRecordList records={state?.operators || []} empty="Noch keine Operatoren gespeichert." actionLabel="De-OP" disabled={busy || !permissionsReady} onAction={(name) => void run('operator_remove', name)} /></Tile>
        <Tile className="section-tile page-tile"><div className="section-title-row"><div><p className="eyebrow">ZUGANGSLISTE</p><h2>Whitelist</h2></div><Tag type="cool-gray">{state?.whitelist.length || 0}</Tag></div><PlayerRecordList records={state?.whitelist || []} empty="Die Whitelist ist leer." actionLabel="Entfernen" disabled={busy || !permissionsReady} onAction={(name) => void run('whitelist_remove', name)} /></Tile>
        <Tile className="section-tile page-tile"><div className="section-title-row"><div><p className="eyebrow">MODERATION</p><h2>Gesperrte Spieler</h2></div><Tag type="red">{state?.banned_players.length || 0}</Tag></div><PlayerRecordList records={state?.banned_players || []} empty="Keine gesperrten Spieler." actionLabel="Entbannen" disabled={busy || !permissionsReady} onAction={(name) => void run('pardon', name)} /></Tile>
      </div>
    </>
  );
}

function PlayerRecordList({ records, empty, actionLabel, disabled, onAction }: { records: PlayerRecord[]; empty: string; actionLabel: string; disabled: boolean; onAction: (name: string) => void }) {
  if (!records.length) return <p className="muted-copy">{empty}</p>;
  return <ul className="simple-record-list">{records.map((record, index) => <li key={`${playerName(record)}-${index}`}><span><strong>{playerName(record)}</strong>{record.uuid && <small>{String(record.uuid)}</small>}</span><Button kind="ghost" size="sm" disabled={disabled} onClick={() => onAction(playerName(record))}>{actionLabel}</Button></li>)}</ul>;
}

function FilesPage({ connection, connected, snapshot }: { connection: ConnectionProfile | null; connected: boolean; snapshot: Snapshot | null }) {
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [trash, setTrash] = useState<TrashEntry[]>([]);
  const [showTrash, setShowTrash] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editor, setEditor] = useState<FileEditorState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const safeToModify = connected && snapshot?.server.state === 'stopped';

  const refresh = async (path = currentPath) => {
    if (!connected) return;
    setLoading(true);
    try {
      const result = await bridgeCall<{ path: string; entries: DirectoryEntry[] }>('files.list', { path });
      setCurrentPath(result.path || '');
      setEntries(Array.isArray(result.entries) ? result.entries : []);
      setNotice(null);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Ordner konnte nicht geladen werden', subtitle: errorText(error) });
    } finally {
      setLoading(false);
    }
  };

  const refreshTrash = async () => {
    try {
      const result = await bridgeCall<{ items: TrashEntry[] }>('files.trash.list');
      setTrash(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Papierkorb konnte nicht geladen werden', subtitle: errorText(error) });
    }
  };

  useEffect(() => { setCurrentPath(''); if (connected) void refresh(''); else setEntries([]); }, [connected]);

  const openEditor = async (filePath: string) => {
    setBusy(`read:${filePath}`);
    try {
      const result = await bridgeCall<{ path: string; content: string; sha256: string }>('files.read', { path: filePath });
      setEditor({ path: result.path, content: result.content, sha256: result.sha256 });
      setNotice(null);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Textdatei konnte nicht geöffnet werden', subtitle: errorText(error) });
    } finally {
      setBusy('');
    }
  };

  const saveEditor = async () => {
    if (!editor || !safeToModify) return;
    setBusy(`write:${editor.path}`);
    try {
      const result = await bridgeCall<{ path: string; backup_path?: string | null; sha256: string }>('files.write', { path: editor.path, content: editor.content, expected_sha256: editor.sha256 });
      setEditor({ ...editor, sha256: result.sha256 });
      setNotice({ kind: 'success', title: 'Textdatei sicher gespeichert', subtitle: result.backup_path ? `Vorherige Version gesichert unter ${result.backup_path}` : 'Es wurde eine neue Datei erstellt.' });
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Textdatei konnte nicht gespeichert werden', subtitle: errorText(error) });
    } finally {
      setBusy('');
    }
  };

  const createFolder = async () => {
    const name = window.prompt('Name des neuen Ordners (relativ zum aktuellen Ordner):');
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const destination = currentPath ? `${currentPath}/${trimmed}` : trimmed;
    setBusy('mkdir');
    try {
      await bridgeCall('files.mkdir', { path: destination });
      setNotice({ kind: 'success', title: 'Ordner angelegt', subtitle: destination });
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Ordner konnte nicht angelegt werden', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const createTextFile = async () => {
    const name = window.prompt('Name der neuen UTF-8-Textdatei, zum Beispiel server.properties.example:');
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const filePath = currentPath ? `${currentPath}/${trimmed}` : trimmed;
    setBusy('new-file');
    try {
      const result = await bridgeCall<{ sha256: string }>('files.write', { path: filePath, content: '' });
      setEditor({ path: filePath, content: '', sha256: result.sha256 });
      setNotice({ kind: 'success', title: 'Neue Textdatei angelegt', subtitle: filePath });
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Datei konnte nicht angelegt werden', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const renameEntry = async (entry: DirectoryEntry) => {
    const initial = entry.name;
    const value = window.prompt('Neuer relativer Pfad (für Verschieben z. B. ordner/datei.txt):', initial);
    if (value === null) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const destination = trimmed.includes('/') || !currentPath ? trimmed : `${currentPath}/${trimmed}`;
    setBusy(`rename:${entry.path}`);
    try {
      await bridgeCall('files.rename', { path: entry.path, destination });
      setNotice({ kind: 'success', title: 'Element verschoben/umbenannt', subtitle: `${entry.path} → ${destination}` });
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Element konnte nicht verschoben werden', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const deleteEntry = async (entry: DirectoryEntry) => {
    if (!window.confirm(`„${entry.path}“ in den wiederherstellbaren Papierkorb verschieben?\n\nDie Datei wird nicht endgültig gelöscht. Interne Sicherungen können nicht entfernt werden.`)) return;
    setBusy(`delete:${entry.path}`);
    try {
      await bridgeCall('files.delete', { path: entry.path, confirmed: true });
      setNotice({ kind: 'success', title: 'In den Papierkorb verschoben', subtitle: entry.path });
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Element konnte nicht gelöscht werden', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const restoreTrash = async (item: TrashEntry) => {
    if (!window.confirm(`„${item.original_path}“ am ursprünglichen Ort wiederherstellen?\n\nWenn dort bereits ein Element liegt, wird es nicht überschrieben.`)) return;
    setBusy(`restore:${item.id}`);
    try {
      await bridgeCall('files.restore', { trash_id: item.id, confirmed: true });
      setNotice({ kind: 'success', title: 'Element wiederhergestellt', subtitle: item.original_path });
      await Promise.all([refresh(currentPath), refreshTrash()]);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Element konnte nicht wiederhergestellt werden', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const uploadFiles = async (files: FileList | File[]) => {
    if (!safeToModify || !window.mcsc || files.length === 0) return;
    const selected = Array.from(files);
    setBusy('upload');
    setProgress(0);
    try {
      for (let fileIndex = 0; fileIndex < selected.length; fileIndex += 1) {
        const file = selected[fileIndex];
        if (!file.name || file.name.includes('/') || file.name.includes('\\') || file.name === '.' || file.name === '..') throw new Error(`Ungültiger Dateiname: ${file.name}`);
        if (file.size > 1024 * 1024 * 1024) throw new Error(`${file.name} überschreitet das Uploadlimit von 1 GiB.`);
        const destination = currentPath ? `${currentPath}/${file.name}` : file.name;
        const exists = entries.some((entry) => entry.name === file.name);
        const overwrite = exists ? window.confirm(`„${destination}“ existiert bereits. Soll die vorhandene Datei nach einer Sicherung überschrieben werden?`) : false;
        if (exists && !overwrite) continue;

        const hasher = sha256.create();
        for (let offset = 0; offset < file.size; offset += TRANSFER_CHUNK_BYTES) {
          const bytes = new Uint8Array(await file.slice(offset, offset + TRANSFER_CHUNK_BYTES).arrayBuffer());
          hasher.update(bytes);
          setProgress((fileIndex + Math.min(0.15, (offset / Math.max(file.size, 1)) * 0.15)) / selected.length);
        }
        const checksum = Array.from(hasher.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
        const started = await bridgeCall<{ upload_id: string; chunk_bytes: number }>('files.upload.begin', { path: destination, size: file.size, sha256: checksum, overwrite });
        let offset = 0;
        try {
          const chunkSize = Math.max(1, Math.min(TRANSFER_CHUNK_BYTES, started.chunk_bytes || TRANSFER_CHUNK_BYTES));
          while (offset < file.size) {
            const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer());
            const written = await bridgeCall<{ received: number }>('files.upload.chunk', { upload_id: started.upload_id, offset, data: bytesToBase64(bytes) });
            offset = written.received;
            setProgress((fileIndex + 0.15 + 0.85 * offset / Math.max(file.size, 1)) / selected.length);
          }
          const result = await bridgeCall<{ backup_path?: string | null }>('files.upload.finish', { upload_id: started.upload_id });
          setNotice({ kind: 'success', title: `${file.name} hochgeladen`, subtitle: result.backup_path ? `Vorherige Datei gesichert unter ${result.backup_path}` : 'SHA-256-Prüfung erfolgreich.' });
        } catch (error) {
          try { await bridgeCall('files.upload.cancel', { upload_id: started.upload_id }); } catch { /* The remote session may already have been removed. */ }
          throw error;
        }
      }
      setProgress(1);
      await refresh(currentPath);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Upload fehlgeschlagen', subtitle: errorText(error) });
    } finally {
      setBusy('');
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const downloadEntry = async (entry: DirectoryEntry) => {
    if (!connected || !window.mcsc) return;
    setBusy(`download:${entry.path}`);
    setProgress(0);
    let downloadId = '';
    let transferId = '';
    try {
      const started = await bridgeCall<{ download_id: string; name: string; size: number; sha256: string; chunk_bytes: number }>('files.download.begin', { path: entry.path });
      downloadId = started.download_id;
      const local = await window.mcsc.beginLocalDownload(started.name, started.size, started.sha256);
      if (!local) {
        await bridgeCall('files.download.finish', { download_id: downloadId });
        return;
      }
      transferId = local.transfer_id;
      let offset = 0;
      const chunkSize = Math.max(1, Math.min(TRANSFER_CHUNK_BYTES, started.chunk_bytes || TRANSFER_CHUNK_BYTES));
      while (offset < started.size) {
        const response = await bridgeCall<{ data: string }>('files.download.chunk', { download_id: downloadId, offset, size: chunkSize });
        const received = await window.mcsc.writeLocalDownloadChunk(transferId, offset, response.data);
        const decoded = Math.max(0, Math.floor(response.data.length * 3 / 4) - (response.data.endsWith('==') ? 2 : response.data.endsWith('=') ? 1 : 0));
        offset = received.received || (offset + decoded);
        setProgress(started.size ? offset / started.size : 1);
      }
      const saved = await window.mcsc.finishLocalDownload(transferId, started.sha256);
      transferId = '';
      await bridgeCall('files.download.finish', { download_id: downloadId });
      downloadId = '';
      setNotice({ kind: 'success', title: 'Download abgeschlossen', subtitle: `${started.name} · ${formatBytes(saved.size)} · SHA-256 geprüft` });
    } catch (error) {
      if (transferId) try { await window.mcsc.cancelLocalDownload(transferId); } catch { /* Ignore cleanup errors. */ }
      if (downloadId) try { await bridgeCall('files.download.finish', { download_id: downloadId }); } catch { /* The remote session may already be gone. */ }
      setNotice({ kind: 'error', title: 'Download fehlgeschlagen', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const breadcrumbs = currentPath ? currentPath.split('/') : [];
  const parentPath = currentPath.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : '';

  return (
    <>
      <div className="page-heading"><div><p className="eyebrow">DATEIVERWALTUNG</p><h1>Serverdateien</h1><p className="page-lede">Dateien übertragen und verwalten, begrenzt auf das MCSC-Serverprofil. Symlinks werden nicht verfolgt.</p></div><div className="page-heading-actions"><Button kind="primary" renderIcon={Add} disabled={!safeToModify || Boolean(busy)} onClick={() => inputRef.current?.click()}>Dateien hochladen</Button><Button kind="tertiary" disabled={!connected || Boolean(busy)} onClick={() => { setShowTrash((value) => !value); if (!showTrash) void refreshTrash(); }}>{showTrash ? 'Dateien' : 'Papierkorb'}</Button></div></div>
      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && <InlineNotification kind="info" lowContrast hideCloseButton title="Wartet auf SSH-Verbindung" subtitle="Der Dateimanager wird erst nach einer sicheren Verbindung geladen." />}
      {connected && snapshot && snapshot.server.state !== 'stopped' && <InlineNotification kind="warning" lowContrast hideCloseButton title="Serverdateien sind schreibgeschützt" subtitle="Änderungen sind nur bei sicher gestopptem systemd-Dienst verfügbar. Lesen und Herunterladen bleiben erlaubt." />}
      <input ref={inputRef} className="visually-hidden-input" type="file" multiple disabled={!safeToModify} onChange={(event) => { if (event.target.files) void uploadFiles(event.target.files); }} aria-label="Dateien zum Server hochladen" />
      {editor ? (
        <Tile className="section-tile file-editor-tile">
          <div className="section-title-row"><div><p className="eyebrow">UTF-8-TEXTEDITOR</p><h2>{editor.path}</h2></div><div className="file-editor-actions"><Button kind="primary" disabled={!safeToModify || Boolean(busy)} onClick={() => void saveEditor()}>{busy === `write:${editor.path}` ? 'Speichert …' : 'Speichern &amp; sichern'}</Button><Button kind="ghost" onClick={() => setEditor(null)}>Schließen</Button></div></div>
          <InlineNotification kind="info" lowContrast hideCloseButton title="Sicheres Speichern" subtitle="Vorhandene Dateien werden nur gespeichert, wenn sie seit dem Öffnen unverändert sind. Die vorherige Version wird automatisch gesichert." />
          <TextArea id="file-editor-content" labelText="Dateiinhalt (UTF-8)" rows={22} value={editor.content} onChange={(event) => setEditor({ ...editor, content: event.target.value })} disabled={!safeToModify} />
        </Tile>
      ) : (
        <Tile className={`section-tile page-tile file-manager-tile${dragging ? ' file-manager-tile--dragging' : ''}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }} onDrop={(event) => { event.preventDefault(); setDragging(false); if (event.dataTransfer.files.length) void uploadFiles(event.dataTransfer.files); }}>
          <div className="file-toolbar">
            <div className="breadcrumb-bar"><FolderOpen size={18} /><span>{connection?.serverPath || DEFAULT_SERVER_PATH}</span>{breadcrumbs.map((part, index) => { const target = breadcrumbs.slice(0, index + 1).join('/'); return <span className="breadcrumb-part" key={target}><span aria-hidden="true">/</span><button type="button" onClick={() => void refresh(target)}>{part}</button></span>; })}</div>
            <div className="file-toolbar-actions"><Button kind="ghost" size="sm" disabled={!safeToModify || Boolean(busy)} onClick={() => void createTextFile()}>Neue Textdatei</Button><Button kind="ghost" size="sm" renderIcon={Add} disabled={!safeToModify || Boolean(busy)} onClick={() => void createFolder()}>Neuer Ordner</Button><Button kind="ghost" size="sm" onClick={() => void refresh(currentPath)} disabled={!connected || loading}>{loading ? 'Lädt …' : 'Aktualisieren'}</Button></div>
          </div>
          {busy === 'upload' || busy.startsWith('download:') ? <div className="transfer-progress"><label htmlFor="file-transfer-progress">{busy === 'upload' ? 'Upload und SHA-256-Prüfung …' : 'Download und SHA-256-Prüfung …'} {Math.round(progress * 100)}%</label><progress id="file-transfer-progress" max={1} value={progress} /></div> : null}
          {dragging && <div className="drop-overlay" aria-live="polite">Dateien hier ablegen, um sie in diesen Ordner hochzuladen</div>}
          {showTrash ? (
            <div className="trash-view"><div className="section-title-row"><div><p className="eyebrow">WIEDERHERSTELLUNG</p><h2>Papierkorb</h2></div><Button kind="ghost" size="sm" onClick={() => void refreshTrash()}>Aktualisieren</Button></div>{trash.length ? <ul className="trash-list">{trash.map((item) => <li key={item.id}><span><strong>{item.original_path}</strong><small>{item.kind === 'directory' ? 'Ordner' : 'Datei'} · verschoben {formatDate(item.deleted_at)}</small></span><Button kind="tertiary" size="sm" disabled={!safeToModify || Boolean(busy)} onClick={() => void restoreTrash(item)}>Wiederherstellen</Button></li>)}</ul> : <p className="muted-copy">Der wiederherstellbare Papierkorb ist leer.</p>}</div>
          ) : (
            <>
              <div className="file-table-wrap"><table className="files-table"><thead><tr><th scope="col">Name</th><th scope="col">Typ</th><th scope="col">Größe</th><th scope="col">Geändert</th><th scope="col">Aktionen</th></tr></thead><tbody>
                {currentPath && <tr><td><button type="button" className="file-name-button" onClick={() => void refresh(parentPath)}>../ übergeordneter Ordner</button></td><td>Ordner</td><td>—</td><td>—</td><td>—</td></tr>}
                {entries.map((entry) => <tr key={entry.path}><td><div className="file-name-cell"><span className={`file-kind-mark file-kind-mark--${entry.kind}`}>{entry.kind === 'directory' ? 'Ordner' : entry.kind === 'symlink' ? 'Link' : entry.kind === 'file' ? 'Datei' : 'Sonstiges'}</span>{entry.can_open ? <button type="button" className="file-name-button" onClick={() => void refresh(entry.path)}>{entry.name}</button> : <span className="file-name-text">{entry.name}</span>}</div></td><td>{entry.kind === 'symlink' ? 'Symlink · nicht verfolgt' : entry.kind === 'directory' ? 'Ordner' : entry.kind === 'file' ? 'Datei' : 'Nicht unterstützt'}</td><td>{entry.kind === 'file' ? formatBytes(entry.size) : '—'}</td><td>{formatDate(entry.modified_at)}</td><td><div className="file-row-actions">{entry.can_edit && <Button kind="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void openEditor(entry.path)}>Bearbeiten</Button>}{entry.can_download && <Button kind="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void downloadEntry(entry)}>Download</Button>}{entry.kind !== 'symlink' && entry.kind !== 'other' && <Button kind="ghost" size="sm" disabled={!safeToModify || Boolean(busy)} onClick={() => void renameEntry(entry)}>Umbenennen</Button>}{entry.kind !== 'symlink' && entry.kind !== 'other' && <Button kind="danger--ghost" size="sm" disabled={!safeToModify || Boolean(busy)} onClick={() => void deleteEntry(entry)}>Papierkorb</Button>}</div></td></tr>)}
              </tbody></table></div>
              {!entries.length && !loading && <div className="empty-state empty-state--compact"><span className="empty-icon"><FolderOpen size={24} /></span><h3>Dieser Ordner ist leer</h3><p>Dateien kannst du hochladen, indem du sie oben auswählst oder in den Bereich ziehst.</p></div>}
            </>
          )}
          <p className="file-security-note">Überschreiben erfordert Bestätigung und legt eine private Sicherung an. Löschen verschiebt Elemente in den wiederherstellbaren Papierkorb. Der Server-Hauptordner und interne Sicherungen sind geschützt.</p>
        </Tile>
      )}
    </>
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const sliceSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += sliceSize) binary += String.fromCharCode(...bytes.subarray(offset, offset + sliceSize));
  return btoa(binary);
}

function LibraryPage({ connected, snapshot, progressEvent }: { connected: boolean; snapshot: Snapshot | null; progressEvent: BridgeEvent | null }) {
  const [kind, setKind] = useState('mod');
  const [query, setQuery] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [installed, setInstalled] = useState<Record<string, unknown>[]>([]);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);

  const refreshInstalled = async () => {
    if (!connected) return;
    try {
      const result = await bridgeCall<{ items: Record<string, unknown>[] }>('library.installed');
      setInstalled(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Installierte Bibliothek konnte nicht geladen werden', subtitle: errorText(error) });
    }
  };
  useEffect(() => { if (connected) void refreshInstalled(); else { setInstalled([]); setProjects([]); } }, [connected]);

  const search = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    const clean = query.trim();
    if (!clean) { setNotice({ kind: 'warning', title: 'Suchbegriff fehlt', subtitle: 'Gib einen Namen oder ein Stichwort ein.' }); return; }
    setBusy('search');
    try {
      const result = await bridgeCall<{ projects: Project[] }>('library.search', { kind, query: clean });
      setProjects(Array.isArray(result.projects) ? result.projects : []);
      setNotice(result.projects?.length ? null : { kind: 'info', title: 'Keine passenden Treffer', subtitle: 'Prüfe Suchbegriff, Minecraft-Version, Loader und Inhaltstyp.' });
    } catch (error) {
      setNotice({ kind: 'error', title: 'Modrinth-Suche fehlgeschlagen', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const install = async (project: Project) => {
    if (!window.confirm(`Modrinth-Projekt installieren?\n\n${project.title}\n${project.summary || 'Keine Beschreibung'}\n\nMCSC wählt die neueste kompatible stabile Datei. Der Server muss gestoppt sein; vorhandene Dateien werden nicht still überschrieben.`)) return;
    setBusy(`install:${project.project_id}`);
    try {
      const result = await bridgeCall<{ path: string; project_title: string; file_version: string; required_dependencies: string[] }>('library.install', { kind, project_id: project.project_id, confirmed: true });
      setNotice({ kind: 'success', title: `${result.project_title} installiert`, subtitle: `${result.file_version} · ${result.path}${result.required_dependencies?.length ? ` · notwendige Abhängigkeiten: ${result.required_dependencies.join(', ')}` : ''}` });
      await refreshInstalled();
    } catch (error) {
      setNotice({ kind: 'error', title: 'Modrinth-Installation fehlgeschlagen', subtitle: errorText(error) });
    } finally { setBusy(''); }
  };

  const progressData = progressEvent?.data;
  const progressReceived = typeof progressData?.received === 'number' ? progressData.received : null;
  const progressTotal = typeof progressData?.total === 'number' && progressData.total > 0 ? progressData.total : null;

  return (
    <>
      <div className="page-heading"><div><p className="eyebrow">INHALTE ENTDECKEN</p><h1>Bibliothek</h1><p className="page-lede">Kompatible Mods, Plugins und Datapacks über Modrinth suchen.</p></div><Tag type="purple">Modrinth</Tag></div>
      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && <InlineNotification kind="info" lowContrast hideCloseButton title="Wartet auf Serververbindung" subtitle="MCSC liest zuerst Minecraft-Version und Loader des ausgewählten Profils." />}
      {connected && snapshot && snapshot.server.state !== 'stopped' && <InlineNotification kind="warning" lowContrast hideCloseButton title="Installation vorübergehend deaktiviert" subtitle="Die Modrinth-Suche funktioniert; Dateien lassen sich aus Sicherheitsgründen nur bei sicher gestopptem Server installieren." />}
      {progressEvent?.event === 'progress' && <div className="bridge-progress"><span>{String(progressData?.phase || 'Übertragung')}{progressData?.file ? ` · ${String(progressData.file)}` : ''}</span><progress max={progressTotal || undefined} value={progressReceived ?? undefined} /><small>{progressReceived !== null ? `${formatBytes(progressReceived)}${progressTotal ? ` / ${formatBytes(progressTotal)}` : ''}` : 'Bitte warten …'}</small></div>}
      <Tile className="section-tile page-tile library-tile">
        <form className="library-filters" onSubmit={(event) => void search(event)}>
          <Select id="catalog-source" labelText="Quelle" value="modrinth" disabled><SelectItem value="modrinth" text="Modrinth" /></Select>
          <Select id="catalog-kind" labelText="Inhaltstyp" value={kind} onChange={(event) => setKind(event.target.value)}><SelectItem value="mod" text="Mods" /><SelectItem value="datapack" text="Datapacks" /><SelectItem value="plugin" text="Plugins · Arclight" /></Select>
          <TextInput id="catalog-search" labelText="Suchen" placeholder="Zum Beispiel: Performance" value={query} onChange={(event) => setQuery(event.target.value)} disabled={!connected} />
          <Button kind="primary" type="submit" renderIcon={Search} disabled={!connected || Boolean(busy)}>{busy === 'search' ? 'Sucht …' : 'Suchen'}</Button>
        </form>
        <div className="catalog-profile-summary"><Tag type="cool-gray">{snapshot?.profile.minecraft_version || 'Minecraft-Version —'}</Tag><Tag type="cool-gray">{snapshot?.profile.loader_family || snapshot?.profile.server_type || 'Loader —'}</Tag><p>Nur kompatible stabile Releases. Erforderliche Abhängigkeiten werden vor der Installation angezeigt.</p></div>
        {projects.length ? <div className="project-list">{projects.map((project) => <article className="project-card" key={`${project.source}-${project.project_id}`}><div className="project-card-copy"><div className="project-title-row"><h3>{project.title}</h3><Tag type="cool-gray">{project.kind}</Tag></div><p>{project.summary || 'Keine Kurzbeschreibung verfügbar.'}</p><small>{project.downloads.toLocaleString()} Downloads · Projekt-ID {project.project_id}</small></div><Button kind="tertiary" disabled={Boolean(busy) || snapshot?.server.state !== 'stopped'} onClick={() => void install(project)}>{busy === `install:${project.project_id}` ? 'Installiert …' : 'Installieren'}</Button></article>)}</div> : <div className="empty-state empty-state--compact"><span className="empty-icon"><Catalog size={24} /></span><h3>{connected ? 'Modrinth-Projekte suchen' : 'Bibliothek wartet auf Serververbindung'}</h3><p>{connected ? 'Die Suche wird auf Minecraft-Version, Inhaltstyp und Loader des Profils gefiltert.' : 'Verbinde dich, damit kompatible Inhalte ausgewählt werden können.'}</p></div>}
      </Tile>
      <Tile className="section-tile page-tile"><div className="section-title-row"><div><p className="eyebrow">KATALOG-MANIFEST</p><h2>Installierte Bibliotheksdateien</h2></div><Button kind="ghost" size="sm" disabled={!connected} onClick={() => void refreshInstalled()}>Aktualisieren</Button></div>{installed.length ? <ul className="simple-record-list">{installed.map((item, index) => <li key={`${String(item.project_id || item.file_name || index)}-${index}`}><span><strong>{String(item.project_title || item.title || item.file_name || 'Katalogdatei')}</strong><small>{String(item.kind || 'Inhalt')} · {String(item.file_name || item.path || '')} · {String(item.file_version || '')}</small></span><Tag type="purple">Modrinth</Tag></li>)}</ul> : <p className="muted-copy">{connected ? 'Im ausgewählten MCSC-Profil sind noch keine Katalogdateien vermerkt.' : 'Nach der Verbindung werden installierte Modrinth-Dateien angezeigt.'}</p>}</Tile>
    </>
  );
}

function SettingsPage({ connected, snapshot, onRefresh, progressEvent }: { connected: boolean; snapshot: Snapshot | null; onRefresh: () => void; progressEvent: BridgeEvent | null }) {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [desktopVersion, setDesktopVersion] = useState('');
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateState>({ status: 'development' });
  const [desktopUpdateBusy, setDesktopUpdateBusy] = useState(false);
  const [mcscUpdate, setMcscUpdate] = useState<McscUpdateInfo | null>(null);
  const [mcscUpdateBusy, setMcscUpdateBusy] = useState<'check' | 'apply' | ''>('');
  const [mcscUpdateMessage, setMcscUpdateMessage] = useState<Notice | null>(null);

  const refresh = async () => {
    if (!connected) return;
    setLoading(true);
    try {
      const result = await bridgeCall<{ settings: Record<string, unknown>; server_running: boolean }>('settings.get');
      setSettings(result.settings);
      setNotice(null);
    } catch (error) {
      setNotice({ kind: 'error', title: 'Serveroptionen konnten nicht gelesen werden', subtitle: errorText(error) });
    } finally { setLoading(false); }
  };
  useEffect(() => { if (connected) void refresh(); else setSettings(null); }, [connected]);
  useEffect(() => {
    if (!window.mcsc) {
      setDesktopUpdate({ status: 'development' });
      return;
    }
    let mounted = true;
    const unsubscribe = window.mcsc.onAppUpdateEvent((state) => { if (mounted) setDesktopUpdate(state); });
    void window.mcsc.getAppVersion().then((version) => { if (mounted) setDesktopVersion(version); }).catch(() => undefined);
    void window.mcsc.getAppUpdateState().then((state) => { if (mounted) setDesktopUpdate(state); }).catch(() => undefined);
    return () => { mounted = false; unsubscribe(); };
  }, []);

  const checkDesktopUpdate = async () => {
    if (!window.mcsc) return;
    setDesktopUpdateBusy(true);
    try { setDesktopUpdate(await window.mcsc.checkAppUpdates()); }
    catch (error) { setDesktopUpdate({ status: 'error', currentVersion: desktopVersion, message: errorText(error) }); }
    finally { setDesktopUpdateBusy(false); }
  };

  const downloadDesktopUpdate = async () => {
    if (!window.mcsc) return;
    setDesktopUpdateBusy(true);
    try {
      const result = await window.mcsc.downloadAppUpdate();
      setDesktopUpdate(result.state);
    } catch (error) {
      setDesktopUpdate({ status: 'error', currentVersion: desktopVersion, message: errorText(error) });
    } finally { setDesktopUpdateBusy(false); }
  };

  const installDesktopUpdate = async () => {
    if (!window.mcsc || !window.confirm('MCSC Dashboard jetzt schließen und die heruntergeladene Version installieren?')) return;
    try {
      const result = await window.mcsc.installAppUpdate();
      if (!result.ok) setDesktopUpdate(result.state);
    } catch (error) { setDesktopUpdate({ status: 'error', currentVersion: desktopVersion, message: errorText(error) }); }
  };

  const checkMcscUpdate = async () => {
    if (!connected) return;
    setMcscUpdateBusy('check');
    setMcscUpdateMessage(null);
    try {
      const result = await bridgeCall<McscUpdateInfo>('mcsc.update.check');
      setMcscUpdate(result);
      if (result.status === 'no-release') setMcscUpdateMessage({ kind: 'info', title: 'Noch kein MCSC-Release verfügbar', subtitle: result.reason || undefined });
      else if (result.status === 'up-to-date') setMcscUpdateMessage({ kind: 'success', title: 'MCSC ist aktuell', subtitle: `Installierte Version ${result.current_version}.` });
      else if (result.status === 'unsupported') setMcscUpdateMessage({ kind: 'warning', title: 'Update nicht freigegeben', subtitle: result.reason || 'Die aktive Python-Umgebung kann nicht sicher aktualisiert werden.' });
      else setMcscUpdateMessage({ kind: 'info', title: 'MCSC-Update verfügbar', subtitle: `${result.current_version} → ${result.latest_version}. Das Minecraft-Serverprofil wird dabei nicht geändert.` });
    } catch (error) {
      setMcscUpdate(null);
      setMcscUpdateMessage({ kind: 'error', title: 'MCSC-Updateprüfung fehlgeschlagen', subtitle: errorText(error) });
    } finally { setMcscUpdateBusy(''); }
  };

  const applyMcscUpdate = async () => {
    if (!connected || !mcscUpdate?.update_available || !mcscUpdate.install_supported || !mcscUpdate.latest_version) return;
    const accepted = window.confirm(
      `MCSC auf Ubuntu aktualisieren?\n\nVersion ${mcscUpdate.current_version} → ${mcscUpdate.latest_version}\n\nAktualisiert wird nur das MCSC-Python-Paket in seiner aktiven virtuellen Umgebung. Minecraft-Serverdateien, Welten, Mods und laufende systemd-Server werden nicht verändert. Die SSH-Bridge wird nach dem Update getrennt und muss neu verbunden werden.`,
    );
    if (!accepted) return;
    setMcscUpdateBusy('apply');
    setMcscUpdateMessage({ kind: 'info', title: 'MCSC wird aktualisiert', subtitle: 'Das verifizierte Release-Wheel wird installiert. Bitte die SSH-Verbindung nicht schließen.' });
    try {
      const result = await bridgeCall<{ updated: boolean; previous_version: string; current_version: string; message: string }>(
        'mcsc.update.apply',
        { version: mcscUpdate.latest_version, confirmed: true },
      );
      setMcscUpdate({
        status: 'up-to-date',
        current_version: result.current_version,
        latest_version: result.current_version,
        update_available: false,
        install_supported: true,
        reason: result.message,
      });
      setMcscUpdateMessage({ kind: 'success', title: `MCSC ${result.current_version} installiert`, subtitle: result.message });
    } catch (error) {
      setMcscUpdateMessage({ kind: 'error', title: 'MCSC-Update fehlgeschlagen', subtitle: errorText(error) });
    } finally { setMcscUpdateBusy(''); }
  };

  const update = <K extends string,>(key: K, value: unknown) => setSettings((current) => current ? { ...current, [key]: value } : current);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!settings) return;
    if (!connected || snapshot?.server.state !== 'stopped') {
      setNotice({ kind: 'warning', title: 'Server muss sicher gestoppt sein', subtitle: 'Die Werte wurden nicht geändert.' });
      return;
    }
    if (!window.confirm('Serveroptionen speichern?\n\nDer Minecraft-Server muss gestoppt sein. Die ausgewählten server.properties-Werte werden auf Ubuntu geändert und beim nächsten Start aktiv.')) return;
    const changes = {
      motd: String(settings.motd ?? ''),
      max_players: Number(settings.max_players),
      difficulty: String(settings.difficulty ?? 'normal'),
      gamemode: String(settings.gamemode ?? 'survival'),
      pvp: settings.pvp === true,
      whitelist: settings.whitelist === true,
      view_distance: Number(settings.view_distance),
      simulation_distance: Number(settings.simulation_distance),
      spawn_protection: Number(settings.spawn_protection),
    };
    setBusy(true);
    try {
      const result = await bridgeCall<{ settings: Record<string, unknown>; backup_path?: string }>('settings.update', { settings: changes });
      setSettings(result.settings);
      setNotice({ kind: 'success', title: 'Serveroptionen gespeichert', subtitle: `Die Änderungen werden beim nächsten Start wirksam. Sicherung: ${result.backup_path || 'nicht verfügbar'}` });
      onRefresh();
    } catch (error) {
      setNotice({ kind: 'error', title: 'Serveroptionen konnten nicht gespeichert werden', subtitle: errorText(error) });
    } finally { setBusy(false); }
  };

  const setAutostart = async () => {
    if (!settings) return;
    const next = settings.autostart !== true;
    if (!window.confirm(`Systemd-Autostart ${next ? 'einschalten' : 'ausschalten'}?\n\nMCSC ändert dafür nur den Startdienst dieses Serverprofils.`)) return;
    setBusy(true);
    try {
      const result = await bridgeCall<{ autostart: boolean }>('server.autostart', { enabled: next, confirmed: true });
      setSettings((current) => current ? { ...current, autostart: result.autostart } : current);
      setNotice({ kind: 'success', title: `Autostart ${result.autostart ? 'eingeschaltet' : 'ausgeschaltet'}` });
      onRefresh();
    } catch (error) { setNotice({ kind: 'error', title: 'Autostart konnte nicht geändert werden', subtitle: errorText(error) }); }
    finally { setBusy(false); }
  };

  const enableRcon = async () => {
    if (!connected || snapshot?.server.state !== 'stopped') {
      setNotice({ kind: 'warning', title: 'RCON kann nur bei sicher gestopptem Server eingerichtet werden.' });
      return;
    }
    if (!window.confirm('Lokales RCON einrichten?\n\nRCON bleibt an 127.0.0.1 gebunden und öffnet keinen öffentlichen Port. Der Server muss gestoppt sein.')) return;
    setBusy(true);
    try {
      await bridgeCall('rcon.enable', { confirmed: true });
      setNotice({ kind: 'success', title: 'RCON eingerichtet', subtitle: 'Starte den Server neu, damit die lokale RCON-Schnittstelle aktiv wird.' });
      await refresh();
      onRefresh();
    } catch (error) { setNotice({ kind: 'error', title: 'RCON konnte nicht eingerichtet werden', subtitle: errorText(error) }); }
    finally { setBusy(false); }
  };

  const running = snapshot?.server.state === 'running';
  const serverStopped = connected && snapshot?.server.state === 'stopped';
  const rconSupported = snapshot?.profile.server_type === 'vanilla' || snapshot?.profile.server_type === 'fabric';
  const readOnly = !serverStopped || !settings;
  const desktopUpdateCopy: Record<DesktopUpdateState['status'], string> = {
    idle: 'Du kannst jederzeit manuell nach einem stabilen Windows-Release suchen.',
    checking: 'Suche nach einem stabilen MCSC-Dashboard-Release …',
    available: `Version ${desktopUpdate.version || 'neu'} ist verfügbar. Der Download startet erst nach deiner Auswahl.`,
    'not-available': 'Das installierte Dashboard ist auf dem neuesten stabilen Stand.',
    downloading: `Update wird heruntergeladen${typeof desktopUpdate.percent === 'number' ? ` · ${Math.round(desktopUpdate.percent)} %` : ' …'}`,
    downloaded: `Version ${desktopUpdate.version || 'neu'} wurde heruntergeladen und kann installiert werden.`,
    error: desktopUpdate.message || 'Die Update-Prüfung ist fehlgeschlagen.',
    unsupported: 'Automatische Desktop-Updates sind derzeit nur für veröffentlichte Windows-Installer aktiviert.',
    development: 'Updates gibt es nur in der installierten App, nicht in der Browser-Vorschau oder Entwicklungsumgebung.',
  };
  const desktopUpdateKind = desktopUpdate.status === 'error' ? 'error' : desktopUpdate.status === 'downloaded' || desktopUpdate.status === 'not-available' ? 'success' : desktopUpdate.status === 'available' ? 'info' : 'info';
  const mcscProgress = progressEvent?.event === 'progress' ? progressEvent.data : null;
  const mcscProgressReceived = typeof mcscProgress?.received === 'number' ? mcscProgress.received : null;
  const mcscProgressTotal = typeof mcscProgress?.total === 'number' && mcscProgress.total > 0 ? mcscProgress.total : null;

  return (
    <>
      <div className="page-heading"><div><p className="eyebrow">KONFIGURATION</p><h1>Serveroptionen</h1><p className="page-lede">Minecraft-Einstellungen, Dienstverhalten und lokale RCON-Einrichtung.</p></div><Button kind="ghost" onClick={() => void refresh()} disabled={!connected || loading}>{loading ? 'Lädt …' : 'Aktualisieren'}</Button></div>
      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && <InlineNotification kind="info" lowContrast hideCloseButton title="Noch nicht mit dem Server verbunden" subtitle="MCSC liest die aktuellen Werte erst über SSH und schreibt keine Offline-Änderungen vorab." />}
      <div className="settings-update-grid">
        <Tile className="section-tile update-card">
          <p className="eyebrow">DESKTOP-APP</p><h2>Windows-App aktualisieren</h2>
          <p className="muted-copy">Die App sucht nach stabilen GitHub-Releases. Heruntergeladen und installiert wird ein Update erst nach deiner Bestätigung.</p>
          <div className="settings-preview-list"><div><span>Installierte Version</span><span>{desktopVersion || desktopUpdate.currentVersion || '—'}</span></div><div><span>Update</span><span>{desktopUpdate.version || '—'}</span></div></div>
          <InlineNotification kind={desktopUpdateKind} lowContrast hideCloseButton title={desktopUpdate.status === 'error' ? 'Update-Prüfung fehlgeschlagen' : desktopUpdate.status === 'available' ? 'Neue Version verfügbar' : desktopUpdate.status === 'downloaded' ? 'Update bereit' : 'Update-Status'} subtitle={desktopUpdateCopy[desktopUpdate.status]} />
          {desktopUpdate.status === 'downloading' && <progress className="app-update-progress" max={100} value={desktopUpdate.percent ?? 0} aria-label="Desktop-Update wird heruntergeladen" />}
          <div className="settings-update-actions">
            {desktopUpdate.status === 'available' && <Button kind="primary" disabled={desktopUpdateBusy} onClick={() => void downloadDesktopUpdate()}>{desktopUpdateBusy ? 'Lädt …' : 'Update herunterladen'}</Button>}
            {desktopUpdate.status === 'downloaded' && <Button kind="primary" onClick={() => void installDesktopUpdate()}>Jetzt installieren &amp; neu starten</Button>}
            <Button kind="ghost" disabled={desktopUpdateBusy || ['development', 'unsupported', 'checking', 'available', 'downloading', 'downloaded'].includes(desktopUpdate.status)} onClick={() => void checkDesktopUpdate()}>{desktopUpdate.status === 'checking' || desktopUpdateBusy ? 'Prüft …' : 'Nach Updates suchen'}</Button>
          </div>
        </Tile>
        <Tile className="section-tile update-card">
          <p className="eyebrow">UBUNTU-SERVER · PYTHON-CLI</p><h2>MCSC auf Ubuntu aktualisieren</h2>
          <p className="muted-copy">Lädt ein veröffentlichtes MCSC-Wheel über diese App, prüft SHA-256 und installiert es nur in der aktiven MCSC-venv. Kein sudo; Minecraft-Serverdateien, Welten und Mods werden nicht angefasst.</p>
          <div className="settings-preview-list"><div><span>Installierte Version</span><span>{mcscUpdate?.current_version || 'Noch nicht geprüft'}</span></div><div><span>Neuestes stabiles Release</span><span>{mcscUpdate?.latest_version || '—'}</span></div><div><span>SSH-Verbindung</span><Tag type={connected ? 'green' : 'cool-gray'}>{connected ? 'Verbunden' : 'Nicht verbunden'}</Tag></div></div>
          {mcscUpdateMessage && <InlineNotification kind={mcscUpdateMessage.kind} lowContrast hideCloseButton title={mcscUpdateMessage.title} subtitle={mcscUpdateMessage.subtitle} />}
          {mcscUpdateBusy === 'apply' && mcscProgress && <div className="bridge-progress"><span>{String(mcscProgress.phase || 'MCSC-Update')}{mcscProgress.file ? ` · ${String(mcscProgress.file)}` : ''}</span><progress max={mcscProgressTotal || undefined} value={mcscProgressReceived ?? undefined} /><small>{mcscProgressReceived !== null ? `${formatBytes(mcscProgressReceived)}${mcscProgressTotal ? ` / ${formatBytes(mcscProgressTotal)}` : ''}` : 'Bitte warten …'}</small></div>}
          <div className="settings-update-actions">
            <Button kind="ghost" disabled={!connected || Boolean(mcscUpdateBusy)} onClick={() => void checkMcscUpdate()}>{mcscUpdateBusy === 'check' ? 'Prüft …' : 'MCSC-Version prüfen'}</Button>
            {mcscUpdate?.update_available && mcscUpdate.install_supported && <Button kind="primary" disabled={!connected || Boolean(mcscUpdateBusy)} onClick={() => void applyMcscUpdate()}>{mcscUpdateBusy === 'apply' ? 'Aktualisiert …' : `MCSC auf ${mcscUpdate.latest_version} aktualisieren`}</Button>}
          </div>
        </Tile>
      </div>
      {connected && snapshot && !serverStopped && <InlineNotification kind="warning" lowContrast hideCloseButton title="Serveroptionen sind schreibgeschützt" subtitle="server.properties und RCON können nur bei sicher gestopptem systemd-Dienst geändert werden. Autostart lässt sich unabhängig davon verwalten." />}
      <div className="settings-grid">
        <Tile className="section-tile"><p className="eyebrow">SERVER.PROPERTIES</p><h2>Spielregeln &amp; Zugang</h2>
          <form className="settings-form" onSubmit={(event) => void save(event)}>
            <TextInput id="setting-motd" labelText="MOTD" value={String(settings?.motd ?? '')} onChange={(event) => update('motd', event.target.value)} maxLength={256} disabled={readOnly} />
            <TextInput id="setting-max-players" labelText="Maximale Spielerzahl" type="number" min={1} max={1000} value={String(settings?.max_players ?? '')} onChange={(event) => update('max_players', event.target.value)} disabled={readOnly} />
            <div className="form-row form-row--two"><Select id="setting-difficulty" labelText="Schwierigkeit" value={String(settings?.difficulty ?? 'normal')} onChange={(event) => update('difficulty', event.target.value)} disabled={readOnly}><SelectItem value="peaceful" text="Friedlich" /><SelectItem value="easy" text="Leicht" /><SelectItem value="normal" text="Normal" /><SelectItem value="hard" text="Schwer" /></Select><Select id="setting-gamemode" labelText="Standard-Spielmodus" value={String(settings?.gamemode ?? 'survival')} onChange={(event) => update('gamemode', event.target.value)} disabled={readOnly}><SelectItem value="survival" text="Überleben" /><SelectItem value="creative" text="Kreativ" /><SelectItem value="adventure" text="Abenteuer" /><SelectItem value="spectator" text="Zuschauer" /></Select></div>
            <div className="form-row form-row--two"><Select id="setting-pvp" labelText="PvP" value={String(settings?.pvp === true)} onChange={(event) => update('pvp', event.target.value === 'true')} disabled={readOnly}><SelectItem value="true" text="Ein" /><SelectItem value="false" text="Aus" /></Select><Select id="setting-whitelist" labelText="Whitelist standardmäßig" value={String(settings?.whitelist === true)} onChange={(event) => update('whitelist', event.target.value === 'true')} disabled={readOnly}><SelectItem value="true" text="Ein" /><SelectItem value="false" text="Aus" /></Select></div>
            <div className="form-row form-row--two"><TextInput id="setting-view-distance" labelText="Sichtweite (Chunks)" type="number" min={2} max={32} value={String(settings?.view_distance ?? '')} onChange={(event) => update('view_distance', event.target.value)} disabled={readOnly} /><TextInput id="setting-simulation-distance" labelText="Simulationsweite (Chunks)" type="number" min={2} max={32} value={String(settings?.simulation_distance ?? '')} onChange={(event) => update('simulation_distance', event.target.value)} disabled={readOnly} /></div>
            <TextInput id="setting-spawn-protection" labelText="Spawn-Schutz (Blöcke)" type="number" min={0} max={64} value={String(settings?.spawn_protection ?? '')} onChange={(event) => update('spawn_protection', event.target.value)} disabled={readOnly} />
            <Button kind="primary" type="submit" disabled={readOnly || busy}>{busy ? 'Speichert …' : 'Änderungen speichern'}</Button>
          </form>
        </Tile>
        <div className="settings-stack">
          <Tile className="section-tile"><p className="eyebrow">SYSTEMD</p><h2>Serverdienst</h2><div className="settings-preview-list"><div><span>Dienststatus</span><Tag type={running ? 'green' : 'cool-gray'}>{snapshot?.server.state || '—'}</Tag></div><div><span>Autostart</span><Tag type={settings?.autostart === true ? 'green' : 'cool-gray'}>{settings?.autostart === true ? 'Ein' : 'Aus'}</Tag></div><div><span>Java-Port</span><span>{String(settings?.java_port ?? '—')}</span></div><div><span>Serverordner</span><span>{snapshot?.profile.server_dir || DEFAULT_SERVER_PATH}</span></div><div><span>Speicherlimit</span><span>{typeof settings?.memory_mb === 'number' ? `${formatBytes(settings.memory_mb * 1024 * 1024)} RAM` : '—'}</span></div></div><Button kind="tertiary" disabled={!connected || busy} onClick={() => void setAutostart()}>{settings?.autostart === true ? 'Autostart ausschalten' : 'Autostart einschalten'}</Button></Tile>
          <Tile className="section-tile"><p className="eyebrow">LOKALE VERWALTUNG</p><h2>RCON</h2><div className="settings-preview-list"><div><span>Status</span><Tag type={snapshot?.rcon_enabled ? 'green' : 'cool-gray'}>{snapshot?.rcon_enabled ? 'Eingerichtet' : 'Nicht eingerichtet'}</Tag></div><div><span>Bindung</span><span>127.0.0.1 · nur lokal</span></div></div><p className="settings-footnote">RCON ermöglicht Live-Spielerliste und Moderation. Das Passwort bleibt in einer lokalen Datei mit restriktiven Rechten; der RCON-Port wird nicht öffentlich gebunden.</p>{!snapshot?.rcon_enabled && rconSupported && <Button kind="tertiary" disabled={!serverStopped || busy} onClick={() => void enableRcon()}>{busy ? 'Richte ein …' : 'Lokales RCON einrichten'}</Button>}{!snapshot?.rcon_enabled && snapshot && !rconSupported && <p className="settings-footnote">Lokales RCON wird derzeit nur für Vanilla- und Fabric-Serverprofile unterstützt.</p>}</Tile>
        </div>
      </div>
    </>
  );
}

function PageContent({
  page,
  connection,
  connected,
  snapshot,
  logs,
  refreshing,
  busyAction,
  notice,
  progressEvent,
  selectedPair,
  onConnect,
  onDisconnect,
  onRefresh,
  onServerAction,
  onChoosePair,
  onConnected,
  onPage,
}: {
  page: Page;
  connection: ConnectionProfile | null;
  connected: boolean;
  snapshot: Snapshot | null;
  logs: string[];
  refreshing: boolean;
  busyAction: string;
  notice: Notice | null;
  progressEvent: BridgeEvent | null;
  selectedPair: ThemePair | null;
  onConnect: () => void;
  onDisconnect: () => void;
  onRefresh: () => void;
  onServerAction: (method: 'server.start' | 'server.stop' | 'server.restart') => void;
  onChoosePair: (pair: ThemePair) => void;
  onConnected: (profile: ConnectionProfile, result: BridgeConnectionResult) => void;
  onPage: (page: Page) => void;
}) {
  if (page === 'connection') return <ConnectionPage initial={connection} connected={connected} onConnected={onConnected} />;
  if (page === 'appearance') return <AppearancePage selectedPair={selectedPair} onChoose={onChoosePair} />;
  if (page === 'players') return <PlayersPage connected={connected} snapshot={snapshot} />;
  if (page === 'files') return <FilesPage connection={connection} connected={connected} snapshot={snapshot} />;
  if (page === 'library') return <LibraryPage connected={connected} snapshot={snapshot} progressEvent={progressEvent} />;
  if (page === 'settings') return <SettingsPage connected={connected} snapshot={snapshot} onRefresh={onRefresh} progressEvent={progressEvent} />;
  return <Overview connection={connection} connected={connected} snapshot={snapshot} logs={logs} refreshing={refreshing} busyAction={busyAction} notice={notice} onConnect={onConnect} onDisconnect={onDisconnect} onRefresh={onRefresh} onServerAction={onServerAction} onPage={onPage} />;
}

export default function App() {
  const [page, setPage] = useState<Page>('overview');
  const [navOpen, setNavOpen] = useState(true);
  const [connection, setConnection] = useState<ConnectionProfile | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionIssue, setConnectionIssue] = useState<Notice | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [progressEvent, setProgressEvent] = useState<BridgeEvent | null>(null);
  const progressTimer = useRef<number | null>(null);
  const [selectedPair, setSelectedPair] = useState<ThemePair | null>(() => getStoredThemePair());
  const [darkMode, setDarkMode] = useState(false);
  const [desktopPlatform, setDesktopPlatform] = useState<string | null>(null);

  useEffect(() => {
    if (!window.mcsc) return;
    setDesktopPlatform(window.mcsc.platform);
    window.mcsc.getConnection().then((saved) => { if (saved) setConnection(saved); }).catch(() => undefined);
    const unsubscribe = window.mcsc.onBridgeEvent((event) => {
      if (event.event === 'progress') {
        setProgressEvent(event);
        if (progressTimer.current !== null) window.clearTimeout(progressTimer.current);
        progressTimer.current = window.setTimeout(() => setProgressEvent(null), 2500);
      }
      if (event.event === 'connection.closed') {
        setConnected(false);
        setSnapshot(null);
        setConnectionIssue({ kind: 'warning', title: 'SSH-Verbindung beendet', subtitle: event.message || 'Verbinde den Server erneut, um weiterzuarbeiten.' });
      }
    });
    return () => {
      unsubscribe();
      if (progressTimer.current !== null) window.clearTimeout(progressTimer.current);
    };
  }, []);

  const currentTheme = useMemo(() => {
    if (selectedPair === 'white-g100') return darkMode ? 'g100' : 'white';
    if (selectedPair === 'g10-g90') return darkMode ? 'g90' : 'g10';
    return darkMode ? 'g90' : 'g10';
  }, [darkMode, selectedPair]);

  const refreshServerData = useCallback(async () => {
    if (!connected || !window.mcsc) return;
    setRefreshing(true);
    const [snapshotResult, logsResult] = await Promise.allSettled([
      bridgeCall<Snapshot>('dashboard.snapshot'),
      bridgeCall<{ lines: string[] }>('server.logs', { limit: 120 }),
    ]);
    if (snapshotResult.status === 'fulfilled') {
      setSnapshot(snapshotResult.value);
      setConnectionIssue(null);
    } else {
      setConnectionIssue({ kind: 'error', title: 'Serverstatus konnte nicht aktualisiert werden', subtitle: errorText(snapshotResult.reason) });
    }
    if (logsResult.status === 'fulfilled') setLogs(Array.isArray(logsResult.value.lines) ? logsResult.value.lines : []);
    setRefreshing(false);
  }, [connected]);

  useEffect(() => {
    if (!connected) { setSnapshot(null); setLogs([]); return; }
    void refreshServerData();
    const timer = window.setInterval(() => { void refreshServerData(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [connected, refreshServerData]);

  const connectOnce = () => { setConnectionIssue(null); setPage('connection'); };

  const disconnect = async () => {
    if (!window.confirm('SSH-Verbindung trennen? Der Minecraft-Server selbst bleibt davon unberührt.')) return;
    try { await window.mcsc?.disconnect(); } catch { /* The local bridge may already have closed. */ }
    setConnected(false);
    setSnapshot(null);
    setLogs([]);
    setConnectionIssue({ kind: 'info', title: 'SSH-Verbindung getrennt', subtitle: 'Der Minecraft-Server läuft unabhängig weiter.' });
  };

  const onConnected = (profile: ConnectionProfile, result: BridgeConnectionResult) => {
    setConnection(profile);
    setConnected(true);
    setConnectionIssue({ kind: 'success', title: 'SSH-Verbindung hergestellt', subtitle: `Verbunden mit MCSC-Profil ${String(result.profile?.slug || profile.mcscProfile)}.` });
    setProgressEvent(null);
    setPage('overview');
  };

  const serverAction = async (method: 'server.start' | 'server.stop' | 'server.restart') => {
    if (!connected || !window.mcsc) return;
    if (method === 'server.stop' && !window.confirm('Minecraft-Server geordnet stoppen? Spieler können dadurch getrennt werden.')) return;
    if (method === 'server.restart' && !window.confirm('Minecraft-Server geordnet neu starten? Verbundene Spieler werden getrennt.')) return;
    if (method === 'server.start') {
      if (!snapshot?.profile.eula_accepted) {
        const accepted = window.confirm('Vor dem Start musst du die Minecraft-EULA lesen und akzeptieren.\n\nEULA öffnen: https://aka.ms/MinecraftEULA\n\nNur bestätigen, wenn du die Bedingungen gelesen hast und zustimmst. MCSC speichert eula=true erst nach deiner ausdrücklichen Zustimmung.');
        if (!accepted) return;
        try {
          await bridgeCall('eula.accept', { accepted: true });
        } catch (error) {
          setConnectionIssue({ kind: 'error', title: 'EULA konnte nicht bestätigt werden', subtitle: errorText(error) });
          return;
        }
      }
      if (!window.confirm('Minecraft-Server jetzt über systemd starten?')) return;
    }
    setBusyAction(method);
    setConnectionIssue(null);
    try {
      await bridgeCall(method, { confirmed: true });
      setConnectionIssue({ kind: 'success', title: method === 'server.start' ? 'Serverstart angefordert' : method === 'server.stop' ? 'Server wurde gestoppt' : 'Serverneustart angefordert', subtitle: 'Der aktuelle Status wird gleich erneut abgerufen.' });
      await refreshServerData();
    } catch (error) {
      setConnectionIssue({ kind: 'error', title: 'Serveraktion fehlgeschlagen', subtitle: errorText(error) });
    } finally { setBusyAction(''); }
  };

  const choosePair = (pair: ThemePair) => {
    setSelectedPair(pair);
    setDarkMode(false);
    try { window.localStorage.setItem('mcsc.theme-pair.v3', pair); } catch { /* Browser preview only. */ }
  };

  return (
    <Theme theme={currentTheme}>
      <div className={`app-shell${navOpen ? ' app-shell--nav-open' : ''}`}>
        <Header aria-label="Minecraft Server Creator">
          <HeaderMenuButton aria-label={navOpen ? 'Navigation schließen' : 'Navigation öffnen'} isActive={navOpen} onClick={() => setNavOpen((open) => !open)} />
          <HeaderName href="#overview" prefix="MCSC" onClick={(event) => { event.preventDefault(); setPage('overview'); }}>Dashboard</HeaderName>
          <HeaderGlobalBar>
            <div className="header-server-label"><span className={`status-dot${connected ? '' : ' status-dot--muted'}`} /><span>{connection?.label || DEFAULT_PROFILE}</span><Tag type={connected ? 'green' : connection ? 'blue' : 'cool-gray'}>{connected ? 'SSH verbunden' : connection ? 'Profil' : 'Vorschau'}</Tag></div>
            {connected && <HeaderGlobalAction aria-label="Serververbindung trennen" tooltipAlignment="end" onClick={() => void disconnect()}><Terminal size={20} /></HeaderGlobalAction>}
            <HeaderGlobalAction aria-label={darkMode ? 'Zum hellen Theme wechseln' : 'Zum dunklen Theme wechseln'} tooltipAlignment="end" onClick={() => setDarkMode((dark) => !dark)}>{darkMode ? <Sun size={20} /> : <Moon size={20} />}</HeaderGlobalAction>
          </HeaderGlobalBar>
        </Header>

        <SideNav aria-label="Hauptnavigation" expanded={navOpen} isPersistent>
          <SideNavItems>
            <div className="nav-section-label">SERVER</div>
            {navItems.map(({ id, label, icon: Icon }) => <SideNavLink key={id} href={`#${id}`} isActive={page === id} renderIcon={Icon} onClick={(event) => { event.preventDefault(); setPage(id); }}>{label}</SideNavLink>)}
            <div className="nav-section-label nav-section-label--lower">APP</div>
            <SideNavLink href="#connection" isActive={page === 'connection'} renderIcon={Terminal} onClick={(event) => { event.preventDefault(); setPage('connection'); }}>Verbindung</SideNavLink>
            <SideNavLink href="#appearance" isActive={page === 'appearance'} renderIcon={darkMode ? Sun : Moon} onClick={(event) => { event.preventDefault(); setPage('appearance'); }}>Erscheinungsbild</SideNavLink>
          </SideNavItems>
          <div className="nav-footer"><div className="nav-footer-mark">M</div><div><strong>MCSC Desktop</strong><span>{desktopPlatform ? `Desktop · ${desktopPlatform}` : 'Browser-Vorschau'}</span></div></div>
        </SideNav>

        <main className="app-main" id="main-content"><div className="content-wrap"><PageContent page={page} connection={connection} connected={connected} snapshot={snapshot} logs={logs} refreshing={refreshing} busyAction={busyAction} notice={connectionIssue} progressEvent={progressEvent} selectedPair={selectedPair} onConnect={connectOnce} onDisconnect={() => void disconnect()} onRefresh={() => void refreshServerData()} onServerAction={(method) => void serverAction(method)} onChoosePair={choosePair} onConnected={onConnected} onPage={setPage} /></div><footer className="app-footer"><span>MCSC Desktop · Carbon UI</span><span>Verbindungsprinzip: SSH über Schlüssel oder Passwort · kein zusätzlicher Server-Port</span></footer></main>
      </div>
    </Theme>
  );
}
