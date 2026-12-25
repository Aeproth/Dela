import type {
  ApplyWallpaperResult,
  AuthTokens,
  DeviceTrustGrantRecord,
  MonitorInfo,
  NativeActiveTempWallpaper,
  NativeIntegrationConfig,
  NotificationResult,
  PlatformCapabilities,
  StickyNoteRecord,
  SurfaceRenderDocument,
  TargetOS,
  WallpaperFit,
  WallpaperTarget,
} from '@pane/shared';

export interface SecureTokenSaveResult {
  supported: boolean;
  verified: boolean;
  authGeneration?: number;
  backend: string;
}

export interface SecureTokenLoadResult {
  supported: boolean;
  tokens: AuthTokens | null;
  corrupted: boolean;
  temporarilyUnavailable?: boolean;
  hasRefreshToken?: boolean;
  nativeRefreshManaged?: boolean;
  authGeneration?: number;
  error: string | null;
  backend: string;
}

export interface SecureTokenClearResult {
  supported: boolean;
  cleared: boolean;
  authGeneration?: number;
  backend: string;
}

export interface NativeLogoutResult {
  supported: boolean;
  revokedOnServer: boolean;
  queuedOffline: boolean;
  authGeneration?: number;
  error?: string | null;
}

export interface NativeAuthRefreshResult {
  supported: boolean;
  refreshed: boolean;
  authRejected: boolean;
  accessToken?: string | null;
  refreshToken?: string | null;
  expiresInSeconds?: number;
  nativeRefreshManaged?: boolean;
  authGeneration?: number;
  temporarilyUnavailable?: boolean;
  error?: string | null;
}

export interface AndroidSyncedTokens {
  supported: boolean;
  hasSession?: boolean;
  rotatedByWorker?: boolean;
  accessToken?: string;
  refreshToken?: string;
  hasRefreshToken?: boolean;
  nativeRefreshManaged?: boolean;
  authGeneration?: number;
  serverUrl?: string;
  deviceId?: string;
  corrupted?: boolean;
  temporarilyUnavailable?: boolean;
  error?: string;
}

export interface AndroidFcmTokenStatus {
  supported: boolean;
  firebaseConfigured?: boolean;
  hasToken?: boolean;
  token?: string;
  tokenSynced?: boolean;
  serverFcmConfigured?: boolean;
}

export interface AndroidSyncStatus {
  supported: boolean;
  hasSession?: boolean;
  serverUrl?: string;
  deviceId?: string;
  lanServiceEnabled?: boolean;
  lanServiceRunning?: boolean;
  lanSocketConnected?: boolean;
  fcmConfigured?: boolean;
  fcmTokenRegistered?: boolean;
  fcmTokenSynced?: boolean;
  serverFcmConfigured?: boolean;
  activeTrustGrantsCount?: number;
  widgetCount?: number;
  activeWidgetPaneId?: string;
  lastWallpaperPaneId?: string;
  lastWallpaperSeq?: number;
  lastSyncAt?: number;
  lastSyncError?: string;
  notificationsGranted?: boolean;
  ignoringBatteryOptimizations?: boolean;
  sdkInt?: number;
}

export const DEFAULT_NATIVE_CONFIG: NativeIntegrationConfig = {
  autoApplyPaneId: null,
  autoApplyEnabled: false,
  wallpaperFit: 'fill',
  monitorId: null,
  originalWallpaperPath: null,
  lastAppliedWallpaperPath: null,
  minimizeToTrayOnClose: true,
  launchOnStartup: false,
  notificationsEnabled: true,
  notifyOnStickyNote: true,
  notifyOnWallpaperUpdate: true,
  stickyOverlayEnabled: true,
  stickyOverlayAlwaysOnTop: true,
  stickyOverlayCorner: 'bottom-right',
  activeTempWallpaper: null,
};

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getDefaultDeviceName(): string {
  if (isTauriRuntime()) {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes('android')) return 'Pane Mobile (Android)';
    if (ua.includes('windows')) return 'Pane Desktop (Windows)';
    if (ua.includes('mac')) return 'Pane Desktop (macOS)';
    if (ua.includes('linux')) return 'Pane Desktop (Linux)';
    return 'Pane Native App';
  }
  return 'Pane Web Browser';
}

