import { useEffect, useState } from 'react';
import type { PlatformCapabilities } from '@pane/shared';
import { AuthScreen } from './components/auth/AuthScreen.js';
import { MinimalHomeView } from './components/views/MinimalHomeView.js';
import {
  adoptAndroidWorkerTokensIfNeeded,
  api,
  ApiError,
  getApiBaseUrl,
  loadStoredTokens,
  onTokensChanged,
} from './lib/api.js';
import { AuthProvider, useAuth } from './lib/auth-context.js';
import { backgroundSync } from './lib/background-sync.js';
import {
  buildLocalDeviceRegistrationPayload,
  getExistingLocalDeviceId,
  getOrCreateLocalDeviceId,
  rotateLocalDeviceId,
  syncStableLocalDeviceId,
} from './lib/device.js';
import {
  configureAndroidSync,
  ensureWindowsSyncAgent,
  getAndroidFcmStatus,
  getPlatformCapabilities,
  isTauriRuntime,
  setAndroidSystemBarTheme,
  syncAndroidTrustGrants,
} from './lib/platform.js';
import { realtimeClient, type RealtimeStatus } from './lib/realtime.js';
import {
  applyThemeToDocument,
  getNextTheme,
  getThemeOption,
  loadSavedTheme,
  saveAndApplyTheme,
  type PaneTheme,
} from './lib/theme.js';

