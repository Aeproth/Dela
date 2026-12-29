import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

import {
  __resetTokenStoreForTests,
  api,
  initializeAuthTokenStore,
  isNativeRefreshManaged,
  loadStoredTokens,
  persistAuthTokens,
  refreshSession,
} from '../lib/api.js';
import { AuthProvider } from '../lib/auth-context.js';
import { App } from '../App.js';

const STORAGE_KEY_TOKENS = 'dela.auth.tokens.v1';

function setTauriMode(enabled: boolean): void {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

describe('Phase B Stage 1 — Android Single-Owner Token Vault & Anti-Accidental-Logout', () => {
  const originalUa = navigator.userAgent;

  beforeEach(() => {
    invokeMock.mockReset();
    localStorage.clear();
    sessionStorage.clear();
    __resetTokenStoreForTests();
    setTauriMode(false);
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 14; OnePlus 9) AppleWebKit/537.36',
      configurable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTauriMode(false);
    localStorage.clear();
    sessionStorage.clear();
    __resetTokenStoreForTests();
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUa,
      configurable: true,
    });
  });

  it('never retains refreshToken in Android WebView RAM or localStorage and never falls back to direct /api/auth/refresh', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    let vaultedAccess: string | null = 'jwt.android.access.1';
    let vaultedRefresh: string | null = 'rt_android_native_only_secret_1';
    let ipcFailRefresh = false;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: vaultedAccess
            ? { accessToken: vaultedAccess, refreshToken: '', expiresInSeconds: 900 }
            : null,
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: Boolean(vaultedRefresh),
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'refresh_native_auth_tokens') {
        expect(args?.failedRefreshToken).toBeNull();
        if (ipcFailRefresh) {
          throw new Error('Android IPC temporarily busy');
        }
        vaultedAccess = 'jwt.android.access.2';
        vaultedRefresh = 'rt_android_native_only_secret_2';
        return {
          supported: true,
          refreshed: true,
          authRejected: false,
          accessToken: vaultedAccess,
          refreshToken: null,
          expiresInSeconds: 900,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        vaultedAccess = null;
        vaultedRefresh = null;
        return { supported: true, cleared: true, backend: 'android-keystore-aes-gcm' };
      }
      return { supported: true };
    });

    const init = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(init.status).toBe('loaded_secure');
    expect(isNativeRefreshManaged()).toBe(true);

    // WebView NEVER holds refreshToken
    const mem = loadStoredTokens();
    expect(mem?.accessToken).toBe('jwt.android.access.1');
    expect(mem?.refreshToken).toBe('');
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();

    // 1. When native IPC errors, WebView MUST NOT fall back to direct fetch('/api/auth/refresh') and MUST NOT wipe tokens
    ipcFailRefresh = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const failedRefresh = await refreshSession('jwt.android.access.1');
    expect(failedRefresh).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadStoredTokens()?.accessToken).toBe('jwt.android.access.1');
    expect(vaultedRefresh).toBe('rt_android_native_only_secret_1');

    // 2. When native refresh succeeds, WebView receives ONLY accessToken (never refreshToken) and retries /api/auth/me
    ipcFailRefresh = false;
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Expired' }), { status: 401 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              username: 'alice',
              email: 'a@b.c',
              displayName: 'Alice',
              bio: '',
              statusText: '',
              avatarAssetId: null,
              avatarUrl: null,
              createdAt: '',
              updatedAt: '',
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              username: 'alice',
              email: 'a@b.c',
              displayName: 'Alice',
              bio: '',
              statusText: '',
              avatarAssetId: null,
              avatarUrl: null,
              createdAt: '',
              updatedAt: '',
            },
          }),
          { status: 200 },
        ),
      );

    const me = await api.getMe();
    expect(me.username).toBe('alice');
    expect(loadStoredTokens()?.accessToken).toBe('jwt.android.access.2');
    expect(loadStoredTokens()?.refreshToken).toBe('');
    // Verify ZERO calls were made to /api/auth/refresh from WebView JS!
    const refreshFetchCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes('/api/auth/refresh'),
    );
    expect(refreshFetchCalls).toHaveLength(0);
  });

  it('migrates legacy Android localStorage tokens to native vault, verifies read-back, then removes localStorage and drops refreshToken from JS', async () => {
    setTauriMode(true);
    localStorage.setItem(
      STORAGE_KEY_TOKENS,
      JSON.stringify({
        accessToken: 'jwt.legacy.and.1',
        refreshToken: 'rt_legacy_and_secret_1',
        expiresInSeconds: 900,
      }),
    );

    let savedInNative: { accessToken: string; refreshToken: string } | null = null;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: savedInNative
            ? { accessToken: savedInNative.accessToken, refreshToken: '', expiresInSeconds: 900 }
            : null,
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: Boolean(savedInNative?.refreshToken),
          nativeRefreshManaged: true,
          authGeneration: savedInNative ? 1 : 0,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        const t = args?.tokens as { accessToken: string; refreshToken: string };
        savedInNative = { accessToken: t.accessToken, refreshToken: t.refreshToken };
        return { supported: true, verified: true, backend: 'android-keystore-aes-gcm' };
      }
      return { supported: true };
    });

    const res = await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(res.status).toBe('migrated');
    expect(savedInNative).toEqual({
      accessToken: 'jwt.legacy.and.1',
      refreshToken: 'rt_legacy_and_secret_1',
    });
    expect(localStorage.getItem(STORAGE_KEY_TOKENS)).toBeNull();
    expect(loadStoredTokens()?.accessToken).toBe('jwt.legacy.and.1');
    expect(loadStoredTokens()?.refreshToken).toBe('');
  });

  it('discards stale in-flight native refresh response if logout occurs before it finishes', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    let resolveNativeRefresh: ((val: unknown) => void) | null = null;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: { accessToken: 'jwt.before.logout', refreshToken: '', expiresInSeconds: 900 },
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: true,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'refresh_native_auth_tokens') {
        return new Promise((resolve) => {
          resolveNativeRefresh = resolve;
        });
      }
      if (cmd === 'clear_secure_auth_tokens') {
        return { supported: true, cleared: true, backend: 'android-keystore-aes-gcm' };
      }
      return { supported: true };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });
    const refreshPromise = refreshSession('jwt.before.logout');
    await waitFor(() => expect(resolveNativeRefresh).not.toBeNull());

    // User logs out while refresh is in flight
    await persistAuthTokens(null);
    expect(loadStoredTokens()).toBeNull();

    // Now the stale refresh resolves with old rotated tokens -> MUST be discarded!
    resolveNativeRefresh!({
      supported: true,
      refreshed: true,
      authRejected: false,
      accessToken: 'jwt.stale.after.logout',
      refreshToken: null,
      expiresInSeconds: 900,
      nativeRefreshManaged: true,
      authGeneration: 1,
      error: null,
    });

    const outcome = await refreshPromise;
    expect(outcome).toBeNull();
    expect(loadStoredTokens()).toBeNull();
  });

  it('never wipes Android native Keystore or cancels WorkManager during startup loading or offline/503 failure', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    const configureCalls: Array<Record<string, unknown>> = [];
    let clearCalled = false;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_platform_capabilities') {
        return {
          runtime: 'tauri-native',
          os: 'android',
          appVersion: '0.1.0',
          canSetDesktopWallpaper: false,
          canSetHomeWallpaper: true,
          canSetLockWallpaper: true,
          canShowNativeNotifications: true,
          canShowSystemTray: false,
          canProvideWidgets: true,
          wallpaperLimitationNote: null,
        };
      }
      if (cmd === 'get_configured_server_url') {
        return 'http://192.168.3.2:4100';
      }
      if (cmd === 'get_runtime_server_policy') {
        return {
          isDebugTestBuild: true,
          allowHttpCleartext: true,
          defaultTestServerUrl: 'http://192.168.3.2:4100',
        };
      }
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: { accessToken: 'jwt.offline.intact', refreshToken: '', expiresInSeconds: 900 },
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: true,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'configure_android_sync') {
        configureCalls.push((args?.payload as Record<string, unknown>) ?? {});
        return { supported: true, configured: true };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        clearCalled = true;
        return { supported: true, cleared: true, backend: 'android-keystore-aes-gcm' };
      }
      if (cmd === 'set_android_system_bar_theme') {
        return { supported: true };
      }
      return { supported: true };
    });

    // Simulate server outage (503) during startup bootstrap
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Service unavailable' }), { status: 503 }),
    );

    render(<App />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('load_secure_auth_tokens', undefined);
    });
    // Wait for bootstrap to finish
    await new Promise((r) => setTimeout(r, 80));

    // MUST NEVER call clear_secure_auth_tokens or configure_android_sync(explicitLogout:true) during loading/offline/503!
    expect(clearCalled).toBe(false);
    expect(configureCalls.some((p) => p.explicitLogout === true || p.accessToken === null)).toBe(
      false,
    );
    expect(loadStoredTokens()?.accessToken).toBe('jwt.offline.intact');
  });
});