async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function getPlatformCapabilities(): Promise<PlatformCapabilities> {
  if (isTauriRuntime()) {
    try {
      return await tauriInvoke<PlatformCapabilities>('get_platform_capabilities');
    } catch {
      // Fall through to honest fallback
    }
  }

  return {
    runtime: 'browser',
    os: 'web',
    appVersion: '0.1.0',
    canSetDesktopWallpaper: false,
    canSetHomeWallpaper: false,
    canSetLockWallpaper: false,
    canShowNativeNotifications:
      typeof window !== 'undefined' && 'Notification' in window,
    canShowSystemTray: false,
    canProvideWidgets: false,
    canUseNativeCamera:
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia),
    canSaveToGallery: false,
    wallpaperLimitationNote:
      'Running in a web browser. Browsers cannot modify OS wallpapers, run a system tray agent, or launch floating desktop overlays. Use the native Pane desktop app for OS integrations.',
  };
}

export async function getOrCreateNativeDeviceId(
  preferredId?: string | null,
  forceReplace = false,
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    const id = await tauriInvoke<string>('get_or_create_native_device_id', {
      preferredId: preferredId ?? null,
      forceReplace,
    });
    return id && id.length >= 8 ? id : null;
  } catch {
    return null;
  }
}

export async function saveSecureAuthTokens(
  tokens: AuthTokens,
): Promise<SecureTokenSaveResult> {
  if (!isTauriRuntime()) {
    return { supported: false, verified: false, backend: 'browser' };
  }
  return tauriInvoke<SecureTokenSaveResult>('save_secure_auth_tokens', {
    tokens,
  });
}

export async function loadSecureAuthTokens(): Promise<SecureTokenLoadResult> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      tokens: null,
      corrupted: false,
      temporarilyUnavailable: false,
      error: null,
      backend: 'browser',
    };
  }
  return tauriInvoke<SecureTokenLoadResult>('load_secure_auth_tokens');
}

export async function clearSecureAuthTokens(): Promise<SecureTokenClearResult> {
  if (!isTauriRuntime()) {
    return { supported: false, cleared: false, backend: 'browser' };
  }
  return tauriInvoke<SecureTokenClearResult>('clear_secure_auth_tokens');
}

export async function logoutNativeSession(params: {
  serverUrl?: string | null;
  deviceId?: string | null;
  allDevices?: boolean;
}): Promise<NativeLogoutResult> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      revokedOnServer: false,
      queuedOffline: false,
    };
  }
  try {
    const res = await tauriInvoke<NativeLogoutResult>('logout_native_session', {
      serverUrl: params.serverUrl ?? null,
      deviceId: params.deviceId ?? null,
      allDevices: Boolean(params.allDevices),
    });
    if (
      res &&
      typeof res.supported === 'boolean' &&
      typeof res.revokedOnServer === 'boolean'
    ) {
      return res;
    }
    return {
      supported: false,
      revokedOnServer: false,
      queuedOffline: false,
    };
  } catch (err) {
    return {
      supported: false,
      revokedOnServer: false,
      queuedOffline: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function refreshNativeAuthTokens(params: {
  serverUrl?: string | null;
  failedAccessToken?: string | null;
  failedRefreshToken?: string | null;
}): Promise<NativeAuthRefreshResult> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      refreshed: false,
      authRejected: false,
    };
  }
  try {
    return await tauriInvoke<NativeAuthRefreshResult>('refresh_native_auth_tokens', {
      serverUrl: params.serverUrl ?? null,
      failedAccessToken: params.failedAccessToken ?? null,
      failedRefreshToken: params.failedRefreshToken ?? null,
    });
  } catch (err) {
    // CRITICAL: On Tauri runtimes, NEVER return supported:false on IPC error — falling back to
    // direct WebView fetch('/api/auth/refresh') would race with native background workers.
    return {
      supported: true,
      refreshed: false,
      authRejected: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface RuntimeServerPolicy {
  isDebugTestBuild: boolean;
  allowHttpCleartext: boolean;
  defaultTestServerUrl: string | null;
}

export async function getNativeServerPolicy(): Promise<RuntimeServerPolicy> {
  if (!isTauriRuntime()) {
    return {
      isDebugTestBuild: Boolean(import.meta.env.DEV),
      allowHttpCleartext: Boolean(import.meta.env.DEV),
      defaultTestServerUrl: null,
    };
  }
  try {
    return await tauriInvoke<RuntimeServerPolicy>('get_runtime_server_policy');
  } catch {
    return {
      isDebugTestBuild: Boolean(import.meta.env.DEV),
      allowHttpCleartext: Boolean(import.meta.env.DEV),
      defaultTestServerUrl: null,
    };
  }
}

export async function getNativeConfiguredServerUrl(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<string | null>('get_configured_server_url');
}

export async function bootstrapNativeServerUrl(
  url: string,
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<string | null>('bootstrap_initial_server_url', { url });
}

export async function setNativeConfiguredServerUrl(
  url: string | null,
): Promise<string | null> {
  if (!isTauriRuntime()) return url;
  return tauriInvoke<string | null>('set_configured_server_url', { url });
}

export async function getNativeConfig(): Promise<NativeIntegrationConfig> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_NATIVE_CONFIG };
  }
  return tauriInvoke<NativeIntegrationConfig>('get_native_config');
}

