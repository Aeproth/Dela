import type {
  AddPaneMemberInput,
  AssetInfo,
  AssetKind,
  AuthResponse,
  AuthTokens,
  CanvasOp,
  CanvasOpInput,
  CreateDirectTrustGrantInput,
  CreatePaneInput,
  CreateReportInput,
  CreateStickyNoteInput,
  DeleteAccountResponse,
  DevicePendingSyncItem,
  DeviceRecord,
  DeviceSyncAckInput,
  DeviceSyncStateRecord,
  DeviceTrustGrantRecord,
  FriendSharedWallpaperResponse,
  FriendsOverview,
  FriendWallpaperPermissionStatus,
  InviteCodeInfo,
  LoginInput,
  PaneDetail,
  PaneMemberInfo,
  PaneSummary,
  PublicDeviceSummary,
  RegisterDeviceInput,
  RegisterInput,
  SendPaneResult,
  ServerPushCapabilities,
  SessionInfo,
  SharedWallpaperRecord,
  SharedWallpaperSource,
  StickyNoteRecord,
  SurfaceRenderDocument,
  SurfaceRenderTarget,
  TemporaryWallpaperRecord,
  TrustGrantsOverview,
  UpdateDevicePushTokenInput,
  UpdateMyPanePrefsInput,
  UpdatePaneInput,
  UpdatePaneMemberInput,
  UpdateProfileInput,
  UpdateStickyNoteInput,
  UpdateTrustGrantInput,
  UserProfile,
  UserSearchResult,
  WsTicketResponse,
} from '@pane/shared';
import { getExistingLocalDeviceId } from './device.js';
import {
  bootstrapNativeServerUrl,
  clearSecureAuthTokens,
  getAndroidSyncedTokens,
  getNativeConfiguredServerUrl,
  isTauriRuntime,
  loadSecureAuthTokens,
  refreshNativeAuthTokens,
  saveSecureAuthTokens,
  setNativeConfiguredServerUrl,
} from './platform.js';
import { readStorage, removeStorage, writeStorage } from './storage.js';

const STORAGE_KEY_TOKENS = 'pane.auth.tokens.v1';
const STORAGE_KEY_SERVER_URL = 'pane.server.url.v1';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly issues?: Array<{ path: string; message: string }>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const INVISIBLE_URL_CHARS = /[\u200B-\u200F\u2060\uFEFF]/g;

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.replace(INVISIBLE_URL_CHARS, '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Server URL must include https:// (for example, https://pane.example.com)');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must use http:// or https://');
  }
  // Normalize accidental trailing dot from mobile keyboards on IPv4/localhost hosts (e.g. http://192.168.3.2.:4100)
  const strippedHost = parsed.hostname.replace(/\.+$/, '');
  if (
    strippedHost !== parsed.hostname &&
    (strippedHost.toLowerCase() === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(strippedHost))
  ) {
    parsed.hostname = strippedHost;
  }
  return parsed.origin;
}

export function getConfiguredServerUrl(): string | null {
  const stored = readStorage(STORAGE_KEY_SERVER_URL);
  if (!stored) return null;
  try {
    const normalized = normalizeServerUrl(stored);
    return normalized || null;
  } catch {
    return null;
  }
}

export function setConfiguredServerUrl(raw: string | null): string | null {
  if (!raw || !raw.trim()) {
    removeStorage(STORAGE_KEY_SERVER_URL);
    return null;
  }
  const normalized = normalizeServerUrl(raw);
  writeStorage(STORAGE_KEY_SERVER_URL, normalized);
  return normalized;
}

export function getBuildDefaultServerUrl(): string | null {
  const configured = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim();
  return configured ? configured.replace(/\/$/, '') : null;
}

export function getApiBaseUrl(): string {
  const runtimeOverride = getConfiguredServerUrl();
  if (runtimeOverride) return runtimeOverride;
  const buildDefault = getBuildDefaultServerUrl();
  if (buildDefault) return buildDefault;
  // Never bake a localhost development fallback into production Tauri release bundles
  if (import.meta.env.DEV && isTauriRuntime()) return 'http://127.0.0.1:4000';
  return '';
}

function resolveRequiredApiBaseUrl(): string {
  const base = getApiBaseUrl();
  if (!base && isTauriRuntime()) {
    throw new Error(
      'No Pane server URL is configured yet. Enter your HTTPS Pane server address and tap Save Server first.',
    );
  }
  return base;
}

export interface ServerUrlSyncResult {
  synced: boolean;
  serverUrl: string | null;
  needsReload: boolean;
}

/**
 * Synchronizes the configured server URL between Rust `NativeIntegrationConfig` (authoritative
 * for dynamic production CSP) and WebView `localStorage`.
 * - If Rust already has a server URL, mirrors it to `localStorage`.
 * - If upgrading from an older install where `localStorage` holds a URL but Rust has none,
 *   calls one-time `bootstrap_initial_server_url` and reports `needsReload: true` so the page
 *   reloads once with the exact dynamic CSP header.
 */
