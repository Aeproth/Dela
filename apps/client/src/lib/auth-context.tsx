import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type {
  LoginInput,
  RegisterInput,
  UpdateProfileInput,
  UserProfile,
} from '@pane/shared';
import {
  adoptAndroidWorkerTokensIfNeeded,
  api,
  clearLocalAuthSession,
  initializeAuthTokenStore,
  loadStoredTokens,
  onTokensChanged,
  refreshSession,
  syncConfiguredServerUrlWithNative,
} from './api.js';
import { getExistingLocalDeviceId } from './device.js';
import { getDefaultDeviceName } from './platform.js';

interface AuthContextValue {
  user: UserProfile | null;
  loading: boolean;
  securityNotice?: string | null;
  vaultUnavailable?: boolean;
  hasStaleSession?: boolean;
  retrySessionRestore?: () => Promise<void>;
  clearLocalSession?: () => Promise<void>;
  register: (input: Omit<RegisterInput, 'deviceName'>) => Promise<void>;
  login: (input: Omit<LoginInput, 'deviceName'>) => Promise<void>;
  logout: (allDevices?: boolean) => Promise<void>;
  deleteAccount: (password: string) => Promise<void>;
  updateProfile: (input: UpdateProfileInput) => Promise<UserProfile>;
  uploadAvatar: (file: File) => Promise<UserProfile>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const CSP_BOOTSTRAP_RELOAD_KEY = 'pane.csp.bootstrap.reloaded';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [securityNotice, setSecurityNotice] = useState<string | null>(null);
  const [vaultUnavailable, setVaultUnavailable] = useState(false);
  const [hasStaleSession, setHasStaleSession] = useState(false);

  const runBootstrap = useCallback(async (isActive: () => boolean) => {
    setLoading(true);
    try {
      const serverSync = await syncConfiguredServerUrlWithNative().catch(() => null);
      if (serverSync?.needsReload && typeof window !== 'undefined') {
        try {
          if (!window.sessionStorage.getItem(CSP_BOOTSTRAP_RELOAD_KEY)) {
            window.sessionStorage.setItem(CSP_BOOTSTRAP_RELOAD_KEY, '1');
            window.location.reload();
            return;
          }
        } catch {
          // Ignore reload limitations in non-browser/jsdom test environments
        }
      }

      const storeInit = await initializeAuthTokenStore().catch(() => null);
      if (isActive() && storeInit) {
        if (storeInit.status === 'temporarily_unavailable') {
          setVaultUnavailable(true);
          setSecurityNotice(
            storeInit.error ??
              'Secure OS token storage is temporarily unavailable. Your saved session was kept intact — click Retry to restore it.',
          );
          setLoading(false);
          return;
        }
        setVaultUnavailable(false);
        if (
          storeInit.status === 'corrupted' ||
          storeInit.status === 'migration_failed' ||
          storeInit.status === 'unsupported'
        ) {
          setSecurityNotice(
            storeInit.error ??
              'Secure session storage could not be verified. Please sign in again.',
          );
        } else {
          setSecurityNotice(null);
        }
      }

      await adoptAndroidWorkerTokensIfNeeded().catch(() => false);
      const stored = loadStoredTokens();
      if (!stored) {
        if (isActive()) {
          setHasStaleSession(false);
          setLoading(false);
        }
        return;
      }

      try {
        const me = await api.getMe();
        if (isActive()) {
          setVaultUnavailable(false);
          setSecurityNotice(null);
          setHasStaleSession(false);
          setUser(me);
        }
      } catch {
        const refreshed = await refreshSession(stored.accessToken).catch(() => null);
        if (isActive()) {
          if (refreshed) {
            const resolvedUser =
              refreshed.user ?? (await api.getMe().catch(() => null));
            if (resolvedUser && isActive()) {
              setVaultUnavailable(false);
              setSecurityNotice(null);
              setHasStaleSession(false);
              setUser(resolvedUser);
            } else if (isActive()) {
              setUser(null);
              setHasStaleSession(loadStoredTokens() !== null);
            }
          } else {
            setUser(null);
            setHasStaleSession(loadStoredTokens() !== null);
          }
        }
      }
    } finally {
      if (isActive()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void runBootstrap(() => active);
    return () => {
      active = false;
    };
  }, [runBootstrap]);

  // Keep React auth state synchronized if tokens are genuinely revoked/cleared (e.g. 401/403
  // refresh rejection or logout) so the user is never stranded in a zombie authenticated UI
  // where every button returns "Authentication required".
  useEffect(() => {
    try {
      if (typeof onTokensChanged !== 'function') return undefined;
      return onTokensChanged((tokens) => {
        if (tokens === null) {
          setUser((prev) => (prev ? null : prev));
        }
      });
    } catch {
      return undefined;
    }
  }, []);

  const retrySessionRestore = useCallback(async () => {
    await runBootstrap(() => true);
  }, [runBootstrap]);

  const clearLocalSession = useCallback(async () => {
    await clearLocalAuthSession();
    setUser(null);
    setHasStaleSession(false);
    setVaultUnavailable(false);
    setSecurityNotice(null);
  }, []);

  const register = useCallback(async (input: Omit<RegisterInput, 'deviceName'>) => {
    const res = await api.register({
      ...input,
      deviceName: getDefaultDeviceName(),
    });
    setVaultUnavailable(false);
    setSecurityNotice(null);
    setHasStaleSession(false);
    setUser(res.user);
  }, []);

  const login = useCallback(async (input: Omit<LoginInput, 'deviceName'>) => {
    const res = await api.login({
      ...input,
      deviceName: getDefaultDeviceName(),
    });
    setVaultUnavailable(false);
    setSecurityNotice(null);
    setHasStaleSession(false);
    setUser(res.user);
  }, []);

  const logout = useCallback(async (allDevices = false) => {
    const localDeviceId = getExistingLocalDeviceId();
    if (localDeviceId) {
      // Clear FCM push token before revoking auth so signed-out accounts never receive pushes
      await api
        .updateDevicePushToken(localDeviceId, {
          pushProvider: 'lan_ws',
          pushToken: null,
        })
        .catch(() => {});
    }
    await api.logout(allDevices);
    setHasStaleSession(false);
    setUser(null);
  }, []);

  const deleteAccount = useCallback(async (password: string) => {
    await api.deleteAccount(password);
    setHasStaleSession(false);
    setUser(null);
  }, []);

  const updateProfile = useCallback(async (input: UpdateProfileInput) => {
    const updated = await api.updateProfile(input);
    setUser(updated);
    return updated;
  }, []);

  const uploadAvatar = useCallback(async (file: File) => {
    const updated = await api.uploadAvatar(file);
    setUser(updated);
    return updated;
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        securityNotice,
        vaultUnavailable,
        hasStaleSession,
        retrySessionRestore,
        clearLocalSession,
        register,
        login,
        logout,
        deleteAccount,
        updateProfile,
        uploadAvatar,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
