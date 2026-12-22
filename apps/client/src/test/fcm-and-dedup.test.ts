import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformCapabilities } from '@pane/shared';
import { buildLocalDeviceRegistrationPayload } from '../lib/device.js';

describe('FCM Device Registration Payload & Cross-Network Transport Selection', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('registers Android with pushProvider fcm when a valid FCM token is provided and falls back cleanly to lan_ws otherwise', () => {
    const androidCaps: PlatformCapabilities = {
      runtime: 'tauri-native',
      os: 'android',
      appVersion: '0.1.0',
      canSetDesktopWallpaper: false,
      canSetHomeWallpaper: true,
      canSetLockWallpaper: true,
      canShowNativeNotifications: true,
      canShowSystemTray: false,
      canProvideWidgets: true,
      wallpaperLimitationNote: 'Android WallpaperManager supported.',
    };

    const withFcm = buildLocalDeviceRegistrationPayload(androidCaps, {
      pushProvider: 'fcm',
      pushToken: 'fcm-token-android-valid-abcdef12345',
    });
    expect(withFcm.platform).toBe('android');
    expect(withFcm.pushProvider).toBe('fcm');
    expect(withFcm.pushToken).toBe('fcm-token-android-valid-abcdef12345');
    expect(withFcm.supportsWallpaper).toBe(true);
    expect(withFcm.supportsLockWallpaper).toBe(true);
    expect(withFcm.supportsHomeWidgets).toBe(true);

    const withoutFcm = buildLocalDeviceRegistrationPayload(androidCaps);
    expect(withoutFcm.pushProvider).toBe('lan_ws');
    expect(withoutFcm.pushToken).toBeUndefined();
  });

  it('ignores malformed/short push tokens instead of registering broken FCM state', () => {
    const androidCaps: PlatformCapabilities = {
      runtime: 'tauri-native',
      os: 'android',
      appVersion: '0.1.0',
      canSetDesktopWallpaper: false,
      canSetHomeWallpaper: true,
      canSetLockWallpaper: true,
      canShowNativeNotifications: true,
      canShowSystemTray: false,
      canProvideWidgets: true,
      wallpaperLimitationNote: 'Android WallpaperManager supported.',
    };

    const malformed = buildLocalDeviceRegistrationPayload(androidCaps, {
      pushProvider: 'fcm',
      pushToken: '   ',
    });
    expect(malformed.pushProvider).toBe('lan_ws');
    expect(malformed.pushToken).toBeUndefined();
  });
});