export async function updateNativeConfig(
  next: NativeIntegrationConfig,
): Promise<NativeIntegrationConfig> {
  if (!isTauriRuntime()) {
    return next;
  }
  return tauriInvoke<NativeIntegrationConfig>('update_native_config', { next });
}

export async function getMonitors(): Promise<MonitorInfo[]> {
  if (!isTauriRuntime()) return [];
  return tauriInvoke<MonitorInfo[]>('get_monitors');
}

export async function getOsWallpaper(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<string | null>('get_os_wallpaper');
}

export async function applyDesktopWallpaper(params: {
  pngBlob: Blob;
  paneId: string;
  seq: number;
  monitorId?: string | null;
  fit?: WallpaperFit;
  target?: WallpaperTarget;
  isTemporary?: boolean;
}): Promise<ApplyWallpaperResult> {
  if (!isTauriRuntime()) {
    throw new Error(
      'Setting the OS wallpaper requires the native Pane app.',
    );
  }
  const pngBase64 = await blobToBase64(params.pngBlob);
  return tauriInvoke<ApplyWallpaperResult>('apply_desktop_wallpaper', {
    pngBase64,
    paneId: params.paneId,
    seq: params.seq,
    monitorId: params.monitorId ?? null,
    fit: params.fit ?? null,
    target: params.target ?? null,
    isTemporary: Boolean(params.isTemporary),
  });
}

export async function restoreOriginalWallpaper(
  preserveManualChange = false,
): Promise<ApplyWallpaperResult> {
  if (!isTauriRuntime()) {
    throw new Error('Restoring OS wallpaper requires the native Pane desktop app.');
  }
  if (preserveManualChange) {
    return tauriInvoke<ApplyWallpaperResult>('restore_original_wallpaper', {
      preserveManualChange: true,
    });
  }
  return tauriInvoke<ApplyWallpaperResult>('restore_original_wallpaper');
}

export async function sendNativeNotification(params: {
  title: string;
  body: string;
  category: 'sticky' | 'wallpaper' | 'general';
  dedupKey?: string;
}): Promise<NotificationResult> {
  if (isTauriRuntime()) {
    return tauriInvoke<NotificationResult>('send_native_notification', {
      title: params.title,
      body: params.body,
      category: params.category,
      dedupKey: params.dedupKey ?? null,
    });
  }

  // Honest browser Web Notification fallback (only if user already granted permission)
  if (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    Notification.permission === 'granted'
  ) {
    new Notification(params.title, { body: params.body });
    return {
      shown: true,
      deduplicated: false,
      suppressedByPreference: false,
      backend: 'Web Notification API',
    };
  }

  return {
    shown: false,
    deduplicated: false,
    suppressedByPreference: false,
    backend: 'browser-unavailable',
  };
}

export async function updateTrayStatus(
  statusLabel: string,
  tooltip: string,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('update_tray_status', { statusLabel, tooltip }).catch(
    () => {},
  );
}

export async function showStickyOverlay(
  note?: StickyNoteRecord,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('show_sticky_overlay', {
    noteJson: note ? JSON.stringify(note) : null,
  });
}

export async function hideStickyOverlay(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('hide_sticky_overlay');
}

