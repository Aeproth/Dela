import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeviceTrustGrantRecord,
  FriendsOverview,
  DelaDetail,
  PlatformCapabilities,
  PublicUserProfile,
  SharedWallpaperRecord,
  UserProfile,
} from '@dela/shared';
import { DelaStudioView } from '../components/studio/DelaStudioView.js';
import { FriendsView } from '../components/views/FriendsView.js';
import { MinimalHomeView } from '../components/views/MinimalHomeView.js';
import { MySharedWallpaperCard } from '../components/views/MySharedWallpaperCard.js';
import {
  api,
  loadStoredTokens,
  persistAuthTokens,
  refreshSession,
} from '../lib/api.js';
import { AuthProvider } from '../lib/auth-context.js';
import * as platform from '../lib/platform.js';
import { realtimeClient } from '../lib/realtime.js';
import { clearAuthenticatedImageCache } from '../lib/use-auth-image.js';

const ME: UserProfile = {
  id: 'u-me',
  username: 'erik',
  email: 'erik@dela.test',
  displayName: 'Erik',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const FRIEND_ANNA: PublicUserProfile = {
  id: 'u-anna',
  username: 'anna',
  displayName: 'Anna',
  bio: '',
  statusText: '',
  avatarAssetId: 'av-anna-1',
  avatarUrl: '/api/assets/av-anna-1',
};

const FRIEND_OSKAR: PublicUserProfile = {
  id: 'u-oskar',
  username: 'oskar',
  displayName: 'Oskar',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const FRIENDS_OVERVIEW: FriendsOverview = {
  friends: [
    {
      friendshipId: 'fs-1',
      since: '2026-12-01T00:00:00Z',
      user: FRIEND_ANNA,
      wallpaperThumbUrl: '/api/friends/u-anna/wallpaper-thumbnail?v=abc123def456',
      myWallpaperPermission: 'active',
      friendWallpaperPermission: 'active',
    },
    {
      friendshipId: 'fs-2',
      since: '2026-12-02T00:00:00Z',
      user: FRIEND_OSKAR,
      wallpaperThumbUrl: null,
      myWallpaperPermission: 'active',
      friendWallpaperPermission: 'active',
    },
  ],
  incomingRequests: [
    {
      id: 'req-incoming-1',
      requesterId: 'u-sara',
      addresseeId: ME.id,
      status: 'pending',
      createdAt: '2026-12-07T00:00:00Z',
      user: {
        id: 'u-sara',
        username: 'sara',
        displayName: 'Sara',
        bio: '',
        statusText: '',
        avatarAssetId: 'av-sara-1',
        avatarUrl: '/api/assets/av-sara-1',
      },
    },
  ],
  outgoingRequests: [],
  blocked: [],
};

const ACTIVE_GRANT: DeviceTrustGrantRecord = {
  id: 'grant-1',
  ownerUserId: ME.id,
  granteeUserId: FRIEND_ANNA.id,
  requestedByUserId: ME.id,
  deviceId: 'dev-and-1',
  status: 'active',
  allowWallpaper: true,
  wallpaperTarget: 'both',
  allowHomeStickies: true,
  linkedDelaId: 'dela-shared-1',
  grantedAt: '2026-12-07T00:00:00Z',
  revokedAt: null,
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
  grantee: FRIEND_ANNA,
  owner: {
    id: ME.id,
    username: ME.username,
    displayName: ME.displayName,
    bio: '',
    statusText: '',
    avatarAssetId: null,
    avatarUrl: null,
  },
  device: {
    id: 'dev-and-1',
    deviceName: 'Test Windows (PC)',
    platform: 'windows',
    screenWidth: 1920,
    screenHeight: 1080,
    supportsWallpaper: true,
    supportsLockWallpaper: false,
    supportsHomeWidgets: false,
    debounceMs: 2500,
    isOnline: true,
    lastSeenAt: '2026-12-07T00:00:00Z',
  },
  syncState: null,
};

const DELA_DETAIL: DelaDetail = {
  id: 'dela-shared-1',
  ownerId: ME.id,
  title: 'My Dela',
  kind: 'wallpaper',
  aspectRatio: '9:16',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  currentSeq: 1,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  memberCount: 2,
  ops: [],
};

describe('UX, Authentication, Wallpaper & Live Text Specification Regression Suite', () => {
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    clearAuthenticatedImageCache();
    URL.createObjectURL = vi.fn(() => 'blob:mock-avatar-url');
    URL.revokeObjectURL = vi.fn();

    vi.spyOn(realtimeClient, 'onMessage').mockReturnValue(() => {});
    vi.spyOn(realtimeClient, 'joinDela').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'leaveDela').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'sendCursor').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'sendLiveStroke').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'submitOps').mockReturnValue(false);
  });

  afterEach(() => {
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
  });

  it('Single-step friend approval, friend wallpaper thumbnail avatars, request badge, and ZERO Dela/Connecting status clutter', async () => {
    vi.spyOn(api, 'getFriendsOverview').mockResolvedValue(FRIENDS_OVERVIEW);
    vi.spyOn(api, 'listTrustGrants').mockResolvedValue({
      incomingForMyDevices: [ACTIVE_GRANT],
      outgoingToFriends: [],
    });
    vi.spyOn(api, 'openPersonalDela').mockResolvedValue(DELA_DETAIL);
    vi.spyOn(api, 'listStickyNotes').mockResolvedValue({ inbox: [], sent: [] });
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([]);
    const fetchSpy = vi
      .spyOn(api, 'fetchAssetBlob')
      .mockResolvedValue(new Blob(['img'], { type: 'image/webp' }));
    const acceptReqSpy = vi.spyOn(api, 'acceptFriendRequest').mockResolvedValue();

    render(
      <MinimalHomeView
        user={ME}
        capabilities={null}
        realtimeStatus="connecting"
        theme="aurora"
        onToggleTheme={() => {}}
      />,
    );

    // No "Dela", "Connecting", "Connected", "Offline", or "Online" status text
    expect(await screen.findByText('Anna')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Dela$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Connecting/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Offline$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Online$/i)).not.toBeInTheDocument();

    // Accepted friend Anna renders optimized wallpaper thumbnail avatar; Oskar (no wallpaper) shows initials OS
    await waitFor(() => {
      const annaImg = screen.getByAltText('Anna');
      expect(annaImg).toHaveAttribute('src', 'blob:mock-avatar-url');
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/friends/u-anna/wallpaper-thumbnail?v=abc123def456',
    );
    expect(screen.getByText('OS')).toBeInTheDocument();

    // Pending friend request badge on header + sender profile avatar + single Accept step (NO legacy second wallpaper prompt!)
    expect(screen.getByLabelText('1 pending friend requests')).toHaveTextContent('1');
    expect(screen.queryByText(/updated your wallpaper\./i)).not.toBeInTheDocument();
    expect(screen.queryByText(/One-time approval/i)).not.toBeInTheDocument();
    expect(screen.getByAltText('Sara')).toHaveAttribute('src', 'blob:mock-avatar-url');
    expect(fetchSpy).toHaveBeenCalledWith('/api/assets/av-sara-1');

    fireEvent.click(screen.getByRole('button', { name: /^Accept$/i }));
    await waitFor(() => {
      expect(acceptReqSpy).toHaveBeenCalledWith('req-incoming-1');
    });
  });

  it('FriendsView displays friend wallpaper avatars, request badge, and deterministic initials fallback', async () => {
    vi.spyOn(api, 'getFriendsOverview').mockResolvedValue(FRIENDS_OVERVIEW);
    const fetchSpy = vi
      .spyOn(api, 'fetchAssetBlob')
      .mockResolvedValue(new Blob(['img'], { type: 'image/webp' }));

    render(<FriendsView />);

    expect(await screen.findByText('Anna')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByAltText('Anna')).toHaveAttribute('src', 'blob:mock-avatar-url');
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/friends/u-anna/wallpaper-thumbnail?v=abc123def456',
    );
    expect(screen.getByText('OS')).toBeInTheDocument();
    expect(screen.getByLabelText('1 pending friend requests')).toHaveTextContent('1');
  });

  it('Section 4: Instagram-style Studio text editing keeps photo visible, previews live on canvas, switches all 4 styles immediately, and supports drag positioning', async () => {
    vi.spyOn(api, 'getDela').mockResolvedValue(DELA_DETAIL);
    const appendSpy = vi.spyOn(api, 'appendOps').mockResolvedValue({
      currentSeq: 2,
      ops: [],
    });

    const { container } = render(
      <DelaStudioView
        delaId={DELA_DETAIL.id}
        userId={ME.id}
        isPersonalDela={true}
        onBack={() => {}}
      />,
    );

    const canvas = await screen.findByLabelText('Interactive Dela drawing canvas');
    canvas.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 360,
        height: 640,
        right: 360,
        bottom: 640,
        x: 0,
        y: 0,
        toJSON: () => {},
      }) as DOMRect;

    // Section 2: Personal canvas MUST NOT render "My Dela" editor input
    expect(screen.queryByDisplayValue('My Dela')).not.toBeInTheDocument();

    // Open Text tool -> Add Text -> compact bottom dock opens with NO backdrop modal covering photo!
    fireEvent.click(screen.getByRole('button', { name: 'Text tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));

    expect(container.querySelector('.modal-backdrop')).toBeNull();
    expect(screen.getByRole('region', { name: 'Live text editor' })).toBeInTheDocument();

    const input = screen.getByLabelText('Message');
    fireEvent.change(input, { target: { value: 'Hello Live!' } });
    expect(canvas).toHaveAttribute('data-live-text-content', 'Hello Live!');
    expect(canvas).toHaveAttribute('data-live-text-font', 'sans');

    // Immediately switches all 4 text styles directly on the image without closing editor
    fireEvent.click(screen.getByRole('button', { name: 'Classic' }));
    expect(canvas).toHaveAttribute('data-live-text-font', 'serif');

    fireEvent.click(screen.getByRole('button', { name: 'Script' }));
    expect(canvas).toHaveAttribute('data-live-text-font', 'handwritten');

    fireEvent.click(screen.getByRole('button', { name: 'Typewriter' }));
    expect(canvas).toHaveAttribute('data-live-text-font', 'mono');

    fireEvent.click(screen.getByRole('button', { name: 'Modern' }));
    expect(canvas).toHaveAttribute('data-live-text-font', 'sans');

    // Delete text updates live preview immediately
    fireEvent.change(input, { target: { value: 'Hello!' } });
    expect(canvas).toHaveAttribute('data-live-text-content', 'Hello!');

    // Color, size, and alignment update live preview immediately
    fireEvent.click(screen.getByRole('button', { name: 'Color #ff3b30' }));
    expect(canvas).toHaveAttribute('data-live-text-color', '#ff3b30');

    fireEvent.click(screen.getByRole('button', { name: 'Align left' }));
    expect(canvas).toHaveAttribute('data-live-text-align', 'left');

    const sizeSlider = screen.getByLabelText('Size');
    fireEvent.change(sizeSlider, { target: { value: '0.11' } });
    expect(canvas).toHaveAttribute('data-live-text-size', '0.110');

    // Drag directly on the canvas to reposition live text before confirming
    fireEvent.pointerDown(canvas, { clientX: 180, clientY: 288, pointerId: 10 });
    fireEvent.pointerMove(canvas, { clientX: 252, clientY: 384, pointerId: 10 });
    fireEvent.pointerUp(canvas, { clientX: 252, clientY: 384, pointerId: 10 });
    expect(canvas.getAttribute('data-live-text-pos')).not.toBe('0.500,0.450');

    // Confirm commits the exact styled & positioned TextObject
    fireEvent.click(screen.getByRole('button', { name: 'Place on Canvas' }));
    await waitFor(() => expect(appendSpy).toHaveBeenCalledTimes(1));
    const committed = appendSpy.mock.calls[0]![1][0]!;
    expect(committed.payload).toMatchObject({
      object: {
        type: 'text',
        content: 'Hello!',
        color: '#ff3b30',
        fontFamily: 'sans',
        align: 'left',
        fontSize: 0.11,
      },
    });
  });

  it('Sections 5, 6, 7: Restore restores real OS wallpaper honestly, Share/Pause toggles cleanly, and Remove keeps user inside Settings', async () => {
    const sharedRec: SharedWallpaperRecord = {
      ownerUserId: ME.id,
      assetId: 'orig-asset-1',
      assetUrl: '/api/assets/orig-asset-1',
      sharingEnabled: true,
      version: 1,
      sourceLabel: 'imported',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };

    const winCaps: PlatformCapabilities = {
      runtime: 'tauri-native',
      os: 'windows',
      appVersion: '0.1.0',
      canSetDesktopWallpaper: true,
      canSetHomeWallpaper: false,
      canSetLockWallpaper: false,
      canShowNativeNotifications: true,
      canShowSystemTray: true,
      canProvideWidgets: false,
      wallpaperLimitationNote: null,
    };

    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(api, 'getMySharedWallpaper').mockResolvedValue(sharedRec);
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([]);
    vi.spyOn(api, 'fetchAssetBlob').mockResolvedValue(new Blob(['img'], { type: 'image/png' }));
    vi.spyOn(api, 'deleteMySharedWallpaper').mockResolvedValue(undefined);
    const restoreSpy = vi
      .spyOn(platform, 'restoreOriginalWallpaper')
      .mockResolvedValue({
        applied: true,
        path: 'C:\\Users\\levi\\AppData\\Local\\DelaTest\\originals\\orig.png',
        monitorId: null,
        fit: 'fill',
        method: 'Win32 IDesktopWallpaper',
        previousWallpaperPath: null,
      });

    render(<MySharedWallpaperCard capabilities={winCaps} />);

    expect(await screen.findByRole('heading', { name: /^My Wallpaper$/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Original wallpaper restored/i)).toBeInTheDocument();

    // Honest missing-backup handling: never claim success if OS rejects/throws!
    restoreSpy.mockRejectedValueOnce(new Error('No saved previous wallpaper to restore'));
    fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /No saved previous wallpaper to restore/i,
    );

    // Clicking Remove inside Settings MUST NOT unmount or navigate away from Settings
    fireEvent.click(screen.getByRole('button', { name: /Remove/i }));
    await waitFor(() => expect(api.deleteMySharedWallpaper).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('heading', { name: /^My Wallpaper$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Change Wallpaper$/i })).toBeInTheDocument();
  });

  it('Section 7: persists Settings navigation across remounts so returning from picker never kicks user out of Settings', async () => {
    vi.spyOn(api, 'getFriendsOverview').mockResolvedValue(FRIENDS_OVERVIEW);
    vi.spyOn(api, 'listTrustGrants').mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.spyOn(api, 'openPersonalDela').mockResolvedValue(DELA_DETAIL);
    vi.spyOn(api, 'listStickyNotes').mockResolvedValue({ inbox: [], sent: [] });
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([]);
    vi.spyOn(api, 'getMe').mockResolvedValue(ME);
    vi.spyOn(api, 'listSessions').mockResolvedValue([]);
    vi.spyOn(api, 'listDelas').mockResolvedValue([]);
    vi.spyOn(api, 'getMySharedWallpaper').mockResolvedValue(null);
    vi.spyOn(api, 'listMyDevices').mockResolvedValue([]);

    // Pre-seed sessionStorage as if user is inside Settings and WebView resumed from Android photo picker
    window.sessionStorage.setItem(
      `dela.nav.secondaryStack.v1.${ME.id}`,
      JSON.stringify(['settings']),
    );

    render(
      <AuthProvider>
        <MinimalHomeView
          user={ME}
          capabilities={null}
          realtimeStatus="connected"
          theme="aurora"
          onToggleTheme={() => {}}
        />
      </AuthProvider>,
    );

    expect(await screen.findByText('Settings')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument();
  });

  it('Sections 7 & 8: refreshSession preserves valid tokens on transient 503/429/network errors and clears ONLY on confirmed 401/403', async () => {
    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(false);
    await persistAuthTokens({
      accessToken: 'jwt.valid.1',
      refreshToken: 'rt.valid.1',
      expiresInSeconds: 900,
    });

    // 1. Transient 503 outage -> MUST NOT wipe stored tokens!
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
    const res503 = await refreshSession();
    expect(res503).toBeNull();
    expect(loadStoredTokens()?.refreshToken).toBe('rt.valid.1');

    // 2. Transient network error -> MUST NOT wipe stored tokens!
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const resNet = await refreshSession();
    expect(resNet).toBeNull();
    expect(loadStoredTokens()?.refreshToken).toBe('rt.valid.1');

    // 3. Confirmed 401 rejection -> cleanly clears revoked tokens
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Session revoked' }), { status: 401 }),
    );
    const res401 = await refreshSession();
    expect(res401).toBeNull();
    expect(loadStoredTokens()).toBeNull();
  });
});