export async function syncConfiguredServerUrlWithNative(): Promise<ServerUrlSyncResult> {
  if (!isTauriRuntime()) {
    return { synced: false, serverUrl: getConfiguredServerUrl(), needsReload: false };
  }

  let nativeUrl: string | null = null;
  try {
    nativeUrl = await getNativeConfiguredServerUrl();
  } catch {
    return { synced: false, serverUrl: getConfiguredServerUrl(), needsReload: false };
  }

  const localUrl = getConfiguredServerUrl();
  if (nativeUrl) {
    if (localUrl !== nativeUrl) {
      writeStorage(STORAGE_KEY_SERVER_URL, nativeUrl);
    }
    return { synced: true, serverUrl: nativeUrl, needsReload: false };
  }

  if (localUrl) {
    try {
      const bootstrapped = await bootstrapNativeServerUrl(localUrl);
      if (bootstrapped) {
        writeStorage(STORAGE_KEY_SERVER_URL, bootstrapped);
        return { synced: true, serverUrl: bootstrapped, needsReload: true };
      }
    } catch {
      // e.g. legacy cleartext http:// URL rejected by release build policy
      return { synced: false, serverUrl: null, needsReload: false };
    }
  }

  return { synced: true, serverUrl: null, needsReload: false };
}

export async function clearLocalAuthSession(): Promise<void> {
  cachedSecureTokens = null;
  removeStorage(STORAGE_KEY_TOKENS);
  if (isTauriRuntime() || tokenStoreMode === 'native_secure') {
    await clearSecureAuthTokens().catch(() => {});
  }
  if (lastTokenStoreStatus === 'loaded_secure' || lastTokenStoreStatus === 'migrated') {
    lastTokenStoreStatus = 'empty';
  }
  notifyTokenListeners(null);
}

/**
 * Switches the active Pane server URL with strict security guards:
 * - Requires logged-out state (rejects while active session tokens exist or OS vault is unavailable).
 * - In Tauri runtime, clears any residual OS token vault state BEFORE saving the new origin in Rust,
 *   and returns `needsReload: true` so WebView reloads with the updated per-origin production CSP.
 */
export async function switchConfiguredServerUrl(
  raw: string | null,
): Promise<{ serverUrl: string | null; needsReload: boolean }> {
  if (lastTokenStoreStatus === 'temporarily_unavailable') {
    throw new Error(
      'Secure token storage is temporarily unavailable. Retry before switching servers.',
    );
  }
  if (loadStoredTokens() !== null) {
    throw new Error('Sign out before changing the Pane server URL.');
  }

  const normalized = raw && raw.trim() ? normalizeServerUrl(raw) : null;

  if (!isTauriRuntime()) {
    const saved = setConfiguredServerUrl(normalized);
    return { serverUrl: saved, needsReload: false };
  }

  const saved = await setNativeConfiguredServerUrl(normalized);
  // Ensure no stale tokens remain in memory or localStorage before activating the new server
  cachedSecureTokens = null;
  removeStorage(STORAGE_KEY_TOKENS);
  notifyTokenListeners(null);
  setConfiguredServerUrl(saved);
  return { serverUrl: saved, needsReload: true };
}

export type TokenStoreInitStatus =
  | 'web_local_storage'
  | 'loaded_secure'
  | 'migrated'
  | 'empty'
  | 'corrupted'
  | 'temporarily_unavailable'
  | 'migration_failed'
  | 'unsupported';

export interface TokenStoreInitResult {
  status: TokenStoreInitStatus;
  backend: string;
  error?: string;
}

