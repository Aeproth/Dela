import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  __resetTokenStoreForTests,
  api,
  getConfiguredServerUrl,
  initializeAuthTokenStore,
  isSecureTokenStorageActive,
  loadStoredTokens,
  persistAuthTokens,
  saveStoredTokens,
  switchConfiguredServerUrl,
  syncConfiguredServerUrlWithNative,
} from '../lib/api.js';

const STORAGE_KEY_TOKENS = 'pane.auth.tokens.v1';
const STORAGE_KEY_SERVER_URL = 'pane.server.url.v1';

function setTauriMode(enabled: boolean): void {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const directive = tokens[0]!.toLowerCase();
    map.set(directive, tokens.slice(1));
  }
  return map;
}

describe('F-05 — Client, Windows DPAPI, Android Hardening & Strict Dynamic CSP', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    localStorage.clear();
    __resetTokenStoreForTests();
    setTauriMode(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTauriMode(false);
    localStorage.clear();
    __resetTokenStoreForTests();
  });

  it('migrates legacy localStorage tokens into OS secure storage and deletes localStorage ONLY after read-back verification', async () => {
    setTauriMode(true);
    const legacyTokens = {
      accessToken: 'jwt.legacy.access.token',
      refreshToken: 'rt_legacy_refresh_token_123456',
      expiresInSeconds: 900,
    };
    localStorage.setItem(STORAGE_KEY_TOKENS, JSON.stringify(legacyTokens));

    let vaulted: typeof legacyTokens | null = null;
    const callOrder: string[] = [];
    let localStoragePresentDuringSave = false;
    let localStoragePresentDuringVerifyRead = false;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      callOrder.push(cmd);
      if (cmd === 'load_secure_auth_tokens') {
        if (vaulted !== null) {
          localStoragePresentDuringVerifyRead = localStorage.getItem(STORAGE_KEY_TOKENS) !== null;
        }
        return {
          supported: true,
          tokens: vaulted,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        localStoragePresentDuringSave = localStorage.getItem(STORAGE_KEY_TOKENS) !== null;
        vaulted = args?.tokens as typeof legacyTokens;
        return {
          supported: true,
          verified: true,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        vaulted = null;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      throw new Error(`Unexpected IPC command: ${cmd}`);
    });

    const result = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(result).toEqual({ status: 'migrated', backend: 'windows-dpapi' });
    expect(isSecureTokenStorageActive()).toBe(true);
    expect(callOrder).toEqual([
      'load_secure_auth_tokens',
      'save_secure_auth_tokens',
      'load_secure_auth_tokens',
    ]);

    // Legacy localStorage stayed intact UNTIL save + read-back verification both succeeded
    expect(localStoragePresentDuringSave).toBe(true);
    expect(localStoragePresentDuringVerifyRead).toBe(true);
    // After verified migration, plaintext localStorage is completely deleted
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()).toEqual(legacyTokens);

    // Subsequent saves (e.g. token rotation) NEVER write plaintext back into localStorage
    const rotated = {
      accessToken: 'jwt.rotated.access.2',
      refreshToken: 'rt_rotated_refresh_2',
      expiresInSeconds: 900,
    };
    await persistAuthTokens(rotated, { retryDelayMs: 0 });
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()).toEqual(rotated);
    expect(vaulted).toEqual(rotated);
  });

  it('wipes insecure localStorage tokens and fails cleanly when encryption fails during legacy migration', async () => {
    setTauriMode(true);
    localStorage.setItem(
      STORAGE_KEY_TOKENS,
      JSON.stringify({
        accessToken: 'jwt.sensitive.legacy',
        refreshToken: 'rt_sensitive_legacy',
        expiresInSeconds: 900,
      }),
    );

    let saveAttempts = 0;
    let clearedSecure = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: null,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        saveAttempts += 1;
        throw new Error('Windows DPAPI CryptProtectData failed');
      }
      if (cmd === 'clear_secure_auth_tokens') {
        clearedSecure = true;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      return {};
    });

    const res = await initializeAuthTokenStore({ maxTransientRetries: 2, retryDelayMs: 0 });
    expect(saveAttempts).toBe(3); // initial + 2 bounded retries
    expect(res.status).toBe('migration_failed');
    expect(res.error).toMatch(/DPAPI/i);
    // MUST NOT leave plaintext tokens in insecure localStorage
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()).toBeNull();
    // Does not unnecessarily wipe OS vault when migration save failed transiently
    expect(clearedSecure).toBe(false);
  });

  it('handles permanent DPAPI / Keystore corruption with controlled cleanup', async () => {
    setTauriMode(true);
    localStorage.setItem(
      STORAGE_KEY_TOKENS,
      JSON.stringify({
        accessToken: 'stale.plaintext',
        refreshToken: 'stale.refresh',
        expiresInSeconds: 900,
      }),
    );

    let cleared = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: null,
          corrupted: true,
          temporarilyUnavailable: false,
          error: 'Windows DPAPI decryption failed (NTE_BAD_DATA)',
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        cleared = true;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      return {};
    });

    const res = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(res.status).toBe('corrupted');
    expect(res.error).toMatch(/decryption failed/i);
    expect(cleared).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()).toBeNull();
  });

  it('never deletes encrypted vault on temporary DPAPI/Keystore unavailability and recovers without re-login', async () => {
    setTauriMode(true);
    const validTokens = {
      accessToken: 'jwt.valid.encrypted.session',
      refreshToken: 'rt_valid_encrypted_session_999',
      expiresInSeconds: 900,
    };

    let vaultAvailable = false;
    let clearCalled = false;
    let loadAttempts = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        loadAttempts += 1;
        if (!vaultAvailable) {
          return {
            supported: true,
            tokens: null,
            corrupted: false,
            temporarilyUnavailable: true,
            error: 'Android Keystore temporarily unavailable',
            backend: 'android-keystore-aes-gcm',
          };
        }
        return {
          supported: true,
          tokens: validTokens,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        clearCalled = true;
        return { supported: true, cleared: true, backend: 'android-keystore-aes-gcm' };
      }
      return {};
    });

    // 1. Outage exhausts bounded retries (1 + 2 = 3) WITHOUT deleting OS vault or writing localStorage
    const duringOutage = await initializeAuthTokenStore({
      maxTransientRetries: 2,
      retryDelayMs: 0,
    });
    expect(loadAttempts).toBe(3);
    expect(duringOutage.status).toBe('temporarily_unavailable');
    expect(clearCalled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()).toBeNull();

    // 2. Also verify unexpected thrown IPC error does NOT delete OS vault
    invokeMock.mockRejectedValueOnce(new Error('IPC bridge busy'));
    invokeMock.mockRejectedValueOnce(new Error('IPC bridge busy'));
    const ipcOutage = await initializeAuthTokenStore({
      maxTransientRetries: 1,
      retryDelayMs: 0,
    });
    expect(ipcOutage.status).toBe('temporarily_unavailable');
    expect(clearCalled).toBe(false);

    // 3. Vault recovers -> retry restores session seamlessly without requiring re-login!
    vaultAvailable = true;
    const recovered = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(recovered.status).toBe('loaded_secure');
    expect(loadStoredTokens()).toEqual(validTokens);
    expect(clearCalled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
  });

  it('enforces an absolute ban on Tauri ever writing auth tokens to localStorage', async () => {
    setTauriMode(true);
    const sample = {
      accessToken: 'jwt.never.in.localstorage',
      refreshToken: 'rt_never_in_localstorage_123',
      expiresInSeconds: 900,
    };

    // 1. Before initializeAuthTokenStore() -> MUST reject and write NOTHING to localStorage
    await expect(persistAuthTokens(sample, { retryDelayMs: 0 })).rejects.toThrow(/localStorage/i);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(() => saveStoredTokens(sample)).toThrow(/localStorage/i);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();

    // 2. Even when OS reports unsupported on Tauri -> MUST still refuse plaintext localStorage writes
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: false,
          tokens: null,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'unsupported',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        return { supported: false, verified: false, backend: 'unsupported' };
      }
      return {};
    });
    const initUnsupported = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(initUnsupported.status).toBe('unsupported');
    await expect(persistAuthTokens(sample, { maxTransientRetries: 0, retryDelayMs: 0 })).rejects.toThrow();
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();

    // 3. Transient save failure during token rotation preserves existing vault and never touches localStorage
    let clearCalled = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: sample,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        throw new Error('DPAPI busy during rotation');
      }
      if (cmd === 'clear_secure_auth_tokens') {
        clearCalled = true;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      return {};
    });
    await initializeAuthTokenStore({ retryDelayMs: 0 });
    await expect(
      persistAuthTokens(
        { ...sample, accessToken: 'jwt.rotated.next' },
        { maxTransientRetries: 1, retryDelayMs: 0 },
      ),
    ).rejects.toThrow(/DPAPI busy/i);
    expect(clearCalled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
  });

  it('requires logged-out state for server switching, clears tokens before activation, and syncs CSP bootstrap', async () => {
    setTauriMode(true);
    let nativeServerUrl: string | null = null;
    let vaulted: Record<string, unknown> | null = {
      accessToken: 'jwt.active.session',
      refreshToken: 'rt_active_session_12345',
      expiresInSeconds: 900,
    };

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: vaulted,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        vaulted = null;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      if (cmd === 'get_configured_server_url') {
        return nativeServerUrl;
      }
      if (cmd === 'bootstrap_initial_server_url') {
        if (!nativeServerUrl) {
          nativeServerUrl = String(args?.url ?? '');
        }
        return nativeServerUrl;
      }
      if (cmd === 'set_configured_server_url') {
        if (vaulted !== null) {
          throw new Error('Sign out before changing the Pane server URL.');
        }
        nativeServerUrl = (args?.url as string | null) ?? null;
        return nativeServerUrl;
      }
      return {};
    });

    // 1. One-time upgrade bootstrap syncs legacy localStorage server URL to Rust and requests reload
    localStorage.setItem(STORAGE_KEY_SERVER_URL, 'https://advice-filters.trycloudflare.com');
    const syncRes = await syncConfiguredServerUrlWithNative();
    expect(syncRes).toEqual({
      synced: true,
      serverUrl: 'https://advice-filters.trycloudflare.com',
      needsReload: true,
    });
    expect(nativeServerUrl).toBe('https://advice-filters.trycloudflare.com');

    // 2. While logged in -> switching server MUST be rejected
    await initializeAuthTokenStore({ retryDelayMs: 0 });
    await expect(
      switchConfiguredServerUrl('https://pane.custom.se:8443'),
    ).rejects.toThrow(/Sign out/i);
    expect(nativeServerUrl).toBe('https://advice-filters.trycloudflare.com');

    // 3. After logout -> switching server succeeds, clears residual state, and signals reload for new CSP
    await persistAuthTokens(null, { retryDelayMs: 0 });
    const switched = await switchConfiguredServerUrl('https://pane.custom.se:8443/extra');
    expect(switched).toEqual({
      serverUrl: 'https://pane.custom.se:8443',
      needsReload: true,
    });
    expect(nativeServerUrl).toBe('https://pane.custom.se:8443');
    expect(getConfiguredServerUrl()).toBe('https://pane.custom.se:8443');
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
  });

  it('revokes session on F-01 logout (single-device and allDevices) and clears OS secure storage', async () => {
    setTauriMode(true);
    localStorage.setItem('pane.device.id.v1', 'dev-win-test-1234');
    let vaulted: Record<string, unknown> | null = {
      accessToken: 'jwt.live.access',
      refreshToken: 'rt_live_refresh_token_12345',
      expiresInSeconds: 900,
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: vaulted,
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        vaulted = null;
        return { supported: true, cleared: true, backend: 'windows-dpapi' };
      }
      if (cmd === 'logout_native_session') {
        // Exercise the JS fallback logout path explicitly (native logout path is tested separately)
        return { supported: false, revokedOnServer: false, queuedOffline: false };
      }
      return { supported: true, verified: true, backend: 'windows-dpapi' };
    });

    const init = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(init.status).toBe('loaded_secure');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await api.logout(true);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, reqInit] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toMatch(/\/api\/auth\/logout$/);
    const body = JSON.parse(String(reqInit?.body ?? '{}'));
    expect(body).toEqual({
      refreshToken: 'rt_live_refresh_token_12345',
      allDevices: true,
      deviceId: 'dev-win-test-1234',
    });

    // Both RAM cache, OS secure vault, and localStorage are completely cleared
    expect(loadStoredTokens()).toBeNull();
    expect(vaulted).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
  });

  it('keeps plain web browser localStorage unaffected by Windows/Android native secure commands', async () => {
    setTauriMode(false);
    const webTokens = {
      accessToken: 'jwt.web.browser',
      refreshToken: 'rt_web_browser_12345',
      expiresInSeconds: 900,
    };
    localStorage.setItem(STORAGE_KEY_TOKENS, JSON.stringify(webTokens));

    const init = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(init).toEqual({ status: 'web_local_storage', backend: 'localStorage' });
    expect(isSecureTokenStorageActive()).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(loadStoredTokens()).toEqual(webTokens);
  });

  it('enforces closed static Tauri release CSP (no broad https:/wss:), deferred main window creation, and scoped devCsp', () => {
    const tauriConfPath = path.resolve(
      process.cwd(),
      'src-tauri/tauri.conf.json',
    );
    const conf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8')) as {
      app: {
        windows: Array<{ label: string; create?: boolean }>;
        security: { csp: string | null; devCsp?: string | null };
      };
    };

    // Main window must use create:false so setup() attaches on_web_resource_request before FIRST load
    const mainWin = conf.app.windows.find((w) => w.label === 'main');
    expect(mainWin).toBeDefined();
    expect(mainWin?.create).toBe(false);

    const releaseCsp = conf.app.security.csp;
    const devCsp = conf.app.security.devCsp;
    expect(typeof releaseCsp).toBe('string');
    expect(typeof devCsp).toBe('string');

    // Release CSP checks: NO broad https:, wss:, http:, ws:, or * in static base CSP
    const rel = parseCspDirectives(releaseCsp!);
    expect(rel.get('default-src')).toEqual(["'self'"]);
    expect(rel.get('script-src')).toEqual(["'self'"]);
    expect(releaseCsp).not.toContain("'unsafe-eval'");
    expect(rel.get('script-src')).not.toContain("'unsafe-inline'");
    expect(rel.get('img-src')).toEqual(expect.arrayContaining(["'self'", 'blob:', 'data:']));
    expect(rel.get('font-src')).toEqual(expect.arrayContaining(["'self'", 'data:']));
    expect(rel.get('object-src')).toEqual(["'none'"]);
    expect(rel.get('frame-ancestors')).toEqual(["'none'"]);
    expect(rel.get('base-uri')).toEqual(["'self'"]);
    expect(rel.get('form-action')).toEqual(["'self'"]);

    const relConnect = rel.get('connect-src') ?? [];
    expect(relConnect).toEqual([
      "'self'",
      'ipc:',
      'http://ipc.localhost',
      'https://ipc.localhost',
    ]);
    expect(relConnect).not.toContain('*');
    expect(relConnect).not.toContain('https:');
    expect(relConnect).not.toContain('wss:');
    expect(relConnect).not.toContain('http:');
    expect(relConnect).not.toContain('ws:');

    // Dev CSP allows local dev servers & LAN HTTP/WS while still banning unsafe-eval and *
    const dev = parseCspDirectives(devCsp!);
    expect(devCsp).not.toContain("'unsafe-eval'");
    const devConnect = dev.get('connect-src') ?? [];
    expect(devConnect).toEqual(
      expect.arrayContaining([
        'https:',
        'wss:',
        'http://127.0.0.1:*',
        'ws://127.0.0.1:*',
        'http://localhost:*',
        'ws://localhost:*',
      ]),
    );
    expect(devConnect).not.toContain('*');
  });

  it('enforces Android manifest allowBackup=false, data extraction rules, strict cleartext configs, and removes legacy token constants', () => {
    const androidAppDir = path.resolve(
      process.cwd(),
      'src-tauri/gen/android/app',
    );
    const manifest = fs.readFileSync(
      path.join(androidAppDir, 'src/main/AndroidManifest.xml'),
      'utf8',
    );
    const releaseNetCfg = fs.readFileSync(
      path.join(androidAppDir, 'src/main/res/xml/network_security_config.xml'),
      'utf8',
    );
    const debugNetCfg = fs.readFileSync(
      path.join(androidAppDir, 'src/debug/res/xml/network_security_config.xml'),
      'utf8',
    );
    const dataExtraction = fs.readFileSync(
      path.join(androidAppDir, 'src/main/res/xml/data_extraction_rules.xml'),
      'utf8',
    );
    const backupRules = fs.readFileSync(
      path.join(androidAppDir, 'src/main/res/xml/backup_rules.xml'),
      'utf8',
    );
    const gradle = fs.readFileSync(
      path.join(androidAppDir, 'build.gradle.kts'),
      'utf8',
    );
    const trustStore = fs.readFileSync(
      path.join(androidAppDir, 'src/main/java/com/pane/app/PaneTrustStore.kt'),
      'utf8',
    );

    // Manifest hardens backup & removes hardcoded usesCleartextTraffic="true"
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(manifest).toContain('android:fullBackupContent="@xml/backup_rules"');
    expect(manifest).toContain('android:usesCleartextTraffic="${usesCleartextTraffic}"');
    expect(manifest).not.toContain('android:usesCleartextTraffic="true"');

    // Release network config denies cleartext HTTP; Debug config permits LAN HTTP
    expect(releaseNetCfg).toContain('cleartextTrafficPermitted="false"');
    expect(releaseNetCfg).not.toContain('cleartextTrafficPermitted="true"');
    expect(debugNetCfg).toContain('cleartextTrafficPermitted="true"');

    // Data extraction & full backup rules exclude sharedpref, database, file, root, external
    for (const domain of ['sharedpref', 'database', 'file', 'root', 'external']) {
      expect(dataExtraction).toContain(`domain="${domain}"`);
      expect(backupRules).toContain(`domain="${domain}"`);
    }

    // Gradle release disables debuggable & cleartext placeholder
    expect(gradle).toContain('isDebuggable = false');
    expect(gradle).toContain('isJniDebuggable = false');
    expect(gradle).toContain('manifestPlaceholders["usesCleartextTraffic"] = "false"');

    // Unused legacy plaintext constants removed from PaneTrustStore.kt
    expect(trustStore).not.toContain('KEY_ACCESS_TOKEN');
    expect(trustStore).not.toContain('KEY_REFRESH_TOKEN');
  });
});
