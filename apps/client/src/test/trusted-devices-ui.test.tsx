import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeviceRecord,
  FriendsOverview,
  FriendWallpaperPermissionStatus,
  DelaSummary,
} from '@dela/shared';
import { TrustedDevicesSection } from '../components/views/TrustedDevicesSection.js';
import { api } from '../lib/api.js';

const mockDevice: DeviceRecord = {
  id: 'dev-pixel-8-bob',
  userId: 'user-bob',
  deviceName: 'Bob Pixel 8',
  platform: 'android',
  osVersion: 'Android 15',
  screenWidth: 1080,
  screenHeight: 2400,
  pushProvider: 'lan_ws',
  hasPushToken: false,
  supportsWallpaper: true,
  supportsLockWallpaper: true,
  supportsHomeWidgets: true,
  debounceMs: 2500,
  lastSeenAt: '2026-12-02T12:00:00.000Z',
  createdAt: '2026-12-02T12:00:00.000Z',
  revokedAt: null,
};

const mockDelas: DelaSummary[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    ownerId: 'user-bob',
    title: 'Shared Phone Canvas',
    kind: 'blank',
    wallpaperTarget: 'both',
    backgroundAssetId: null,
    backgroundUrl: null,
    backgroundCrop: null,
    aspectRatio: '9:16',
    currentSeq: 2,
    role: 'owner',
    canChangeWallpaper: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
  },
];

describe('TrustedDevicesSection — Unified Friend Wallpaper Permissions UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows active mutual friend permissions with zero legacy pending approval prompts, and lets owner pause, revoke, re-allow, or remove friend', async () => {
    let currentPerm: FriendWallpaperPermissionStatus = 'active';
    let removed = false;

    const buildFriends = (): FriendsOverview => ({
      friends: removed
        ? []
        : [
            {
              friendshipId: 'f-1',
              since: '2026-12-01T10:00:00.000Z',
              user: {
                id: 'user-alice',
                username: 'alice',
                displayName: 'Alice',
                bio: '',
                statusText: '',
                avatarAssetId: null,
                avatarUrl: null,
              },
              wallpaperThumbUrl: null,
              myWallpaperPermission: currentPerm,
              friendWallpaperPermission: 'active',
            },
          ],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });

    vi.spyOn(api, 'listMyDevices').mockResolvedValue([mockDevice]);
    vi.spyOn(api, 'getFriendsOverview').mockImplementation(async () => buildFriends());
    vi.spyOn(api, 'listTrustGrants').mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    const updatePermSpy = vi
      .spyOn(api, 'updateFriendWallpaperPermission')
      .mockImplementation(async (_friendId, status) => {
        currentPerm = status;
        return {
          ok: true,
          friendUserId: 'user-alice',
          status,
          clearedPendingCount: status === 'active' ? 0 : 1,
          grants: [],
        };
      });
    const removeFriendSpy = vi
      .spyOn(api, 'removeFriend')
      .mockImplementation(async () => {
        removed = true;
      });

    render(<TrustedDevicesSection capabilities={null} delas={mockDelas} />);

    // Zero legacy pending-approval UI
    expect(await screen.findByText(/Friend Wallpaper Permissions \(1\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Pending Requests/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Request Access/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Bob Pixel 8/i)).toBeInTheDocument();

    // Pause sharing (keeps friendship intact)
    fireEvent.click(screen.getByRole('button', { name: /^Pause$/i }));
    await waitFor(() =>
      expect(updatePermSpy).toHaveBeenCalledWith('user-alice', 'paused'),
    );
    expect(await screen.findByText(/still friends; queued updates cleared/i)).toBeInTheDocument();

    // Revoke sharing (keeps friendship intact)
    fireEvent.click(screen.getByRole('button', { name: /^Revoke$/i }));
    await waitFor(() =>
      expect(updatePermSpy).toHaveBeenCalledWith('user-alice', 'revoked'),
    );
    expect(await screen.findByRole('button', { name: /^Allow$/i })).toBeInTheDocument();

    // Re-allow sharing
    fireEvent.click(screen.getByRole('button', { name: /^Allow$/i }));
    await waitFor(() =>
      expect(updatePermSpy).toHaveBeenCalledWith('user-alice', 'active'),
    );

    // Distinct Remove Friend action ends the friendship
    fireEvent.click(screen.getByRole('button', { name: /Remove Friend/i }));
    await waitFor(() => expect(removeFriendSpy).toHaveBeenCalledWith('user-alice'));
    expect(
      await screen.findByText(/Add friends to start sharing wallpapers automatically/i),
    ).toBeInTheDocument();
  });
});
