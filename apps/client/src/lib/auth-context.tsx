import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type {
  LoginInput,
  RegisterInput,
  UpdateProfileInput,
  UserProfile,
} from '@dela/shared';
import {
  api,
  clearLocalAuthSession,
  getApiBaseUrl,
  initializeAuthTokenStore,
  loadStoredTokens,
  onTokensChanged,
  syncConfiguredServerUrlWithNative,
} from './api.js';
import { getExistingLocalDeviceId } from './device.js';
import {
  configureAndroidSync,
  getDefaultDeviceName,
  isTauriRuntime,
} from './platform.js';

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
const CSP_BOOTSTRAP_RELOAD_KEY = 'dela.csp.bootstrap.reloaded';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [securityNotice, setSecurityNotice] = useState<string | null>(null);
  const [vaultUnavailable, setVaultUnavailable] = useState(false);
  const [hasStaleSession, setHasStaleSession] = useState(false);
  const mountedRef = useRef(true);
  const authOpGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runBootstrap = useCallback(async (isActive: () => boolean) => {
    if (isActive()) setLoading(true);
    try {
      const serverSync = await syncConfiguredServerUrlWithNative().catch(() => null);
      if (!isActive()) return;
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
      if (!isActive()) return;
      if (storeInit) {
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
        // api.getMe() ALREADY executed a single-flight refreshSession() on 401 inside authedFetch().
        // NEVER trigger a duplicate second refreshSession() here on transient startup 401/429/5xx/offline,
        // and NEVER wipe stored tokens — keep the session intact (`hasStaleSession`) if tokens remain.
        if (isActive()) {
          setUser(null);
          setHasStaleSession(loadStoredTokens() !== null);
        }
      }
    } finally {
      if (isActive()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const opGen = ++authOpGenRef.current;
    void runBootstrap(() => mountedRef.current && authOpGenRef.current === opGen);
  }, [runBootstrap]);

  // Keep React auth state synchronized if tokens are genuinely revoked/cleared (e.g. 401/403
  // refresh rejection or logout) so the user is never stranded in a zombie authenticated UI
  // where every button returns "Authentication required".
  useEffect(() => {
    try {
      if (typeof onTokensChanged !== 'function') return undefined;
      return onTokensChanged((tokens) => {
        if (tokens === null) {
          authOpGenRef.current += 1;
          setUser((prev) => (prev ? null : prev));
        }
      });
    } catch {
      return undefined;
    }
  }, []);

  const retrySessionRestore = useCallback(async () => {
    const opGen = ++authOpGenRef.current;
    await runBootstrap(() => mountedRef.current && authOpGenRef.current === opGen);
  }, [runBootstrap]);

  const notifyAndroidExplicitLogout = useCallback(async () => {
    if (
      isTauriRuntime() &&
      typeof navigator !== 'undefined' &&
      /android/i.test(navigator.userAgent)
    ) {
      await configureAndroidSync({
        serverUrl: getApiBaseUrl(),
        deviceId: getExistingLocalDeviceId() ?? '',
        userId: null,
        explicitLogout: true,
      }).catch(() => {});
    }
  }, []);

  const clearLocalSession = useCallback(async () => {
    const opGen = ++authOpGenRef.current;
    await clearLocalAuthSession();
    await notifyAndroidExplicitLogout();
    if (!mountedRef.current || authOpGenRef.current !== opGen) return;
    setUser(null);
    setHasStaleSession(false);
    setVaultUnavailable(false);
    setSecurityNotice(null);
    setLoading(false);
  }, [notifyAndroidExplicitLogout]);

  const register = useCallback(async (input: Omit<RegisterInput, 'deviceName'>) => {
    const opGen = ++authOpGenRef.current;
    const res = await api.register({
      ...input,
      deviceName: getDefaultDeviceName(),
    });
    if (!mountedRef.current || authOpGenRef.current !== opGen) return;
    setVaultUnavailable(false);
    setSecurityNotice(null);
    setHasStaleSession(false);
    setLoading(false);
    setUser(res.user);
  }, []);

  const login = useCallback(async (input: Omit<LoginInput, 'deviceName'>) => {
    const opGen = ++authOpGenRef.current;
    const res = await api.login({
      ...input,
      deviceName: getDefaultDeviceName(),
    });
    if (!mountedRef.current || authOpGenRef.current !== opGen) return;
    setVaultUnavailable(false);
    setSecurityNotice(null);
    setHasStaleSession(false);
    setLoading(false);
    setUser(res.user);
  }, []);

  const logout = useCallback(async (allDevices = false) => {
    const opGen = ++authOpGenRef.current;
    // api.logout() invokes native logout_native_session on Android/Windows (which revokes both
    // the server session and device push_token even when accessToken is expired or offline).
    // Only invoke fallback notifyAndroidExplicitLogout() if native logout wasn't supported.
    const outcome = await api.logout(allDevices);
    if (!outcome.nativeHandled) {
      await notifyAndroidExplicitLogout();
    }
    if (!mountedRef.current || authOpGenRef.current !== opGen) return;
    setHasStaleSession(false);
    setLoading(false);
    setUser(null);
  }, [notifyAndroidExplicitLogout]);

  const deleteAccount = useCallback(
    async (password: string) => {
      const startGen = authOpGenRef.current;
      await api.deleteAccount(password);
      // Only bump generation and clear React state once server confirmed deletion
      if (!mountedRef.current || authOpGenRef.current !== startGen) return;
      const doneGen = ++authOpGenRef.current;
      await notifyAndroidExplicitLogout();
      if (!mountedRef.current || authOpGenRef.current !== doneGen) return;
      setHasStaleSession(false);
      setLoading(false);
      setUser(null);
    },
    [notifyAndroidExplicitLogout],
  );

  const updateProfile = useCallback(async (input: UpdateProfileInput) => {
    const startGen = authOpGenRef.current;
    const updated = await api.updateProfile(input);
    if (mountedRef.current && authOpGenRef.current === startGen) {
      setUser(updated);
    }
    return updated;
  }, []);

  const uploadAvatar = useCallback(async (file: File) => {
    const startGen = authOpGenRef.current;
    const updated = await api.uploadAvatar(file);
    if (mountedRef.current && authOpGenRef.current === startGen) {
      setUser(updated);
    }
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