function PaneAppContent() {
  const { user, loading } = useAuth();
  const [requestedPaneId, setRequestedPaneId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<PlatformCapabilities | null>(null);
  const [realtimeStatus, setRealtimeStatus] =
    useState<RealtimeStatus>('disconnected');
  const [theme, setTheme] = useState<PaneTheme>(() => loadSavedTheme());

  useEffect(() => {
    applyThemeToDocument(theme);
    if (capabilities?.os === 'android' && isTauriRuntime()) {
      const opt = getThemeOption(theme);
      void setAndroidSystemBarTheme(opt.isLight, opt.bgHex);
    }
  }, [theme, capabilities?.os]);

  function handleExplicitSelectTheme(next: PaneTheme) {
    const applied = saveAndApplyTheme(next);
    setTheme(applied);
  }

  function handleExplicitToggleTheme() {
    setTheme((prev) => saveAndApplyTheme(getNextTheme(prev)));
  }

  useEffect(() => {
    void getPlatformCapabilities().then(setCapabilities);
  }, []);

  // Listen for "Open Pane" requests emitted by the floating desktop Sticky Note overlay
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      unlisten = await listen<string>('pane:open-pane', (ev) => {
        if (ev.payload) {
          setRequestedPaneId(ev.payload);
        }
      });
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // Keep Kotlin PaneTrustStore aligned whenever WebView rotates tokens, and adopt worker-rotated tokens on foreground resume
  useEffect(() => {
    if (!capabilities || capabilities.os !== 'android' || !isTauriRuntime()) {
      return;
    }

    const unsubTokens = onTokensChanged((tokens) => {
      const existingDeviceId = getExistingLocalDeviceId();
      if (!existingDeviceId) return;
      void configureAndroidSync({
        serverUrl: getApiBaseUrl(),
        deviceId: existingDeviceId,
        accessToken: tokens?.accessToken ?? null,
        refreshToken: tokens?.refreshToken ?? null,
        userId: tokens ? (user?.id ?? null) : null,
        debounceMs: 2500,
      }).catch(() => {});
    });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void adoptAndroidWorkerTokensIfNeeded()
          .catch(() => false)
          .finally(() => {
            if (user) {
              realtimeClient.ensureConnected();
              void backgroundSync.syncPendingAuthorizedSurfaces();
            }
          });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      unsubTokens();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [capabilities, user]);

  // Register device FIRST (await) before opening WebSocket so server binds conn.deviceId reliably
  useEffect(() => {
    const unsubStatus = realtimeClient.onStatusChange(setRealtimeStatus);

    if (!capabilities) {
      return unsubStatus;
    }

    if (!user) {
      backgroundSync.stop();
      realtimeClient.disconnect();
      if (capabilities.os === 'android' && isTauriRuntime()) {
        void configureAndroidSync({
          serverUrl: getApiBaseUrl(),
          deviceId: getOrCreateLocalDeviceId(),
          accessToken: null,
          refreshToken: null,
          userId: null,
        }).catch(() => {});
      }
      return unsubStatus;
    }

    let cancelled = false;
    let deviceRegistered = false;
    let lastServerFcmConfigured = false;

    async function ensureDeviceRegistered(): Promise<boolean> {
      if (!capabilities) return false;
      try {
        let pushOverride:
          | { pushProvider?: 'fcm' | 'lan_ws'; pushToken?: string | null }
          | undefined;
        if (capabilities.os === 'android' && isTauriRuntime()) {
          const fcm = await getAndroidFcmStatus().catch(() => null);
          if (fcm?.supported && fcm.hasToken && fcm.token) {
            pushOverride = { pushProvider: 'fcm', pushToken: fcm.token };
          }
        }
        let reg;
        try {
          reg = await api.registerDeviceWithCapabilities(
            buildLocalDeviceRegistrationPayload(capabilities, pushOverride),
          );
        } catch (regErr) {
          // If a shared test phone/PC previously bound its deviceId to another account (HTTP 403),
          // allocate a clean deviceId for the current account and retry immediately.
          if (regErr instanceof ApiError && regErr.status === 403) {
            rotateLocalDeviceId();
            reg = await api.registerDeviceWithCapabilities(
              buildLocalDeviceRegistrationPayload(capabilities, pushOverride),
            );
          } else {
            throw regErr;
          }
        }
        lastServerFcmConfigured = Boolean(reg.pushCapabilities?.fcmConfigured);
        deviceRegistered = true;
        const registeredId = getExistingLocalDeviceId();
        if (registeredId && realtimeClient.getStatus() === 'connected') {
          realtimeClient.bindDevice(registeredId);
        }
        return true;
      } catch {
        return false;
      }
    }

    const unsubRetryReg = realtimeClient.onStatusChange((status) => {
      if (status === 'connected' && !cancelled) {
        if (!deviceRegistered) {
          void ensureDeviceRegistered();
        } else {
          const localId = getExistingLocalDeviceId();
          if (localId && realtimeClient.getBoundDeviceId() !== localId) {
            realtimeClient.bindDevice(localId);
          }
        }
      }
    });

    const unsubConnectedHeal = realtimeClient.onMessage((msg) => {
      if (msg.type === 'connected' && !cancelled) {
        const localId = getExistingLocalDeviceId();
        if (!localId || msg.deviceId !== localId) {
          void ensureDeviceRegistered().then((ok) => {
            const boundId = getExistingLocalDeviceId();
            if (ok && boundId && !cancelled) {
              realtimeClient.bindDevice(boundId);
            }
          });
        }
      }
    });

    async function initializeSession() {
      if (!user || !capabilities) return;
      const stableDeviceId = await syncStableLocalDeviceId();
      if (cancelled) return;

      // 1. Register/refresh device metadata with accurate platform capabilities BEFORE WebSocket upgrade
      await ensureDeviceRegistered();
      if (cancelled) return;
      const effectiveDeviceId = getExistingLocalDeviceId() ?? stableDeviceId;

      // 2. Push current auth tokens, server FCM capability & trust grants to native Android Kotlin store,
      //    or ensure the independent headless Windows background sync agent is active on Windows.
      if (capabilities.os === 'windows' && isTauriRuntime()) {
        await ensureWindowsSyncAgent().catch(() => {});
        if (cancelled) return;
      }
      if (capabilities.os === 'android' && isTauriRuntime()) {
        await adoptAndroidWorkerTokensIfNeeded().catch(() => false);
        const tokens = loadStoredTokens();
        await configureAndroidSync({
          serverUrl: getApiBaseUrl(),
          deviceId: effectiveDeviceId,
          accessToken: tokens?.accessToken ?? null,
          refreshToken: tokens?.refreshToken ?? null,
          userId: user.id,
          debounceMs: 2500,
          serverFcmConfigured: lastServerFcmConfigured,
        }).catch(() => {});

        await api
          .listTrustGrants()
          .then((overview) => syncAndroidTrustGrants(overview.incomingForMyDevices))
          .catch(() => {});
        if (cancelled) return;
      }

      // 3. Start background sync listener BEFORE opening WebSocket so immediate catch-up pushes on connect are never missed
      await backgroundSync.start(capabilities.os);
      if (cancelled) return;

      // 4. Connect authenticated WebSocket (now guaranteed to carry a registered stable deviceId)
      realtimeClient.connect();
      const boundId = getExistingLocalDeviceId();
      if (boundId && realtimeClient.getStatus() === 'connected') {
        realtimeClient.bindDevice(boundId);
      }

      // 5. Event-driven startup catch-up for any deliveries queued while this device was offline
      void backgroundSync.syncPendingAuthorizedSurfaces();
    }

    void initializeSession();

    const handleDesktopVisibility = () => {
      if (
        !cancelled &&
        capabilities.os !== 'android' &&
        document.visibilityState === 'visible'
      ) {
        realtimeClient.ensureConnected();
        void backgroundSync.syncPendingAuthorizedSurfaces();
      }
    };
    document.addEventListener('visibilitychange', handleDesktopVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleDesktopVisibility);
      unsubConnectedHeal();
      unsubRetryReg();
      unsubStatus();
      backgroundSync.stop();
    };
  }, [user?.id, capabilities]);

  if (loading) {
    return (
      <main className="auth-page">
        <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}>
          Restoring Pane session…
        </div>
      </main>
    );
  }

  if (!user) {
    return <AuthScreen />;
  }

  return (
    <MinimalHomeView
      user={user}
      capabilities={capabilities}
      realtimeStatus={realtimeStatus}
      theme={theme}
      onSelectTheme={handleExplicitSelectTheme}
      onToggleTheme={handleExplicitToggleTheme}
      initialPaneId={requestedPaneId}
      onConsumeInitialPane={() => setRequestedPaneId(null)}
    />
  );
}

export function App() {
  return (
    <AuthProvider>
      <PaneAppContent />
    </AuthProvider>
  );
}