export interface TokenStoreInitOptions {
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

type TokenStoreMode = 'uninitialized' | 'web_local_storage' | 'native_secure';

const DEFAULT_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 75;

let cachedSecureTokens: AuthTokens | null = null;
let tokenStoreMode: TokenStoreMode = 'uninitialized';
let lastTokenStoreStatus: TokenStoreInitStatus | null = null;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLegacyLocalStorageTokens(): AuthTokens | null {
  try {
    const raw = readStorage(STORAGE_KEY_TOKENS);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthTokens;
    if (
      typeof parsed.accessToken === 'string' &&
      parsed.accessToken.length > 0 &&
      typeof parsed.refreshToken === 'string' &&
      parsed.refreshToken.length > 0
    ) {
      return {
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresInSeconds:
          typeof parsed.expiresInSeconds === 'number' && parsed.expiresInSeconds > 0
            ? parsed.expiresInSeconds
            : 900,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isSecureTokenStorageActive(): boolean {
  return tokenStoreMode === 'native_secure' || isTauriRuntime();
}

export function __resetTokenStoreForTests(): void {
  cachedSecureTokens = null;
  tokenStoreMode = 'uninitialized';
  lastTokenStoreStatus = null;
}

async function loadSecureTokensWithRetry(
  maxRetries: number,
  retryDelayMs: number,
) {
  let attempt = 0;
  while (true) {
    try {
      const res = await loadSecureAuthTokens();
      if (res.temporarilyUnavailable && attempt < maxRetries) {
        attempt += 1;
        await sleep(retryDelayMs * attempt);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < maxRetries) {
        attempt += 1;
        await sleep(retryDelayMs * attempt);
        continue;
      }
      throw err;
    }
  }
}

async function saveSecureTokensWithRetry(
  tokens: AuthTokens,
  maxRetries: number,
  retryDelayMs: number,
) {
  let attempt = 0;
  while (true) {
    try {
      const res = await saveSecureAuthTokens(tokens);
      if (res.supported && res.verified) {
        return res;
      }
      if (attempt < maxRetries) {
        attempt += 1;
        await sleep(retryDelayMs * attempt);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < maxRetries) {
        attempt += 1;
        await sleep(retryDelayMs * attempt);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Initializes secure OS token storage on native Tauri runtimes (Windows DPAPI / Android Keystore)
 * and performs verified migration from legacy plaintext `localStorage`:
 * - Only removes legacy `localStorage` tokens AFTER secure write + decrypt read-back verification succeeds.
 * - Strictly separates permanent corruption (controlled cleanup) from temporary DPAPI/Keystore
 *   unavailability (NEVER deletes existing encrypted tokens; supports recovery without re-login).
 * - Enforces an absolute ban on writing auth tokens into `localStorage` on Tauri runtimes.
 * - Plain web browsers continue using `localStorage` unchanged.
 */
export async function initializeAuthTokenStore(
  options: TokenStoreInitOptions = {},
): Promise<TokenStoreInitResult> {
  const maxRetries = options.maxTransientRetries ?? DEFAULT_TRANSIENT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  if (!isTauriRuntime()) {
    tokenStoreMode = 'web_local_storage';
    cachedSecureTokens = null;
    lastTokenStoreStatus = 'web_local_storage';
    return { status: 'web_local_storage', backend: 'localStorage' };
  }

  tokenStoreMode = 'native_secure';

  let loaded;
  try {
    loaded = await loadSecureTokensWithRetry(maxRetries, retryDelayMs);
  } catch (err) {
    // Transient IPC / OS secure storage failure: NEVER wipe existing encrypted vault on disk!
    cachedSecureTokens = null;
    lastTokenStoreStatus = 'temporarily_unavailable';
    return {
      status: 'temporarily_unavailable',
      backend: 'native-secure-store',
      error:
        err instanceof Error
          ? err.message
          : 'Secure OS token storage is temporarily unavailable. Please try again.',
    };
  }

  if (!loaded.supported) {
    // Absolute ban on plaintext localStorage in Tauri: remain in native_secure fail-closed mode
    cachedSecureTokens = null;
    removeStorage(STORAGE_KEY_TOKENS);
    lastTokenStoreStatus = 'unsupported';
    return {
      status: 'unsupported',
      backend: loaded.backend || 'unsupported',
      error: 'Secure OS token storage is unavailable on this platform.',
    };
  }

  if (loaded.temporarilyUnavailable) {
    // Transient DPAPI/Keystore unavailability: preserve encrypted tokens untouched so user can recover
    cachedSecureTokens = null;
    lastTokenStoreStatus = 'temporarily_unavailable';
    return {
      status: 'temporarily_unavailable',
      backend: loaded.backend,
      error:
        loaded.error ??
        'Secure OS token storage is temporarily unavailable. Please retry without signing out.',
    };
  }

  if (loaded.corrupted) {
    // Permanent corruption / invalidated key -> controlled cleanup
    cachedSecureTokens = null;
    removeStorage(STORAGE_KEY_TOKENS);
    await clearSecureAuthTokens().catch(() => {});
    notifyTokenListeners(null);
    lastTokenStoreStatus = 'corrupted';
    return {
      status: 'corrupted',
      backend: loaded.backend,
      error:
        loaded.error ??
        'Stored encrypted session could not be decrypted. Please sign in again.',
    };
  }

  if (loaded.tokens) {
    cachedSecureTokens = loaded.tokens;
    // Clean up any leftover legacy plaintext entry now that secure storage holds the session
    removeStorage(STORAGE_KEY_TOKENS);
    notifyTokenListeners(loaded.tokens);
    lastTokenStoreStatus = 'loaded_secure';
    return { status: 'loaded_secure', backend: loaded.backend };
  }

  // Secure store is empty — check for legacy plaintext localStorage tokens to migrate seamlessly
  const legacy = readLegacyLocalStorageTokens();
  if (!legacy) {
    cachedSecureTokens = null;
    lastTokenStoreStatus = 'empty';
    return { status: 'empty', backend: loaded.backend };
  }

  try {
    const saved = await saveSecureTokensWithRetry(legacy, maxRetries, retryDelayMs);
    if (!saved.supported || !saved.verified) {
      throw new Error('Secure token storage could not verify saved session');
    }

    // Independent read-back verification before deleting legacy plaintext localStorage
    const verify = await loadSecureTokensWithRetry(maxRetries, retryDelayMs);
    if (
      verify.corrupted ||
      verify.temporarilyUnavailable ||
      !verify.tokens ||
      verify.tokens.accessToken !== legacy.accessToken ||
      verify.tokens.refreshToken !== legacy.refreshToken
    ) {
      throw new Error('Secure token migration read-back mismatch');
    }

    // ONLY delete legacy localStorage tokens after secure storage has been verified
    removeStorage(STORAGE_KEY_TOKENS);
    cachedSecureTokens = verify.tokens;
    notifyTokenListeners(verify.tokens);
    lastTokenStoreStatus = 'migrated';
    return { status: 'migrated', backend: saved.backend || loaded.backend };
  } catch (err) {
    // Never leave plaintext tokens behind in insecure localStorage on migration failure
    removeStorage(STORAGE_KEY_TOKENS);
    cachedSecureTokens = null;
    notifyTokenListeners(null);
    lastTokenStoreStatus = 'migration_failed';
    return {
      status: 'migration_failed',
      backend: loaded.backend,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to migrate session into secure OS storage. Please sign in again.',
    };
  }
}

export function loadStoredTokens(): AuthTokens | null {
  if (isTauriRuntime() || tokenStoreMode === 'native_secure') {
    return cachedSecureTokens;
  }
  return readLegacyLocalStorageTokens();
}

type TokensListener = (tokens: AuthTokens | null) => void;
const tokenListeners = new Set<TokensListener>();

function notifyTokenListeners(tokens: AuthTokens | null): void {
  for (const listener of tokenListeners) {
    try {
      listener(tokens);
    } catch {
      // Non-fatal listener error
    }
  }
}

export function onTokensChanged(listener: TokensListener): () => void {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
}

export function saveStoredTokens(tokens: AuthTokens | null): void {
  // Absolute ban: Tauri runtimes NEVER write auth tokens into plaintext localStorage
  if (isTauriRuntime() || tokenStoreMode === 'native_secure') {
    removeStorage(STORAGE_KEY_TOKENS);
    if (!tokens) {
      cachedSecureTokens = null;
      void clearSecureAuthTokens().catch(() => {});
      notifyTokenListeners(null);
      return;
    }
    if (tokenStoreMode !== 'native_secure') {
      throw new Error(
        'Secure OS token storage is not initialized; refusing to write tokens to localStorage.',
      );
    }
    cachedSecureTokens = tokens;
    void saveSecureTokensWithRetry(
      tokens,
      DEFAULT_TRANSIENT_RETRIES,
      DEFAULT_RETRY_DELAY_MS,
    ).catch(() => {
      // Do NOT wipe existing encrypted vault on a transient write failure; never fall back to localStorage
      removeStorage(STORAGE_KEY_TOKENS);
    });
    notifyTokenListeners(tokens);
    return;
  }

  if (!tokens) {
    removeStorage(STORAGE_KEY_TOKENS);
  } else {
    writeStorage(STORAGE_KEY_TOKENS, JSON.stringify(tokens));
  }
  notifyTokenListeners(tokens);
}

export async function persistAuthTokens(
  tokens: AuthTokens | null,
  options: TokenStoreInitOptions = {},
): Promise<void> {
  // Plain web browser path only
  if (!isTauriRuntime() && tokenStoreMode !== 'native_secure') {
    saveStoredTokens(tokens);
    return;
  }

  // Absolute ban: never allow plaintext tokens in localStorage on Tauri
  removeStorage(STORAGE_KEY_TOKENS);
  if (!tokens) {
    cachedSecureTokens = null;
    await clearSecureAuthTokens().catch(() => {});
    notifyTokenListeners(null);
    return;
  }

  if (tokenStoreMode !== 'native_secure') {
    throw new Error(
      'Secure OS token storage is not initialized; refusing to write tokens to localStorage.',
    );
  }

  const maxRetries = options.maxTransientRetries ?? DEFAULT_TRANSIENT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const saved = await saveSecureTokensWithRetry(tokens, maxRetries, retryDelayMs);
  if (!saved.supported || !saved.verified) {
    // Do NOT delete existing encrypted vault on a transient save failure, and NEVER write localStorage
    throw new Error('Failed to store authentication tokens in secure OS storage');
  }

  cachedSecureTokens = tokens;
  lastTokenStoreStatus = 'loaded_secure';
  notifyTokenListeners(tokens);
}

/**
 * On Android, PaneSyncWorker may rotate refresh tokens in the background while WebView is paused.
 * Adopting those newer tokens before calling /api/auth/refresh prevents token-reuse revocation.
 */
export async function adoptAndroidWorkerTokensIfNeeded(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const synced = await getAndroidSyncedTokens();
    if (
      synced.supported &&
      synced.rotatedByWorker &&
      synced.accessToken &&
      synced.refreshToken
    ) {
      await persistAuthTokens({
        accessToken: synced.accessToken,
        refreshToken: synced.refreshToken,
        expiresInSeconds: 900,
      });
      return true;
    }
  } catch {
    // Non-fatal on non-Android or unavailable plugin
  }
  return false;
}

let inflightRefresh: Promise<AuthResponse | null> | null = null;

async function parseError(res: Response): Promise<ApiError> {
  try {
    const data = (await res.json()) as {
      error?: string;
      issues?: Array<{ path: string; message: string }>;
    };
    return new ApiError(
      data.error ?? `Request failed (${res.status})`,
      res.status,
      data.issues,
    );
  } catch {
    return new ApiError(`Request failed (${res.status})`, res.status);
  }
}

async function performRefresh(failedAccessToken?: string): Promise<AuthResponse | null> {
  let tokens = loadStoredTokens();
  if (!tokens?.refreshToken && isTauriRuntime()) {
    // Re-hydrate from OS secure storage in case a background worker/agent rotated or memory cache cleared
    const reloaded = await loadSecureAuthTokens().catch(() => null);
    if (reloaded?.supported && reloaded.tokens?.refreshToken) {
      cachedSecureTokens = reloaded.tokens;
      lastTokenStoreStatus = 'loaded_secure';
      notifyTokenListeners(reloaded.tokens);
      tokens = reloaded.tokens;
    }
  }
  if (!tokens?.refreshToken) return null;
  const baseUrl = getApiBaseUrl();
  if (!baseUrl && isTauriRuntime()) return null;

  // On native Tauri runtimes (Android & Windows), serialize refresh through the native OS lock
  // (Android `PaneSyncWorker.authRefreshLock` / Windows named mutex `Local\PaneAuthRefreshMutex_*`)
  // so WebView JS and background workers/agents NEVER submit the same single-use refresh token twice.
  if (isTauriRuntime()) {
    const nativeRefresh = await refreshNativeAuthTokens({
      serverUrl: baseUrl,
      failedAccessToken: failedAccessToken ?? tokens.accessToken,
      failedRefreshToken: tokens.refreshToken,
    }).catch(() => null);

    if (nativeRefresh?.supported) {
      if (
        nativeRefresh.refreshed &&
        nativeRefresh.accessToken &&
        nativeRefresh.refreshToken
      ) {
        const nextTokens: AuthTokens = {
          accessToken: nativeRefresh.accessToken,
          refreshToken: nativeRefresh.refreshToken,
          expiresInSeconds: nativeRefresh.expiresInSeconds ?? 900,
        };
        cachedSecureTokens = nextTokens;
        lastTokenStoreStatus = 'loaded_secure';
        notifyTokenListeners(nextTokens);

        // Fetch authoritative user profile with the fresh access token
        try {
          const meRes = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${nextTokens.accessToken}` },
          });
          if (meRes.ok) {
            const meData = (await meRes.json()) as { user: UserProfile };
            return { user: meData.user, tokens: nextTokens };
          }
        } catch {
          // Non-fatal: tokens are already rotated and active
        }
        return { user: null as unknown as UserProfile, tokens: nextTokens };
      }

      if (nativeRefresh.authRejected) {
        // Server explicitly rejected the refresh token (400/401/403)
        await persistAuthTokens(null);
      }
      // Transient failure (network drop / 429 / 5xx): keep existing tokens intact!
      return null;
    }
  }

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: tokens.refreshToken }),
    });
  } catch {
    // Transient network error: NEVER wipe valid stored tokens
    return null;
  }

  if (!res.ok) {
    // Only clear stored session when the server explicitly rejects auth (400/401/403).
    // Never destroy tokens on transient 429 rate-limits or 5xx outages.
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      await persistAuthTokens(null);
    }
    return null;
  }

  const data = (await res.json()) as AuthResponse;
  await persistAuthTokens(data.tokens);
  return data;
}

export async function refreshSession(failedAccessToken?: string): Promise<AuthResponse | null> {
  if (!inflightRefresh) {
    inflightRefresh = performRefresh(failedAccessToken).finally(() => {
      inflightRefresh = null;
    });
  }
  return inflightRefresh;
}

async function authedFetch(
  path: string,
  init: RequestInit = {},
  retryOn401 = true,
): Promise<Response> {
  let tokens = loadStoredTokens();
  if (!tokens?.accessToken && isTauriRuntime()) {
    // Recover seamlessly if a native worker rotated tokens or memory cache was empty
    const adopted = await adoptAndroidWorkerTokensIfNeeded().catch(() => false);
    if (adopted) {
      tokens = loadStoredTokens();
    } else {
      const reloaded = await loadSecureAuthTokens().catch(() => null);
      if (reloaded?.supported && reloaded.tokens?.accessToken) {
        cachedSecureTokens = reloaded.tokens;
        lastTokenStoreStatus = 'loaded_secure';
        notifyTokenListeners(reloaded.tokens);
        tokens = reloaded.tokens;
      }
    }
  }

  const headers = new Headers(init.headers);
  if (tokens?.accessToken) {
    headers.set('Authorization', `Bearer ${tokens.accessToken}`);
  }

  const res = await fetch(`${resolveRequiredApiBaseUrl()}${path}`, {
    ...init,
    headers,
  });

  if (res.status === 401 && retryOn401 && tokens?.refreshToken) {
    const adoptedFromAndroidWorker = await adoptAndroidWorkerTokensIfNeeded();
    if (adoptedFromAndroidWorker) {
      return authedFetch(path, init, false);
    }
    const refreshed = await refreshSession(tokens.accessToken);
    if (refreshed) {
      return authedFetch(path, init, false);
    }
  }

  return res;
}

export const api = {
  async register(input: RegisterInput): Promise<AuthResponse> {
    const res = await fetch(`${resolveRequiredApiBaseUrl()}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as AuthResponse;
    await persistAuthTokens(data.tokens);
    return data;
  },

  async login(input: LoginInput): Promise<AuthResponse> {
    const res = await fetch(`${resolveRequiredApiBaseUrl()}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as AuthResponse;
    await persistAuthTokens(data.tokens);
    return data;
  },

  async logout(allDevices = false): Promise<void> {
    const tokens = loadStoredTokens();
    const localDeviceId = getExistingLocalDeviceId();
    try {
      if (tokens?.accessToken) {
        await authedFetch(
          '/api/auth/logout',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              refreshToken: tokens.refreshToken,
              allDevices,
              ...(localDeviceId ? { deviceId: localDeviceId } : {}),
            }),
          },
          false,
        );
      }
    } finally {
      await persistAuthTokens(null);
    }
  },

  async deleteAccount(password: string): Promise<DeleteAccountResponse> {
    const res = await authedFetch(
      '/api/account',
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password,
          confirmation: 'DELETE',
        }),
      },
      false,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as DeleteAccountResponse;
    await persistAuthTokens(null);
    return data;
  },

  async getMe(): Promise<UserProfile> {
    const res = await authedFetch('/api/auth/me');
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { user: UserProfile };
    return data.user;
  },

  async requestWsTicket(deviceId?: string | null): Promise<WsTicketResponse> {
    const res = await authedFetch('/api/auth/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(deviceId ? { deviceId } : {}),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as WsTicketResponse;
  },

  async listSessions(): Promise<SessionInfo[]> {
    const tokens = loadStoredTokens();
    const headers: Record<string, string> = {};
    if (tokens?.refreshToken) {
      headers['X-Pane-Refresh-Token'] = tokens.refreshToken;
    }
    const res = await authedFetch('/api/auth/sessions', { headers });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { sessions: SessionInfo[] };
    return data.sessions;
  },

  async updateProfile(input: UpdateProfileInput): Promise<UserProfile> {
    const res = await authedFetch('/api/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { user: UserProfile };
    return data.user;
  },

  async uploadAvatar(file: File): Promise<UserProfile> {
    const form = new FormData();
    form.append('file', file);
    const res = await authedFetch('/api/profile/avatar', {
      method: 'POST',
      body: form,
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { user: UserProfile };
    return data.user;
  },

  async fetchAssetBlob(assetUrl: string): Promise<Blob> {
    const res = await authedFetch(assetUrl);
    if (!res.ok) throw await parseError(res);
    return res.blob();
  },

  async uploadAsset(
    file: File,
    kind: Exclude<AssetKind, 'avatar'> = 'wallpaper',
  ): Promise<AssetInfo> {
    const form = new FormData();
    form.append('file', file);
    const res = await authedFetch(`/api/assets?kind=${encodeURIComponent(kind)}`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { asset: AssetInfo };
    return data.asset;
  },

  async listPanes(): Promise<PaneSummary[]> {
    const res = await authedFetch('/api/panes');
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { panes: PaneSummary[] };
    return data.panes;
  },

  async createPane(input: Partial<CreatePaneInput>): Promise<PaneDetail> {
    const res = await authedFetch('/api/panes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pane: PaneDetail };
    return data.pane;
  },

  async openPersonalPane(): Promise<PaneDetail> {
    const res = await authedFetch('/api/panes/personal', {
      method: 'POST',
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pane: PaneDetail };
    return data.pane;
  },

  async openFriendPane(friendUserId: string): Promise<PaneDetail> {
    const res = await this.openFriendPaneWithWallpaper(friendUserId);
    return res.pane;
  },

  async openFriendPaneWithWallpaper(friendUserId: string): Promise<{
    pane: PaneDetail;
    friendSharedWallpaper: FriendSharedWallpaperResponse | null;
  }> {
    const res = await authedFetch(
      `/api/panes/with-friend/${encodeURIComponent(friendUserId)}`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      pane: PaneDetail;
      friendSharedWallpaper?: FriendSharedWallpaperResponse | null;
    };
    return {
      pane: data.pane,
      friendSharedWallpaper: data.friendSharedWallpaper ?? null,
    };
  },

  async sendPane(
    paneId: string,
    recipientUserId?: string,
    idempotencyKey?: string,
  ): Promise<SendPaneResult> {
    const body: Record<string, string> = {};
    if (recipientUserId) body.recipientUserId = recipientUserId;
    if (idempotencyKey) body.idempotencyKey = idempotencyKey;
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/send`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { result: SendPaneResult };
    return data.result;
  },

  async getPane(paneId: string, afterSeq = 0): Promise<PaneDetail> {
    const suffix = afterSeq > 0 ? `?afterSeq=${afterSeq}` : '';
    const res = await authedFetch(`/api/panes/${encodeURIComponent(paneId)}${suffix}`);
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pane: PaneDetail };
    return data.pane;
  },

  async getPaneSurface(
    paneId: string,
    target: SurfaceRenderTarget = 'app_canvas',
  ): Promise<SurfaceRenderDocument> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/surface?target=${encodeURIComponent(target)}`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { surface: SurfaceRenderDocument };
    return data.surface;
  },

  async updatePane(
    paneId: string,
    input: UpdatePaneInput,
  ): Promise<PaneSummary> {
    const res = await authedFetch(`/api/panes/${encodeURIComponent(paneId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pane: PaneSummary };
    return data.pane;
  },

  async deletePane(paneId: string): Promise<void> {
    const res = await authedFetch(`/api/panes/${encodeURIComponent(paneId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw await parseError(res);
  },

  async appendOps(
    paneId: string,
    ops: CanvasOpInput[],
  ): Promise<{ ops: CanvasOp[]; currentSeq: number }> {
    const res = await authedFetch(`/api/panes/${encodeURIComponent(paneId)}/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops }),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as { ops: CanvasOp[]; currentSeq: number };
  },

  // --- Phase 3: Friends, Invites, Blocking & Reporting ---

  async searchUsers(query: string): Promise<UserSearchResult[]> {
    const res = await authedFetch(
      `/api/users/search?q=${encodeURIComponent(query)}`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { users: UserSearchResult[] };
    return data.users;
  },

  async getFriendsOverview(): Promise<FriendsOverview> {
    const res = await authedFetch('/api/friends');
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as FriendsOverview;
  },

  async sendFriendRequest(
    targetUserId: string,
  ): Promise<{ friendshipId: string; status: 'pending' | 'accepted' }> {
    const res = await authedFetch('/api/friends/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUserId }),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as {
      friendshipId: string;
      status: 'pending' | 'accepted';
    };
  },

  async acceptFriendRequest(requestId: string): Promise<void> {
    const res = await authedFetch(
      `/api/friends/requests/${encodeURIComponent(requestId)}/accept`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async declineFriendRequest(requestId: string): Promise<void> {
    const res = await authedFetch(
      `/api/friends/requests/${encodeURIComponent(requestId)}/decline`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async cancelFriendRequest(requestId: string): Promise<void> {
    const res = await authedFetch(
      `/api/friends/requests/${encodeURIComponent(requestId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async removeFriend(friendUserId: string): Promise<void> {
    const res = await authedFetch(
      `/api/friends/${encodeURIComponent(friendUserId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async createInviteCode(): Promise<InviteCodeInfo> {
    const res = await authedFetch('/api/friends/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxUses: 5, expiresInHours: 72 }),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { invite: InviteCodeInfo };
    return data.invite;
  },

  async redeemInviteCode(code: string): Promise<void> {
    const res = await authedFetch('/api/friends/invites/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw await parseError(res);
  },

  async blockUser(userId: string): Promise<void> {
    const res = await authedFetch('/api/users/block', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (!res.ok) throw await parseError(res);
  },

  async unblockUser(userId: string): Promise<void> {
    const res = await authedFetch(
      `/api/users/block/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async createReport(input: CreateReportInput): Promise<void> {
    const res = await authedFetch('/api/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
  },

  // --- Phase 3: Pane Sharing & Member Permissions ---

  async listPaneMembers(paneId: string): Promise<PaneMemberInfo[]> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/members`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { members: PaneMemberInfo[] };
    return data.members;
  },

  async addPaneMember(
    paneId: string,
    input: AddPaneMemberInput,
  ): Promise<PaneMemberInfo> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { member: PaneMemberInfo };
    return data.member;
  },

  async updatePaneMember(
    paneId: string,
    targetUserId: string,
    input: UpdatePaneMemberInput,
  ): Promise<PaneMemberInfo> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/members/${encodeURIComponent(targetUserId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { member: PaneMemberInfo };
    return data.member;
  },

  async removePaneMember(paneId: string, targetUserId: string): Promise<void> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/members/${encodeURIComponent(targetUserId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async updateMyPanePrefs(
    paneId: string,
    input: UpdateMyPanePrefsInput,
  ): Promise<PaneSummary> {
    const res = await authedFetch(
      `/api/panes/${encodeURIComponent(paneId)}/my-preferences`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pane: PaneSummary };
    return data.pane;
  },

  // --- Phase 3: Sticky Notes ---

  async listStickyNotes(): Promise<{
    inbox: StickyNoteRecord[];
    sent: StickyNoteRecord[];
  }> {
    const res = await authedFetch('/api/sticky-notes');
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as {
      inbox: StickyNoteRecord[];
      sent: StickyNoteRecord[];
    };
  },

  async createStickyNote(
    input: CreateStickyNoteInput,
  ): Promise<StickyNoteRecord> {
    const res = await authedFetch('/api/sticky-notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { note: StickyNoteRecord };
    return data.note;
  },

  async updateStickyNote(
    noteId: string,
    input: UpdateStickyNoteInput,
  ): Promise<StickyNoteRecord> {
    const res = await authedFetch(
      `/api/sticky-notes/${encodeURIComponent(noteId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { note: StickyNoteRecord };
    return data.note;
  },

  async markStickyNoteRead(noteId: string): Promise<StickyNoteRecord> {
    const res = await authedFetch(
      `/api/sticky-notes/${encodeURIComponent(noteId)}/read`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { note: StickyNoteRecord };
    return data.note;
  },

  async deleteStickyNote(noteId: string): Promise<void> {
    const res = await authedFetch(
      `/api/sticky-notes/${encodeURIComponent(noteId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  // --- Phase A: Device Registry & Persistent One-Time Authorization ---

  async registerDeviceWithCapabilities(
    input: RegisterDeviceInput,
  ): Promise<{ device: DeviceRecord; pushCapabilities: ServerPushCapabilities }> {
    const res = await authedFetch('/api/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      device: DeviceRecord;
      pushCapabilities?: ServerPushCapabilities;
    };
    return {
      device: data.device,
      pushCapabilities: data.pushCapabilities ?? { fcmConfigured: false },
    };
  },

  async registerDevice(input: RegisterDeviceInput): Promise<DeviceRecord> {
    const res = await this.registerDeviceWithCapabilities(input);
    return res.device;
  },

  async updateDevicePushToken(
    deviceId: string,
    input: UpdateDevicePushTokenInput,
  ): Promise<{ device: DeviceRecord; pushCapabilities: ServerPushCapabilities }> {
    const res = await authedFetch(
      `/api/devices/${encodeURIComponent(deviceId)}/push-token`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      device: DeviceRecord;
      pushCapabilities?: ServerPushCapabilities;
    };
    return {
      device: data.device,
      pushCapabilities: data.pushCapabilities ?? { fcmConfigured: false },
    };
  },

  async listMyDevices(): Promise<DeviceRecord[]> {
    const res = await authedFetch('/api/devices');
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { devices: DeviceRecord[] };
    return data.devices;
  },

  async listFriendDevices(friendUserId: string): Promise<PublicDeviceSummary[]> {
    const res = await authedFetch(
      `/api/friends/${encodeURIComponent(friendUserId)}/devices`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { devices: PublicDeviceSummary[] };
    return data.devices;
  },

  async revokeDevice(deviceId: string): Promise<void> {
    const res = await authedFetch(
      `/api/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  async getDevicePendingSync(deviceId: string): Promise<DevicePendingSyncItem[]> {
    const res = await authedFetch(
      `/api/devices/${encodeURIComponent(deviceId)}/pending-sync`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { pending: DevicePendingSyncItem[] };
    return data.pending;
  },

  async ackDeviceSync(
    deviceId: string,
    input: DeviceSyncAckInput,
  ): Promise<DeviceSyncStateRecord> {
    const res = await this.ackDeviceSyncWithTemp(deviceId, input);
    return res.syncState;
  },

  async ackDeviceSyncWithTemp(
    deviceId: string,
    input: DeviceSyncAckInput,
  ): Promise<{
    syncState: DeviceSyncStateRecord;
    temporaryWallpaper: TemporaryWallpaperRecord | null;
  }> {
    const res = await authedFetch(
      `/api/devices/${encodeURIComponent(deviceId)}/sync-ack`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      syncState: DeviceSyncStateRecord;
      temporaryWallpaper?: TemporaryWallpaperRecord | null;
    };
    return {
      syncState: data.syncState,
      temporaryWallpaper: data.temporaryWallpaper ?? null,
    };
  },

  async listTrustGrants(): Promise<TrustGrantsOverview> {
    const res = await authedFetch('/api/trust-grants');
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as TrustGrantsOverview;
  },

  async updateFriendWallpaperPermission(
    friendUserId: string,
    status: FriendWallpaperPermissionStatus,
  ): Promise<{
    ok: true;
    friendUserId: string;
    status: FriendWallpaperPermissionStatus;
    clearedPendingCount: number;
    grants: DeviceTrustGrantRecord[];
  }> {
    const res = await authedFetch(
      `/api/friends/${encodeURIComponent(friendUserId)}/wallpaper-permission`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      },
    );
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as {
      ok: true;
      friendUserId: string;
      status: FriendWallpaperPermissionStatus;
      clearedPendingCount: number;
      grants: DeviceTrustGrantRecord[];
    };
  },

  async createDirectTrustGrant(
    input: CreateDirectTrustGrantInput,
  ): Promise<DeviceTrustGrantRecord> {
    const res = await authedFetch('/api/trust-grants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { grant: DeviceTrustGrantRecord };
    return data.grant;
  },

  async updateTrustGrant(
    grantId: string,
    input: UpdateTrustGrantInput,
  ): Promise<DeviceTrustGrantRecord> {
    const res = await authedFetch(
      `/api/trust-grants/${encodeURIComponent(grantId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { grant: DeviceTrustGrantRecord };
    return data.grant;
  },

  async revokeTrustGrant(grantId: string): Promise<void> {
    const res = await authedFetch(
      `/api/trust-grants/${encodeURIComponent(grantId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw await parseError(res);
  },

  // --- Shared Original Wallpapers & 24-Hour Temporary Wallpaper Lifecycle ---

  async getMySharedWallpaper(): Promise<SharedWallpaperRecord | null> {
    const res = await authedFetch('/api/wallpaper/shared');
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      sharedWallpaper: SharedWallpaperRecord | null;
    };
    return data.sharedWallpaper ?? null;
  },

  async upsertMySharedWallpaper(input: {
    assetId: string;
    sharingEnabled?: boolean;
    sourceLabel?: SharedWallpaperSource;
  }): Promise<{
    sharedWallpaper: SharedWallpaperRecord;
    invalidatedTempCount: number;
  }> {
    const res = await authedFetch('/api/wallpaper/shared', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as {
      sharedWallpaper: SharedWallpaperRecord;
      invalidatedTempCount: number;
    };
  },

  async setMySharedWallpaperSharing(
    sharingEnabled: boolean,
  ): Promise<SharedWallpaperRecord> {
    const res = await authedFetch('/api/wallpaper/shared', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sharingEnabled }),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { sharedWallpaper: SharedWallpaperRecord };
    return data.sharedWallpaper;
  },

  async deleteMySharedWallpaper(): Promise<void> {
    const res = await authedFetch('/api/wallpaper/shared', {
      method: 'DELETE',
    });
    if (!res.ok) throw await parseError(res);
  },

  async getFriendSharedWallpaper(
    friendUserId: string,
  ): Promise<FriendSharedWallpaperResponse> {
    const res = await authedFetch(
      `/api/friends/${encodeURIComponent(friendUserId)}/shared-wallpaper`,
    );
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as FriendSharedWallpaperResponse;
  },

  async listActiveTemporaryWallpapers(
    deviceId?: string | null,
  ): Promise<TemporaryWallpaperRecord[]> {
    const suffix = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
    const res = await authedFetch(`/api/temporary-wallpapers/active${suffix}`);
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpapers: TemporaryWallpaperRecord[];
    };
    return data.temporaryWallpapers ?? [];
  },

  async getTemporaryWallpaper(id: string): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}`,
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async confirmTemporaryWallpaperApply(
    id: string,
    input: {
      applied: boolean;
      homeApplied?: boolean;
      lockApplied?: boolean;
      errorMessage?: string | null;
    },
  ): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/confirm-apply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async declineTemporaryWallpaper(id: string): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/decline`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async keepTemporaryWallpaperPermanent(
    id: string,
    input?: { permanentAssetId?: string | null },
  ): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/keep-permanent`,
      {
        method: 'POST',
        ...(input?.permanentAssetId
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ permanentAssetId: input.permanentAssetId }),
            }
          : {}),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async revertTemporaryWallpaperNow(id: string): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/revert-now`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async confirmTemporaryWallpaperReverted(
    id: string,
    input: {
      reverted: boolean;
      homeRestored?: boolean;
      lockRestored?: boolean;
      errorMessage?: string | null;
    },
  ): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/confirm-reverted`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },

  async markTemporaryWallpaperSaved(id: string): Promise<TemporaryWallpaperRecord> {
    const res = await authedFetch(
      `/api/temporary-wallpapers/${encodeURIComponent(id)}/mark-saved`,
      { method: 'POST' },
    );
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as {
      temporaryWallpaper: TemporaryWallpaperRecord;
    };
    return data.temporaryWallpaper;
  },
};
