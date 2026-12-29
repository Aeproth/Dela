import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProfile } from '@dela/shared';

const invokeMock = vi.fn();
const listenMock = vi.fn();
const emitMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
  emit: (...args: unknown[]) => emitMock(...args),
}));

import {
  __resetTokenStoreForTests,
  api,
  clearLocalAuthSession,
  initializeAuthTokenStore,
  loadStoredTokens,
  persistAuthTokens,
  setConfiguredServerUrl,
} from '../lib/api.js';
import { AuthProvider, useAuth } from '../lib/auth-context.js';
import { AuthScreen } from '../components/auth/AuthScreen.js';
import { BackgroundSyncManager } from '../lib/background-sync.js';
import { enqueuePendingOps, getPendingOps } from '../lib/offline-queue.js';
import { realtimeClient } from '../lib/realtime.js';
import {
  clearAuthenticatedImageCache,
  useAuthenticatedImage,
} from '../lib/use-auth-image.js';

const USER_A: UserProfile = {
  id: 'user-a-0001',
  username: 'alice',
  email: 'alice@example.test',
  displayName: 'Alice',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const USER_B: UserProfile = {
  id: 'user-b-0002',
  username: 'bob',
  email: 'bob@example.test',
  displayName: 'Bob',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function setTauriMode(enabled: boolean): void {
  if (enabled) {
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  }
}

describe('Self-Audit Client Regressions (C1, H1, H2, H3, H5, M4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    invokeMock.mockReset();
    listenMock.mockReset();
    emitMock.mockReset();
    localStorage.clear();
    sessionStorage.clear();
    setTauriMode(false);
    __resetTokenStoreForTests();
    clearAuthenticatedImageCache();
    setConfiguredServerUrl('http://127.0.0.1:4100');
  });

  afterEach(() => {
    setTauriMode(false);
    realtimeClient.disconnect();
    vi.restoreAllMocks();
  });

  it('C1: Web authedFetch automatically retries 401 after refreshSession rotates tokens', async () => {
    await persistAuthTokens({
      accessToken: 'web.expired.access',
      refreshToken: 'rt_web_valid_111111111',
      expiresInSeconds: 900,
    });

    let meCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) {
        meCalls += 1;
        const auth = new Headers(init?.headers).get('Authorization');
        if (auth === 'Bearer web.expired.access') {
          return new Response(JSON.stringify({ error: 'Token expired' }), { status: 401 });
        }
        if (auth === 'Bearer web.fresh.access') {
          return new Response(JSON.stringify({ user: USER_A }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Unexpected token' }), { status: 401 });
      }
      if (url.endsWith('/api/auth/refresh')) {
        return new Response(
          JSON.stringify({
            user: USER_A,
            tokens: {
              accessToken: 'web.fresh.access',
              refreshToken: 'rt_web_rotated_222222',
              expiresInSeconds: 900,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    const profile = await api.getMe();
    expect(profile.id).toBe(USER_A.id);
    expect(meCalls).toBe(2);
    expect(loadStoredTokens()?.accessToken).toBe('web.fresh.access');
    expect(loadStoredTokens()?.refreshToken).toBe('rt_web_rotated_222222');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('H1: stale bootstrap rejection or profile update never overwrites a newer login/logout in AuthProvider', async () => {
    await persistAuthTokens({
      accessToken: 'stale.bootstrap.token',
      refreshToken: 'rt_stale_bootstrap_111',
      expiresInSeconds: 900,
    });

    const getMeDeferred: { reject: ((err: Error) => void) | null } = { reject: null };
    const getMeSpy = vi.spyOn(api, 'getMe').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          getMeDeferred.reject = reject;
        }),
    );
    vi.spyOn(api, 'login').mockResolvedValue({
      user: USER_B,
      tokens: {
        accessToken: 'fresh.bob.token',
        refreshToken: 'rt_bob_222222',
        expiresInSeconds: 900,
      },
    });
    const profileDeferred: { resolve: ((profile: UserProfile) => void) | null } = {
      resolve: null,
    };
    const updateProfileSpy = vi.spyOn(api, 'updateProfile').mockImplementation(
      () =>
        new Promise((resolve) => {
          profileDeferred.resolve = resolve;
        }),
    );
    vi.spyOn(api, 'logout').mockResolvedValue({ nativeHandled: false });

    function Harness() {
      const auth = useAuth();
      return (
        <div>
          <div data-testid="auth-user">{auth.user ? auth.user.username : 'none'}</div>
          <button
            type="button"
            onClick={() => void auth.login({ identifier: 'bob', password: 'pw' })}
          >
            Login Bob
          </button>
          <button
            type="button"
            onClick={() => void auth.updateProfile({ displayName: 'Bob Updated' })}
          >
            Update Profile
          </button>
          <button type="button" onClick={() => void auth.logout()}>
            Logout
          </button>
        </div>
      );
    }

    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );

    // Wait for bootstrap to actually start api.getMe()
    await waitFor(() => expect(getMeSpy).toHaveBeenCalledTimes(1));

    // Trigger login while initial getMe bootstrap is still pending
    fireEvent.click(screen.getByText('Login Bob'));
    await waitFor(() => expect(screen.getByTestId('auth-user').textContent).toBe('bob'));

    // Now the stale initial getMe rejects — MUST NOT wipe Bob's signed-in user!
    await act(async () => {
      getMeDeferred.reject?.(new Error('Network timeout'));
      await Promise.resolve();
    });
    expect(screen.getByTestId('auth-user').textContent).toBe('bob');

    // Start slow profile update, then logout before it resolves — late resolution MUST NOT resurrect Bob!
    fireEvent.click(screen.getByText('Update Profile'));
    await waitFor(() => expect(updateProfileSpy).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('Logout'));
    await waitFor(() => expect(screen.getByTestId('auth-user').textContent).toBe('none'));

    await act(async () => {
      profileDeferred.resolve?.({ ...USER_B, displayName: 'Zombie Bob' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('auth-user').textContent).toBe('none');
  });

  it('H2: clearLocalAuthSession, deleteAccount, realtimeClient, and useAuthenticatedImage prevent cross-account leaks', async () => {
    enqueuePendingOps('dela-a-1', [
      {
        opId: 'op-id-a-1',
        clientOpId: 'op-a-1',
        opType: 'clear_canvas',
        targetObjectId: null,
        payload: {},
      },
    ]);
    sessionStorage.setItem('dela.nav.secondaryStack.v1.user-a', JSON.stringify(['settings']));
    localStorage.setItem('dela.appliedMarkers.v1:dev-shared-1', JSON.stringify({ 'dela-a-1': 'm1' }));
    localStorage.setItem('dela.device.id.v1', 'dev-shared-1');

    await clearLocalAuthSession();

    expect(getPendingOps('dela-a-1')).toEqual([]);
    expect(sessionStorage.getItem('dela.nav.secondaryStack.v1.user-a')).toBeNull();
    expect(localStorage.getItem('dela.appliedMarkers.v1:dev-shared-1')).toBeNull();

    // Test deleteAccount clears dela.device.id.v1 as well
    await persistAuthTokens({
      accessToken: 'acc.delete.token',
      refreshToken: 'rt_delete_1111111',
      expiresInSeconds: 900,
    });
    localStorage.setItem('dela.device.id.v1', 'dev-delete-1');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ deleted: true, deletedAssets: 0 }), { status: 200 }),
    );
    await api.deleteAccount('secret123');
    expect(localStorage.getItem('dela.device.id.v1')).toBeNull();

    // Test useAuthenticatedImage drops in-flight Account A blob when cache is cleared mid-fetch
    const blobDeferred: { resolve: ((b: Blob) => void) | null } = { resolve: null };
    const fetchBlobSpy = vi.spyOn(api, 'fetchAssetBlob').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          blobDeferred.resolve = resolve;
        }),
    );
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    const createUrlSpy = vi.fn().mockReturnValue('blob:mock-object-url');
    const revokeUrlSpy = vi.fn();
    URL.createObjectURL = createUrlSpy;
    URL.revokeObjectURL = revokeUrlSpy;

    function ImgProbe({ url }: { url: string }) {
      const src = useAuthenticatedImage(url);
      return <div data-testid="img-src">{src ?? 'none'}</div>;
    }

    try {
      render(<ImgProbe url="/api/assets/private-a-1" />);
      await waitFor(() => expect(fetchBlobSpy).toHaveBeenCalledTimes(1));
      // Simulate logout/account-switch clearing cache while fetch is still in flight
      clearAuthenticatedImageCache();
      await act(async () => {
        blobDeferred.resolve?.(new Blob(['secret-a'], { type: 'image/png' }));
        await Promise.resolve();
      });
      expect(createUrlSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('img-src').textContent).toBe('none');
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });

  it('H5: AuthScreen displays Retry Connection and Clear Saved Session when offline with stale tokens', async () => {
    await persistAuthTokens({
      accessToken: 'offline.access.token',
      refreshToken: 'rt_offline_11111111',
      expiresInSeconds: 900,
    });

    vi.spyOn(api, 'getMe').mockRejectedValue(new TypeError('Failed to fetch'));

    render(
      <AuthProvider>
        <AuthScreen />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Retry Connection/i })).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /Sign Out \/ Clear Saved Session/i }),
      ).toBeInTheDocument();
    });
  });

  it('M4 & H3: BackgroundSyncManager cleans up late Tauri listeners on stop() and deduplicates in-flight reverts', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.device.id.v1', 'dev-win-sync-0001');

    const unsubTraySpy = vi.fn();
    const listenDeferred: { resolve: ((fn: () => void) => void) | null } = { resolve: null };
    listenMock.mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          listenDeferred.resolve = resolve;
        }),
    );
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_native_config') return {};
      if (cmd === 'get_platform_capabilities') {
        return { runtime: 'tauri-native', os: 'windows' };
      }
      return {};
    });

    const mgr = new BackgroundSyncManager();
    const startPromise = mgr.start('windows');
    // Wait until start() has reached await listen(...)
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));
    // Stop BEFORE listen() resolves
    mgr.stop();
    listenDeferred.resolve?.(unsubTraySpy);
    await startPromise;
    expect(unsubTraySpy).toHaveBeenCalledTimes(1);

    // H3: While manual Restore Original Now has marked temp-1 started, WS expired_pending_revert must NOT restore again
    const restoreSpy = vi.fn().mockResolvedValue({ applied: true });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'restore_original_wallpaper') return restoreSpy();
      return {};
    });
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([
      {
        id: 'temp-dedup-1',
        delaId: 'dela-1',
        delaTitle: 'Shared',
        delaSeq: 2,
        senderUserId: USER_B.id,
        recipientUserId: USER_A.id,
        deviceId: 'dev-win-sync-0001',
        grantId: 'grant-1',
        version: 1,
        idempotencyKey: null,
        status: 'expired_pending_revert',
        originalAssetId: 'orig-1',
        originalAssetUrl: '/api/assets/orig-1',
        originalWallpaperVersion: 1,
        durationMs: 120_000,
        createdAt: '2026-12-23T00:00:00.000Z',
        receivedAt: '2026-12-23T00:00:00.000Z',
        appliedAt: '2026-12-23T00:00:00.000Z',
        revertAt: '2026-12-23T00:02:00.000Z',
        resolvedAt: null,
        remainingMs: 0,
        homeApplied: true,
        lockApplied: false,
        applyError: null,
        revertHomeOk: false,
        revertLockOk: false,
        revertError: null,
        savedToGalleryAt: null,
        updatedAt: '2026-12-23T00:02:00.000Z',
        sender: {
          id: USER_B.id,
          username: USER_B.username,
          displayName: USER_B.displayName,
          bio: '',
          statusText: '',
          avatarAssetId: null,
          avatarUrl: null,
        },
      },
    ]);

    mgr.markTempRevertStarted('temp-dedup-1');
    // Trigger private reconcile via any-cast for deterministic dedup assertion
    await (
      mgr as unknown as { reconcileExpiredDesktopTempWallpapers: (d: string) => Promise<void> }
    ).reconcileExpiredDesktopTempWallpapers('dev-win-sync-0001');
    expect(restoreSpy).not.toHaveBeenCalled();
    mgr.markTempRevertFinished('temp-dedup-1', true);
  });

  it('Native Tauri logout_native_session handles revocation without duplicate WebView fetch', async () => {
    setTauriMode(true);
    localStorage.setItem('dela.device.id.v1', 'dev-win-native-logout');
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_secure_auth_tokens') {
        return {
          supported: true,
          tokens: {
            accessToken: 'jwt.native.access',
            refreshToken: 'rt_native_1111111',
            expiresInSeconds: 900,
          },
          corrupted: false,
          temporarilyUnavailable: false,
          error: null,
          backend: 'windows-dpapi',
          authGeneration: 4,
        };
      }
      if (cmd === 'logout_native_session') {
        return {
          supported: true,
          revokedOnServer: true,
          queuedOffline: false,
          authGeneration: 5,
        };
      }
      return { supported: true, verified: true, backend: 'windows-dpapi' };
    });

    await initializeAuthTokenStore({ retryDelayMs: 0 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const res = await api.logout(false);
    expect(res.nativeHandled).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadStoredTokens()).toBeNull();
  });

  it('Cycle 2: AuthScreen still displays Sign Out / Clear Saved Session when an error alert is shown with stale tokens', async () => {
    await persistAuthTokens({
      accessToken: 'stale.err.token',
      refreshToken: 'rt_stale_err_11111',
      expiresInSeconds: 900,
    });
    vi.spyOn(api, 'getMe').mockRejectedValue(new TypeError('Failed to fetch'));

    render(
      <AuthProvider>
        <AuthScreen />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Retry Connection/i })).toBeInTheDocument(),
    );

    // Open server config & try changing server while stale tokens exist -> triggers error alert
    fireEvent.click(screen.getByRole('button', { name: /Server:/i }));
    const urlInput = screen.getByLabelText(/Dela Server URL/i);
    fireEvent.change(urlInput, { target: { value: 'https://other.example.test' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Server/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Sign out before changing/i);
      // MUST still render exactly ONE visible "Sign Out / Clear Saved Session" recovery button!
      expect(
        screen.getAllByRole('button', { name: /Sign Out \/ Clear Saved Session/i }),
      ).toHaveLength(1);
    });
  });

  it('Cycle 2: BackgroundSyncManager start() -> stop() -> start() cleans up superseded async listeners', async () => {
    setTauriMode(true);
    const staleUnsub = vi.fn();
    const freshUnsub = vi.fn();
    const staleListenDeferred: { resolve: ((fn: () => void) => void) | null } = { resolve: null };

    listenMock
      .mockImplementationOnce(
        () =>
          new Promise<() => void>((resolve) => {
            staleListenDeferred.resolve = resolve;
          }),
      )
      .mockResolvedValue(freshUnsub);

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_native_config') return {};
      if (cmd === 'get_platform_capabilities') {
        return { runtime: 'tauri-native', os: 'windows' };
      }
      return {};
    });

    const mgr = new BackgroundSyncManager();
    const firstStart = mgr.start('windows');
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));

    // Stop and immediately start again (e.g. rapid account switch) BEFORE first listen() resolves
    mgr.stop();
    const secondStart = mgr.start('windows');
    await secondStart;

    // Now the stale first listen() resolves while this.active === true — MUST still unlisten immediately!
    staleListenDeferred.resolve?.(staleUnsub);
    await firstStart;
    expect(staleUnsub).toHaveBeenCalledTimes(1);
    mgr.stop();
  });
});
