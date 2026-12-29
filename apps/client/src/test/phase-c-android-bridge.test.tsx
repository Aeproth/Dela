import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { PlatformCapabilities } from '@dela/shared';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {},
  getApiBaseUrl: () => 'https://dela.example.com',
  api: {
    listSessions: vi.fn().mockResolvedValue([]),
    listDelas: vi.fn().mockResolvedValue([
      {
        id: 'dela-shared-phone',
        ownerId: 'user-1',
        title: 'Living Wallpaper',
        kind: 'wallpaper',
        wallpaperTarget: 'both',
        backgroundAssetId: null,
        backgroundUrl: null,
        backgroundCrop: null,
        aspectRatio: '9:16',
        currentSeq: 3,
        role: 'owner',
        canChangeWallpaper: true,
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-01T10:00:00Z',
      },
    ]),
    listMyDevices: vi.fn().mockResolvedValue([]),
    listTrustGrants: vi.fn().mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    }),
    getFriendsOverview: vi.fn().mockResolvedValue({
      friends: [],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    }),
  },
}));

vi.mock('../lib/auth-context.js', () => ({
  useAuth: () => ({
    user: {
      id: 'user-1',
      username: 'alice',
      email: 'alice@example.com',
      displayName: 'Alice',
      bio: '',
      statusText: '',
      avatarAssetId: null,
      avatarUrl: null,
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T10:00:00Z',
    },
    updateProfile: vi.fn(),
    uploadAvatar: vi.fn(),
    logout: vi.fn(),
    deleteAccount: vi.fn(),
  }),
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: () => null,
}));

vi.mock('../lib/platform.js', () => ({
  DEFAULT_NATIVE_CONFIG: {
    autoApplyDelaId: null,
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
  },
  isTauriRuntime: () => true,
  getDefaultDeviceName: () => 'Dela Mobile (Android)',
  getNativeConfig: vi.fn().mockResolvedValue({}),
  updateNativeConfig: vi.fn(),
  getMonitors: vi.fn().mockResolvedValue([]),
  getOsWallpaper: vi.fn().mockResolvedValue(null),
  restoreOriginalWallpaper: vi.fn(),
  sendNativeNotification: vi.fn(),
  showStickyOverlay: vi.fn(),
  hideStickyOverlay: vi.fn(),
  syncAndroidTrustGrants: vi.fn().mockResolvedValue({ supported: true }),
  getAndroidSyncStatus: vi.fn().mockResolvedValue({
    supported: true,
    hasSession: true,
    lanServiceEnabled: true,
    lanServiceRunning: true,
    lanSocketConnected: true,
    fcmConfigured: true,
    fcmTokenRegistered: true,
    fcmTokenSynced: true,
    serverFcmConfigured: true,
    activeTrustGrantsCount: 2,
    widgetCount: 1,
    ignoringBatteryOptimizations: true,
    notificationsGranted: true,
  }),
  applyAndroidWallpaperSurface: vi.fn(),
  refreshAndroidStickyWidget: vi.fn(),
  requestPinAndroidWidget: vi.fn(),
  setAndroidLanService: vi.fn(),
  triggerAndroidSyncNow: vi.fn(),
  openAndroidBatterySettings: vi.fn(),
  requestAndroidNotificationPermission: vi.fn(),
}));

import { ProfileView } from '../components/views/ProfileView.js';

describe('Phase C — Android Native Settings & Surface Controls UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders Android WallpaperManager, Sticky Board Widget, and LAN Background Sync controls on native Android', async () => {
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
      wallpaperLimitationNote:
        'Android supports Home and Lock Screen wallpapers via WallpaperManager.',
    };

    render(<ProfileView capabilities={androidCaps} />);

    expect(
      screen.getByText(/Android Wallpaper, Sticky Board Widget/i),
    ).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText('Active (FCM Push)')).toBeTruthy();
      expect(screen.getByText('Connected (Live)')).toBeTruthy();
      expect(screen.getByText('Unrestricted')).toBeTruthy();
    });

    expect(
      screen.getByRole('button', { name: /Apply as Android Wallpaper/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Update Sticky Board Widget/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Pin Sticky Board Widget/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Battery Optimization Settings/i }),
    ).toBeTruthy();
  });
});
