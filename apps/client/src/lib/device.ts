import type {
  DevicePlatform,
  PlatformCapabilities,
  PushProvider,
  RegisterDeviceInput,
} from '@pane/shared';
import { getDefaultDeviceName, getOrCreateNativeDeviceId } from './platform.js';
import { readStorage, writeStorage } from './storage.js';

const STORAGE_KEY_DEVICE_ID = 'pane.device.id.v1';

function generateDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dev-${crypto.randomUUID()}`;
  }
  const part = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `dev-${Date.now().toString(16)}-${part()}-${part()}`;
}

export function getExistingLocalDeviceId(): string | null {
  const existing = readStorage(STORAGE_KEY_DEVICE_ID);
  return existing && existing.length >= 8 ? existing : null;
}

export function getOrCreateLocalDeviceId(): string {
  const existing = getExistingLocalDeviceId();
  if (existing) return existing;
  const created = generateDeviceId();
  writeStorage(STORAGE_KEY_DEVICE_ID, created);
  return created;
}

export function rotateLocalDeviceId(): string {
  const created = generateDeviceId();
  writeStorage(STORAGE_KEY_DEVICE_ID, created);
  return created;
}

/**
 * Aligns localStorage with the native OS-persisted device ID (Android SharedPreferences/ANDROID_ID
 * or Windows native_config.json) so app updates/reinstalls keep one stable device identity.
 */
export async function syncStableLocalDeviceId(): Promise<string> {
  const existing = getExistingLocalDeviceId();
  const nativeId = await getOrCreateNativeDeviceId(existing);
  if (nativeId) {
    if (nativeId !== existing) {
      writeStorage(STORAGE_KEY_DEVICE_ID, nativeId);
    }
    return nativeId;
  }
  return getOrCreateLocalDeviceId();
}

export function detectDevicePlatform(
  capabilities: PlatformCapabilities | null,
): DevicePlatform {
  if (capabilities && capabilities.os !== 'web') {
    return capabilities.os;
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes('android')) return 'android';
    if (ua.includes('iphone') || ua.includes('ipad')) return 'ios';
  }
  return 'web';
}

function clampDim(value: number): number | null {
  if (!Number.isFinite(value) || value < 200) return null;
  return Math.min(16_384, Math.round(value));
}

export function buildLocalDeviceRegistrationPayload(
  capabilities: PlatformCapabilities | null,
  pushOverride?: { pushProvider?: PushProvider; pushToken?: string | null },
): RegisterDeviceInput {
  const id = getOrCreateLocalDeviceId();
  const platform = detectDevicePlatform(capabilities);
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const screenWidth =
    typeof window !== 'undefined' && window.screen
      ? clampDim(window.screen.width * dpr)
      : null;
  const screenHeight =
    typeof window !== 'undefined' && window.screen
      ? clampDim(window.screen.height * dpr)
      : null;

  const isNative = capabilities?.runtime === 'tauri-native';
  const cleanedToken =
    typeof pushOverride?.pushToken === 'string' &&
    pushOverride.pushToken.trim().length >= 8
      ? pushOverride.pushToken.trim()
      : null;
  const requestedProvider = pushOverride?.pushProvider ?? 'lan_ws';
  const pushProvider: PushProvider =
    requestedProvider === 'fcm' && !cleanedToken ? 'lan_ws' : requestedProvider;

  return {
    id,
    deviceName: getDefaultDeviceName(),
    platform,
    osVersion:
      typeof navigator !== 'undefined' ? navigator.platform.slice(0, 60) : '',
    screenWidth,
    screenHeight,
    pushProvider,
    ...(cleanedToken ? { pushToken: cleanedToken } : {}),
    supportsWallpaper: Boolean(
      isNative &&
        (capabilities?.canSetDesktopWallpaper || capabilities?.canSetHomeWallpaper),
    ),
    supportsLockWallpaper: Boolean(isNative && capabilities?.canSetLockWallpaper),
    supportsHomeWidgets: Boolean(isNative && capabilities?.canProvideWidgets),
    debounceMs: 2500,
  };
}