export async function getLatestOverlayNote(): Promise<StickyNoteRecord | null> {
  if (!isTauriRuntime()) return null;
  const raw = await tauriInvoke<string | null>('get_latest_overlay_note');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StickyNoteRecord;
  } catch {
    return null;
  }
}

export async function clearLatestOverlayNote(): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('clear_latest_overlay_note').catch(() => {});
}

export async function openMainToPane(paneId?: string | null): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke<void>('open_main_to_pane', { paneId: paneId ?? null });
}

// --- Phase C: Android Native Surface, WallpaperManager, Sticky Widget & Background Sync ---

export async function configureAndroidSync(payload: {
  serverUrl: string;
  deviceId: string;
  accessToken?: string | null;
  refreshToken?: string | null;
  userId: string | null;
  debounceMs?: number;
  serverFcmConfigured?: boolean;
  explicitLogout?: boolean;
}): Promise<{
  supported: boolean;
  configured?: boolean;
  lanServiceRunning?: boolean;
  fcmConfigured?: boolean;
  fcmTokenRegistered?: boolean;
}> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('configure_android_sync', { payload });
}

export async function getAndroidFcmStatus(): Promise<AndroidFcmTokenStatus> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke<AndroidFcmTokenStatus>('get_android_fcm_status');
}

export async function getAndroidSyncedTokens(): Promise<AndroidSyncedTokens> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke<AndroidSyncedTokens>('get_android_synced_tokens');
}

export async function syncAndroidTrustGrants(
  grants: DeviceTrustGrantRecord[],
): Promise<{ supported: boolean; totalGrants?: number; activeGrants?: number }> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('sync_android_trust_grants', {
    grantsJson: JSON.stringify(grants),
  });
}

export async function applyAndroidWallpaperSurface(params: {
  paneId: string;
  target: WallpaperTarget;
  surface: SurfaceRenderDocument;
  isPermanentOriginal?: boolean;
}): Promise<{ applied: boolean; method: string; width: number; height: number; seq: number }> {
  if (!isTauriRuntime()) {
    throw new Error('Android WallpaperManager requires the native Pane Android app.');
  }
  return tauriInvoke('apply_android_wallpaper_surface', {
    paneId: params.paneId,
    target: params.target === 'none' ? 'both' : params.target,
    surfaceJson: JSON.stringify(params.surface),
    isPermanentOriginal: Boolean(params.isPermanentOriginal),
  });
}

export async function refreshAndroidStickyWidget(params: {
  paneId: string;
  surface: SurfaceRenderDocument;
}): Promise<{ supported: boolean; updatedWidgets?: number; paneId?: string; seq?: number }> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('refresh_android_sticky_widget', {
    paneId: params.paneId,
    surfaceJson: JSON.stringify(params.surface),
  });
}

export async function setAndroidLanService(
  enabled: boolean,
): Promise<{ supported: boolean; enabled?: boolean; running?: boolean }> {
  if (!isTauriRuntime()) {
    throw new Error('Android LAN background sync requires the native Pane Android app.');
  }
  return tauriInvoke('set_android_lan_service', { enabled });
}

export async function triggerAndroidSyncNow(
  paneId?: string | null,
): Promise<{ supported: boolean; scheduled?: boolean }> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('trigger_android_sync_now', { paneId: paneId ?? null });
}

export async function getAndroidSyncStatus(): Promise<AndroidSyncStatus> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke<AndroidSyncStatus>('get_android_sync_status');
}

export async function requestPinAndroidWidget(): Promise<{
  supported: boolean;
  requested: boolean;
  message: string;
}> {
  if (!isTauriRuntime()) {
    throw new Error('Android Home Screen widgets require the native Pane Android app.');
  }
  return tauriInvoke('request_pin_android_widget');
}

export async function openAndroidBatterySettings(): Promise<{ opened: boolean }> {
  if (!isTauriRuntime()) {
    throw new Error('Battery optimization settings require the native Pane Android app.');
  }
  return tauriInvoke('open_android_battery_settings');
}

export async function requestAndroidNotificationPermission(): Promise<{
  granted: boolean;
  prompted?: boolean;
}> {
  if (!isTauriRuntime()) return { granted: false };
  return tauriInvoke('request_android_notification_permission');
}

// --- Shared Original Wallpaper, Camera, Gallery & 24h Temporary Wallpaper Bridges ---

