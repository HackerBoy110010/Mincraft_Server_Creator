export type KeySource = 'system-agent' | 'key-file' | 'password';

export interface SshCredentials {
  password?: string;
  keyPassphrase?: string;
}

export interface ConnectionProfile {
  label: string;
  host: string;
  username: string;
  port: number;
  serverPath: string;
  mcscProfile: string;
  keySource: KeySource;
  keyPath?: string;
}

export interface BridgeEvent {
  event: string;
  id?: string | number;
  data?: Record<string, unknown>;
  message?: string;
}

export interface BridgeConnectionResult {
  ok: boolean;
  error?: string;
  credentialWarning?: string;
  hello?: Record<string, unknown>;
  profile?: Record<string, unknown>;
}

export interface RememberedPasswordStatus {
  available: boolean;
  saved: boolean;
  message?: string;
}

export interface DesktopUpdateState {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error' | 'unsupported' | 'development';
  currentVersion?: string;
  version?: string;
  releaseName?: string;
  percent?: number;
  message?: string;
}

export interface McscUpdateInfo {
  status: 'no-release' | 'up-to-date' | 'update-available' | 'unsupported';
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  install_supported: boolean;
  reason?: string | null;
  release_url?: string;
}

export interface DesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  getConnection(): Promise<ConnectionProfile | null>;
  getRememberedPasswordStatus(profile: ConnectionProfile): Promise<RememberedPasswordStatus>;
  forgetRememberedPassword(): Promise<{ ok: boolean; error?: string }>;
  saveConnection(profile: ConnectionProfile): Promise<{ ok: boolean; error?: string }>;
  connectToServer(profile: ConnectionProfile, credentials?: SshCredentials, options?: { rememberPassword?: boolean }): Promise<BridgeConnectionResult>;
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  disconnect(): Promise<{ ok: boolean }>;
  onBridgeEvent(listener: (event: BridgeEvent) => void): () => void;
  beginLocalDownload(fileName: string, size: number, sha256: string): Promise<{ transfer_id: string } | null>;
  writeLocalDownloadChunk(transferId: string, offset: number, data: string): Promise<{ received: number }>;
  finishLocalDownload(transferId: string, sha256: string): Promise<{ saved: boolean; path: string; size: number }>;
  cancelLocalDownload(transferId: string): Promise<{ cancelled: boolean }>;
  choosePrivateKey(): Promise<string | null>;
  getAppVersion(): Promise<string>;
  getAppUpdateState(): Promise<DesktopUpdateState>;
  checkAppUpdates(): Promise<DesktopUpdateState>;
  downloadAppUpdate(): Promise<{ ok: boolean; state: DesktopUpdateState }>;
  installAppUpdate(): Promise<{ ok: boolean; state: DesktopUpdateState }>;
  onAppUpdateEvent(listener: (state: DesktopUpdateState) => void): () => void;
}

declare global {
  interface Window {
    mcsc?: DesktopBridge;
  }
}
