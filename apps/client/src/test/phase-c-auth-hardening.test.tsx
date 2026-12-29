import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

import {
  __resetTokenStoreForTests,
  adoptAndroidWorkerTokensIfNeeded,
  api,
  initializeAuthTokenStore,
  loadStoredTokens,
  onTokensChanged,
  persistAuthTokens,
  refreshSession,
  saveStoredTokens,
} from '../lib/api.js';
import {
  getExistingLocalDeviceId,
  rotateStableLocalDeviceId,
  syncStableLocalDeviceId,
} from '../lib/device.js';
import { AuthProvider, useAuth } from '../lib/auth-context.js';

function setTauriMode(enabled: boolean): void {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

describe('Phase C — Client Auth Hardening (Problems 1, 4, 5 & Startup Double-Refresh)', () => {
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

  // -------------------------------------------------------------------------
  // PROBLEM 5: jsSessionGeneration + native authGeneration checks across ALL IPC awaits
  // -------------------------------------------------------------------------
  it('Problem 5: adoptAndroidWorkerTokensIfNeeded discards stale IPC response after logout or Account A->B switch', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    let resolveSynced: ((val: unknown) => void) | null = null;
    let vaultGen = 1;
    let vaultAccess: string | null = 'jwt.acctA.v1';

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: vaultAccess
            ? { accessToken: vaultAccess, refreshToken: '', expiresInSeconds: 900 }
            : null,
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: Boolean(vaultAccess),
          nativeRefreshManaged: true,
          authGeneration: vaultGen,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'get_android_synced_tokens') {
        return new Promise((resolve) => {
          resolveSynced = resolve;
        });
      }
      if (cmd === 'clear_secure_auth_tokens') {
        vaultGen += 1;
        vaultAccess = null;
        return {
          supported: true,
          cleared: true,
          authGeneration: vaultGen,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        const t = args?.tokens as { accessToken: string };
        vaultGen += 1;
        vaultAccess = t.accessToken;
        return {
          supported: true,
          verified: true,
          authGeneration: vaultGen,
          backend: 'android-keystore-aes-gcm',
        };
      }
      return { supported: true };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(loadStoredTokens()?.accessToken).toBe('jwt.acctA.v1');

    // Case A: Logout occurs while adoptAndroidWorkerTokensIfNeeded() is awaiting IPC
    const adoptLogoutPromise = adoptAndroidWorkerTokensIfNeeded();
    await waitFor(() => expect(resolveSynced).not.toBeNull());
    await persistAuthTokens(null);
    expect(loadStoredTokens()).toBeNull();

    resolveSynced!({
      supported: true,
      hasSession: true,
      rotatedByWorker: true,
      accessToken: 'jwt.acctA.stale_worker',
      hasRefreshToken: true,
      nativeRefreshManaged: true,
      authGeneration: 1,
    });
    expect(await adoptLogoutPromise).toBe(false);
    expect(loadStoredTokens()).toBeNull();

    // Case B: Account B logs in (gen=3) while another stale worker response (gen=1) arrives
    resolveSynced = null;
    await persistAuthTokens({
      accessToken: 'jwt.acctB.live',
      refreshToken: 'rt.acctB.live',
      expiresInSeconds: 900,
    });
    expect(loadStoredTokens()?.accessToken).toBe('jwt.acctB.live');
    expect(loadStoredTokens()?.refreshToken).toBe('');

    const adoptStaleGenPromise = adoptAndroidWorkerTokensIfNeeded();
    await waitFor(() => expect(resolveSynced).not.toBeNull());
    resolveSynced!({
      supported: true,
      hasSession: true,
      rotatedByWorker: true,
      accessToken: 'jwt.acctA.very_late_worker',
      hasRefreshToken: true,
      nativeRefreshManaged: true,
      authGeneration: 1, // Older native generation than Account B's gen=3!
    });
    expect(await adoptStaleGenPromise).toBe(false);
    expect(loadStoredTokens()?.accessToken).toBe('jwt.acctB.live');
  });

  it('Problem 5: performRefresh re-hydration (loadSecureAuthTokens) discards stale IPC result after logout or account switch', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    let resolveReload: ((val: unknown) => void) | null = null;
    let loadCalls = 0;
    let nativeRefreshCalls = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        loadCalls += 1;
        if (loadCalls === 1) {
          // Initial empty memory cache
          return {
            supported: true,
            tokens: null,
            corrupted: false,
            temporarilyUnavailable: false,
            hasRefreshToken: false,
            nativeRefreshManaged: true,
            authGeneration: 1,
            error: null,
            backend: 'android-keystore-aes-gcm',
          };
        }
        return new Promise((resolve) => {
          resolveReload = resolve;
        });
      }
      if (cmd === 'refresh_native_auth_tokens') {
        nativeRefreshCalls += 1;
        return {
          supported: true,
          refreshed: true,
          authRejected: false,
          accessToken: 'jwt.should.never.commit',
          refreshToken: null,
          nativeRefreshManaged: true,
          authGeneration: 1,
        };
      }
      if (cmd === 'clear_secure_auth_tokens') {
        return {
          supported: true,
          cleared: true,
          authGeneration: 2,
          backend: 'android-keystore-aes-gcm',
        };
      }
      return { supported: true };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });
    expect(loadStoredTokens()).toBeNull();

    // Start refreshSession() -> triggers performRefresh() -> awaits loadSecureAuthTokens() re-hydration
    const refreshPromise = refreshSession();
    await waitFor(() => expect(resolveReload).not.toBeNull());

    // User logs out while performRefresh() is awaiting loadSecureAuthTokens()
    await persistAuthTokens(null);

    // Now the stale loadSecureAuthTokens() resolves with old Account A tokens
    resolveReload!({
      supported: true,
      tokens: { accessToken: 'jwt.acctA.rehydrated_stale', refreshToken: '', expiresInSeconds: 900 },
      corrupted: false,
      temporarilyUnavailable: false,
      hasRefreshToken: true,
      nativeRefreshManaged: true,
      authGeneration: 1,
      error: null,
      backend: 'android-keystore-aes-gcm',
    });

    const res = await refreshPromise;
    expect(res).toBeNull();
    expect(loadStoredTokens()).toBeNull();
    expect(nativeRefreshCalls).toBe(0);
  });

  it('Problem 5: concurrent bootstrap calls and saveStoredTokens enforce sanitization and generation isolation', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    const resolvers: Array<(v: unknown) => void> = [];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return new Promise((resolve) => resolvers.push(resolve));
      }
      if (cmd === 'save_secure_auth_tokens') {
        return {
          supported: true,
          verified: true,
          authGeneration: 5,
          backend: 'android-keystore-aes-gcm',
        };
      }
      return { supported: true };
    });

    // Launch two concurrent bootstrap initializations
    const boot1 = initializeAuthTokenStore({ retryDelayMs: 0 });
    const boot2 = initializeAuthTokenStore({ retryDelayMs: 0 });
    await waitFor(() => expect(resolvers.length).toBe(2));

    // User signs into Account B via saveStoredTokens while both bootstraps are in flight
    const observedListenerTokens: Array<{ accessToken: string; refreshToken: string } | null> = [];
    const unsub = onTokensChanged((t) => observedListenerTokens.push(t));
    saveStoredTokens({
      accessToken: 'jwt.acctB.direct',
      refreshToken: 'rt_secret_must_be_stripped_in_js',
      expiresInSeconds: 900,
    });
    unsub();

    // saveStoredTokens MUST sanitize refreshToken out of WebView RAM & listener callbacks!
    expect(loadStoredTokens()?.accessToken).toBe('jwt.acctB.direct');
    expect(loadStoredTokens()?.refreshToken).toBe('');
    expect(localStorage.getItem('dela.auth.tokens.v1')).toBeNull();
    expect(observedListenerTokens[0]?.refreshToken).toBe('');

    // Both older bootstrap IPC calls now resolve with stale Account A tokens -> MUST be discarded!
    for (const r of resolvers) {
      r({
        supported: true,
        tokens: { accessToken: 'jwt.acctA.stale_boot', refreshToken: '', expiresInSeconds: 900 },
        corrupted: false,
        temporarilyUnavailable: false,
        hasRefreshToken: true,
        nativeRefreshManaged: true,
        authGeneration: 1,
        error: null,
        backend: 'android-keystore-aes-gcm',
      });
    }
    await Promise.all([boot1, boot2]);

    // Account B's tokens remain active and untouched
    expect(loadStoredTokens()?.accessToken).toBe('jwt.acctB.direct');
    expect(loadStoredTokens()?.refreshToken).toBe('');
  });

  // -------------------------------------------------------------------------
  // PROBLEM 1: deviceIdConflict rotation on login + stale async device sync guard
  // -------------------------------------------------------------------------
  it('Problem 1: login immediately rotates deviceId on server deviceIdConflict and prevents stale syncStableLocalDeviceId from reverting it', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');
    localStorage.setItem('dela.device.id.v1', 'dev-and-old-account-a');

    let nativeDeviceId = 'dev-and-old-account-a';
    let resolveSlowSync: ((id: string) => void) | null = null;
    let firstSyncCall = true;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: null,
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: false,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'save_secure_auth_tokens') {
        return { supported: true, verified: true, authGeneration: 2, backend: 'android-keystore-aes-gcm' };
      }
      if (cmd === 'get_or_create_native_device_id') {
        const forceReplace = Boolean(args?.forceReplace);
        const preferred = args?.preferredId as string | null;
        if (!forceReplace && firstSyncCall) {
          firstSyncCall = false;
          return new Promise<string>((resolve) => {
            resolveSlowSync = resolve;
          });
        }
        if (forceReplace && preferred) {
          nativeDeviceId = preferred;
        }
        return nativeDeviceId;
      }
      return { supported: true };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });

    // Start a slow syncStableLocalDeviceId() that will resolve with Account A's old deviceId later
    const slowSyncPromise = syncStableLocalDeviceId();
    await waitFor(() => expect(resolveSlowSync).not.toBeNull());

    // Account B logs in; server responds with deviceIdConflict: true
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user: {
            id: 'u-b',
            username: 'acct_b',
            email: 'b@dela.test',
            displayName: 'Account B',
            bio: '',
            statusText: '',
            avatarAssetId: null,
            avatarUrl: null,
            createdAt: '',
            updatedAt: '',
          },
          tokens: {
            accessToken: 'jwt.acctB.fresh',
            refreshToken: 'rt.acctB.fresh',
            expiresInSeconds: 900,
          },
          deviceIdConflict: true,
        }),
        { status: 200 },
      ),
    );

    const loginRes = await api.login({
      identifier: 'acct_b',
      password: 'strongpassword123',
      deviceName: 'OnePlus 9',
    });
    expect(loginRes.deviceIdConflict).toBe(true);
    expect(loginRes.tokens.refreshToken).toBe('');

    const rotatedAfterLogin = getExistingLocalDeviceId();
    expect(rotatedAfterLogin).toBeTruthy();
    expect(rotatedAfterLogin).not.toBe('dev-and-old-account-a');
    expect(rotatedAfterLogin).toMatch(/^dev-and-/);
    expect(nativeDeviceId).toBe(rotatedAfterLogin);

    // Now the stale slow syncStableLocalDeviceId() resolves with Account A's old deviceId -> MUST NOT revert!
    resolveSlowSync!('dev-and-old-account-a');
    await slowSyncPromise;
    expect(getExistingLocalDeviceId()).toBe(rotatedAfterLogin);

    // Explicit rotateStableLocalDeviceId updates both localStorage & native
    const secondRot = await rotateStableLocalDeviceId('android');
    expect(secondRot).not.toBe(rotatedAfterLogin);
    expect(getExistingLocalDeviceId()).toBe(secondRot);
    expect(nativeDeviceId).toBe(secondRot);
  });

  // -------------------------------------------------------------------------
  // PROBLEM 4: Native logout with expired accessToken & offline fallback
  // -------------------------------------------------------------------------
  it('Problem 4: api.logout routes through native logout_native_session without exposing refreshToken and clears JS RAM immediately', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');
    localStorage.setItem('dela.device.id.v1', 'dev-and-logout-400');

    const logoutInvokeCalls: Array<Record<string, unknown>> = [];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: { accessToken: 'jwt.expired.android', refreshToken: '', expiresInSeconds: 900 },
          corrupted: false,
          temporarilyUnavailable: false,
          hasRefreshToken: true,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: null,
          backend: 'android-keystore-aes-gcm',
        };
      }
      if (cmd === 'logout_native_session') {
        logoutInvokeCalls.push(args ?? {});
        // Verify JS RAM is ALREADY cleared before native logout completes
        expect(loadStoredTokens()).toBeNull();
        return {
          supported: true,
          revokedOnServer: false,
          queuedOffline: true,
          authGeneration: 2,
          error: 'Offline',
        };
      }
      return { supported: true };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await api.logout(false);
    expect(result.nativeHandled).toBe(true);
    expect(loadStoredTokens()).toBeNull();
    expect(logoutInvokeCalls).toHaveLength(1);
    expect(logoutInvokeCalls[0]).toEqual({
      serverUrl: 'http://192.168.3.2:4100',
      deviceId: 'dev-and-logout-400',
      allDevices: false,
    });
    // WebView did NOT duplicate /api/auth/logout with empty refreshToken
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // EXTRA AUDIT FIX: AuthProvider does NOT double-refresh on transient startup 401
  // -------------------------------------------------------------------------
  it('AuthProvider executes at most ONE single-flight refresh on transient startup 401 and keeps stored session intact', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.server.url.v1', 'http://192.168.3.2:4100');

    let nativeRefreshCalls = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_configured_server_url') return 'http://192.168.3.2:4100';
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: { accessToken: 'jwt.expired.startup', refreshToken: '', expiresInSeconds: 900 },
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
        nativeRefreshCalls += 1;
        // Transient 503 outage during startup refresh (NOT authRejected!)
        return {
          supported: true,
          refreshed: false,
          authRejected: false,
          accessToken: null,
          refreshToken: null,
          nativeRefreshManaged: true,
          authGeneration: 1,
          error: 'HTTP 503',
        };
      }
      return { supported: true };
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Token expired' }), { status: 401 }),
    );

    let capturedState: { loading: boolean; hasStaleSession?: boolean; user: unknown } = {
      loading: true,
      user: null,
    };
    function Probe() {
      const auth = useAuth();
      capturedState = {
        loading: auth.loading,
        hasStaleSession: auth.hasStaleSession,
        user: auth.user,
      };
      return null;
    }

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(capturedState.loading).toBe(false));
    // CRITICAL: Only ONE refresh attempt (inside authedFetch), NEVER a second redundant refresh from AuthProvider!
    expect(nativeRefreshCalls).toBe(1);
    expect(capturedState.user).toBeNull();
    expect(capturedState.hasStaleSession).toBe(true);
    expect(loadStoredTokens()?.accessToken).toBe('jwt.expired.startup');
  });

  it('FAS 2: api.listSessions never sends refreshToken in X-Dela-Refresh-Token header even when web/desktop holds refreshToken', async () => {
    setTauriMode(false);
    localStorage.setItem('dela.server.url.v1', 'http://127.0.0.1:4100');
    await persistAuthTokens({
      accessToken: 'jwt.web.live',
      refreshToken: 'rt_must_never_appear_in_headers',
      expiresInSeconds: 900,
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ sessions: [] }), { status: 200 }));

    await api.listSessions();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer jwt.web.live');
    expect(headers.get('X-Dela-Refresh-Token')).toBeNull();
  });
});