export interface NativeCameraCaptureResult {
  supported: boolean;
  status: 'captured' | 'cancelled' | 'permission_denied' | 'no_camera' | 'unsupported';
  base64?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  message?: string;
}

export async function captureAndroidCameraPhoto(
  facing: 'front' | 'back' = 'back',
): Promise<NativeCameraCaptureResult> {
  if (!isTauriRuntime()) {
    return { supported: false, status: 'unsupported' };
  }
  return tauriInvoke<NativeCameraCaptureResult>('capture_android_camera_photo', {
    facing,
  });
}

export async function saveImageToGalleryOrPictures(params: {
  blob: Blob;
  fileName?: string;
  os?: TargetOS;
}): Promise<{
  supported: boolean;
  saved: boolean;
  path?: string;
  uri?: string;
  fileName?: string;
  method?: string;
}> {
  const mimeType = params.blob.type || 'image/png';
  const fileName = params.fileName || 'pane-wallpaper';

  if (isTauriRuntime()) {
    const base64 = await blobToBase64(params.blob);
    if (params.os === 'android') {
      return tauriInvoke('save_android_gallery_image', {
        base64,
        mimeType,
        fileName,
      });
    }
    return tauriInvoke('save_image_to_pictures', {
      base64Data: base64,
      fileName,
    });
  }

  // Honest browser download fallback (creates an independent saved file)
  const url = URL.createObjectURL(params.blob);
  const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${fileName}.${ext}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return {
    supported: true,
    saved: true,
    fileName: `${fileName}.${ext}`,
    method: 'Browser Download',
  };
}

export async function readLocalDesktopWallpaper(): Promise<{
  available: boolean;
  base64?: string;
  mimeType?: string;
  sourcePath?: string;
  reason?: string;
}> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      reason:
        'Browser security prevents reading your OS wallpaper directly. Choose your wallpaper photo from files instead.',
    };
  }
  return tauriInvoke('read_local_wallpaper_base64');
}

export interface AndroidLocalOriginalStatus {
  supported: boolean;
  hasHomeOriginal: boolean;
  hasLockOriginal: boolean;
  waitingForOriginal: boolean;
  sdkInt?: number;
}

export async function getAndroidLocalOriginalStatus(): Promise<AndroidLocalOriginalStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      hasHomeOriginal: false,
      hasLockOriginal: false,
      waitingForOriginal: false,
    };
  }
  try {
    return await tauriInvoke<AndroidLocalOriginalStatus>('get_android_local_original_status');
  } catch {
    return {
      supported: false,
      hasHomeOriginal: false,
      hasLockOriginal: false,
      waitingForOriginal: false,
    };
  }
}

export async function cacheOriginalWallpaperLocally(params: {
  assetId: string;
  blob: Blob;
  os?: TargetOS;
  cancelStaleRevert?: boolean;
  target?: WallpaperTarget;
}): Promise<{
  supported: boolean;
  cached: boolean;
  triggeredPendingSync?: boolean;
  path?: string;
}> {
  if (!isTauriRuntime()) return { supported: false, cached: false };
  const base64 = await blobToBase64(params.blob);
  if (params.os === 'android') {
    return tauriInvoke('cache_android_original_wallpaper', {
      assetId: params.assetId,
      base64,
      cancelStaleRevert: Boolean(params.cancelStaleRevert),
      target: params.target === 'none' || !params.target ? 'both' : params.target,
    });
  }
  return tauriInvoke('cache_desktop_original_wallpaper', {
    base64Data: base64,
    cancelStaleRevert: Boolean(params.cancelStaleRevert),
  });
}

export interface ApplyOriginalWallpaperOutcome {
  supported: boolean;
  cached: boolean;
  applied: boolean;
  homeApplied?: boolean;
  lockApplied?: boolean;
  lockError?: string;
  path?: string;
  method?: string;
  errorMessage?: string;
}

/**
 * DEL 1.1: Saves a verified permanent original wallpaper locally, cancels stale temp revert timers,
 * and automatically applies it to the user's own Windows Desktop or Android Home + Lock screen.
 */
export async function applyOriginalWallpaperLocally(params: {
  assetId: string;
  blob: Blob;
  os?: TargetOS;
  target?: WallpaperTarget;
}): Promise<ApplyOriginalWallpaperOutcome> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      cached: false,
      applied: false,
      homeApplied: false,
      lockApplied: false,
      errorMessage: 'Automatic wallpaper apply requires the native Pane app.',
    };
  }
  const base64 = await blobToBase64(params.blob);
  if (params.os === 'android') {
    return tauriInvoke<ApplyOriginalWallpaperOutcome>('apply_android_original_wallpaper', {
      assetId: params.assetId,
      base64,
      target: params.target === 'none' || !params.target ? 'both' : params.target,
    });
  }
  return tauriInvoke<ApplyOriginalWallpaperOutcome>('apply_desktop_original_wallpaper', {
    base64Data: base64,
    monitorId: null,
    fit: null,
  });
}

export async function setActiveTempWallpaper(
  temp: NativeActiveTempWallpaper,
): Promise<NativeActiveTempWallpaper | null> {
  if (!isTauriRuntime()) return null;
  return tauriInvoke<NativeActiveTempWallpaper>('set_active_temp_wallpaper', {
    temp,
  });
}

export async function clearActiveTempWallpaper(
  expectedId?: string | null,
  markKeptPermanent = false,
  promoteToOriginal = false,
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return tauriInvoke<boolean>('clear_active_temp_wallpaper', {
    expectedId: expectedId ?? null,
    markKeptPermanent,
    promoteToOriginal,
  });
}

export async function getAndroidTempWallpaperState(): Promise<{
  supported: boolean;
  activeTempWallpaper?: NativeActiveTempWallpaper | null;
}> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('get_android_temp_wallpaper_state');
}

export async function keepAndroidTempPermanent(
  tempWallpaperId: string,
  newOriginalAssetId?: string | null,
): Promise<{ supported: boolean; cancelled?: boolean; promotedOriginal?: boolean }> {
  if (!isTauriRuntime()) return { supported: false };
  return tauriInvoke('keep_android_temp_permanent', {
    tempWallpaperId,
    newOriginalAssetId: newOriginalAssetId ?? null,
  });
}

export async function revertAndroidTempNow(params: {
  tempWallpaperId?: string | null;
  originalAssetId?: string | null;
  target?: WallpaperTarget;
}): Promise<{
  supported: boolean;
  reverted: boolean;
  homeRestored?: boolean;
  lockRestored?: boolean;
  errorMessage?: string;
}> {
  if (!isTauriRuntime()) return { supported: false, reverted: false };
  return tauriInvoke('revert_android_temp_now', {
    tempWallpaperId: params.tempWallpaperId ?? null,
    originalAssetId: params.originalAssetId ?? null,
    target: params.target === 'none' || !params.target ? 'both' : params.target,
  });
}

export interface WindowsSyncAgentStatus {
  supported: boolean;
  running: boolean;
  wsConnected?: boolean;
  agentPid?: number;
  lastSyncAtMs?: number;
  lastError?: string | null;
}

export async function getWindowsSyncAgentStatus(): Promise<WindowsSyncAgentStatus> {
  if (!isTauriRuntime()) {
    return { supported: false, running: false };
  }
  try {
    return await tauriInvoke<WindowsSyncAgentStatus>('get_windows_sync_agent_status');
  } catch {
    return { supported: false, running: false };
  }
}

export async function ensureWindowsSyncAgent(): Promise<WindowsSyncAgentStatus> {
  if (!isTauriRuntime()) {
    return { supported: false, running: false };
  }
  try {
    return await tauriInvoke<WindowsSyncAgentStatus>('ensure_windows_sync_agent');
  } catch {
    return { supported: false, running: false };
  }
}

export async function triggerWindowsSyncNow(): Promise<{
  supported: boolean;
  synced?: boolean;
  applied?: number;
}> {
  if (!isTauriRuntime()) {
    return { supported: false, synced: false, applied: 0 };
  }
  try {
    return await tauriInvoke('trigger_windows_sync_now');
  } catch {
    return { supported: false, synced: false, applied: 0 };
  }
}

export async function setAndroidSystemBarTheme(
  isLight: boolean,
  backgroundColor?: string,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await tauriInvoke('set_android_system_bar_theme', {
    isLight,
    backgroundColor: backgroundColor ?? null,
  }).catch(() => {});
}
