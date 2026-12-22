import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeviceTrustGrantRecord,
  FriendsOverview,
  PaneDetail,
  PublicUserProfile,
  SendPaneResult,
  UserProfile,
} from '@pane/shared';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { MinimalHomeView } from '../components/views/MinimalHomeView.js';
import { api } from '../lib/api.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {},
  api: {
    getFriendsOverview: vi.fn(),
    listTrustGrants: vi.fn(),
    openPersonalPane: vi.fn(),
    openFriendPane: vi.fn(),
    getPane: vi.fn(),
    listPaneMembers: vi.fn(),
    appendOps: vi.fn(),
    sendPane: vi.fn(),
    searchUsers: vi.fn(),
    sendFriendRequest: vi.fn(),
    acceptFriendRequest: vi.fn(),
    declineFriendRequest: vi.fn(),
    revokeTrustGrant: vi.fn(),
    fetchAssetBlob: vi.fn(),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: () => null,
  useAuthenticatedImageState: () => ({ url: null, loading: false, failed: false }),
}));

const ME: UserProfile = {
  id: 'u-me',
  username: 'levi',
  email: 'levi@pane.local',
  displayName: 'Levi',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const FRIEND_MAYA: PublicUserProfile = {
  id: 'u-maya',
  username: 'maya',
  displayName: 'Maya',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const FRIEND_ALEX: PublicUserProfile = {
  id: 'u-alex',
  username: 'alex',
  displayName: 'Alex',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const PERSONAL_PANE: PaneDetail = {
  id: 'pane-personal',
  ownerId: 'u-me',
  title: 'My Pane',
  kind: 'wallpaper',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 0,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ops: [],
};

const SHARED_PANE: PaneDetail = {
  id: 'pane-maya',
  ownerId: 'u-me',
  title: 'Maya',
  kind: 'wallpaper',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 2,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ops: [],
};

const ACTIVE_GRANT: DeviceTrustGrantRecord = {
  id: 'grant-active-1',
  ownerUserId: 'u-me',
  deviceId: 'dev-oneplus-9',
  granteeUserId: 'u-maya',
  requestedByUserId: 'u-me',
  status: 'active',
  allowWallpaper: true,
  wallpaperTarget: 'both',
  allowHomeStickies: true,
  linkedPaneId: 'pane-maya',
  grantedAt: '2026-12-04T00:00:00Z',
  revokedAt: null,
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  owner: ME,
  grantee: FRIEND_MAYA,
  device: {
    id: 'dev-oneplus-9',
    deviceName: 'OnePlus 9',
    platform: 'android',
    screenWidth: 1080,
    screenHeight: 2400,
    supportsWallpaper: true,
    supportsLockWallpaper: true,
    supportsHomeWidgets: true,
    debounceMs: 2500,
    lastSeenAt: '2026-12-04T00:00:00Z',
  },
  syncState: null,
};

function stubCanvas2D() {
  const ctxMock = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arcTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 50 })),
    drawImage: vi.fn(),
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

describe('MinimalHomeView & Manual Send Pane Studio UX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    stubCanvas2D();

    const overview: FriendsOverview = {
      friends: [
        { friendshipId: 'f-1', since: '2026-12-01T00:00:00Z', user: FRIEND_MAYA },
        { friendshipId: 'f-2', since: '2026-12-02T00:00:00Z', user: FRIEND_ALEX },
      ],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    };
    vi.mocked(api.getFriendsOverview).mockResolvedValue(overview);
    vi.mocked(api.listTrustGrants).mockResolvedValue({
      incomingForMyDevices: [ACTIVE_GRANT],
      outgoingToFriends: [],
    });
    vi.mocked(api.openPersonalPane).mockResolvedValue(PERSONAL_PANE);
    vi.mocked(api.openFriendPane).mockResolvedValue(SHARED_PANE);
    vi.mocked(api.getPane).mockImplementation(async (id) =>
      id === PERSONAL_PANE.id ? PERSONAL_PANE : SHARED_PANE,
    );
    vi.mocked(api.listPaneMembers).mockResolvedValue([]);
    vi.mocked(api.acceptFriendRequest).mockResolvedValue();
    vi.mocked(api.declineFriendRequest).mockResolvedValue();
    vi.mocked(api.searchUsers).mockResolvedValue([
      {
        id: 'u-nova',
        username: 'nova',
        displayName: 'Nova',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
        relationship: 'none',
        friendshipId: null,
      },
    ]);
    vi.mocked(api.sendFriendRequest).mockResolvedValue({
      friendshipId: 'f-new',
      status: 'pending',
    });
  });

  it('renders minimalist home with round canvas avatar, search bar, friend list, one-tap approval, and opens friend Studio', async () => {
    render(
      <MinimalHomeView
        user={ME}
        capabilities={null}
        realtimeStatus="connected"
        theme="light"
        onToggleTheme={() => {}}
      />,
    );

    // Top-left personal canvas avatar + search bar + friend list
    expect(screen.getByRole('button', { name: /Open my canvas/i })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /Search friends/i })).toBeInTheDocument();
    expect(await screen.findByText('@maya')).toBeInTheDocument();
    expect(screen.getByText('Alex')).toBeInTheDocument();

    // Section 8: No decorative "Pane" / "Connected" / "Connecting…" status clutter next to avatar
    expect(screen.queryByText(/^Connected$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Connecting/i)).not.toBeInTheDocument();

    // Single-step mutual approval: NO legacy second wallpaper approval prompt on home screen!
    expect(screen.queryByText(/updated your wallpaper\./i)).not.toBeInTheDocument();
    expect(screen.queryByText(/One-time approval/i)).not.toBeInTheDocument();

    // Filtering friends + searching new users in the single search bar
    const search = screen.getByRole('searchbox', { name: /Search friends/i });
    fireEvent.change(search, { target: { value: 'nova' } });
    expect(await screen.findByText('Nova')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }));
    await waitFor(() => {
      expect(api.sendFriendRequest).toHaveBeenCalledWith('u-nova');
    });

    // Clear search and tap Maya -> opens Studio directly with Skicka Pane button (no clutter title)
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(await screen.findByText('@maya'));
    await waitFor(() => {
      expect(api.openFriendPane).toHaveBeenCalledWith('u-maya');
    });
    expect(await screen.findByRole('button', { name: /Skicka Pane/i })).toBeInTheDocument();
  });

  it('opens user personal canvas when tapping top-left round avatar', async () => {
    render(
      <MinimalHomeView
        user={ME}
        capabilities={null}
        realtimeStatus="connected"
        theme="light"
        onToggleTheme={() => {}}
      />,
    );

    await screen.findByText('@maya');
    fireEvent.click(screen.getByRole('button', { name: /Open my canvas/i }));

    // Section 2: Personal profile canvas MUST NOT render the unnecessary "My Pane" naming input,
    // while keeping Send and photo/wallpaper controls clearly visible!
    expect(await screen.findByRole('button', { name: /Send to Friend/i })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('My Pane')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Pane title')).not.toBeInTheDocument();
    // Personal canvas must NOT show Skicka Pane button
    expect(screen.queryByRole('button', { name: /Skicka Pane/i })).not.toBeInTheDocument();
  });

  it('displays clear Send Pane delivery statuses (sent, queued_offline, revoked, error)', async () => {
    const responses: SendPaneResult[] = [
      {
        status: 'sent',
        paneId: SHARED_PANE.id,
        seq: 2,
        recipientUserId: FRIEND_MAYA.id,
        recipientDisplayName: 'Maya',
        deliveredLiveCount: 1,
        queuedOfflineCount: 0,
        requestedApprovalCount: 0,
        devices: [],
      },
      {
        status: 'queued_offline',
        paneId: SHARED_PANE.id,
        seq: 2,
        recipientUserId: FRIEND_MAYA.id,
        recipientDisplayName: 'Maya',
        deliveredLiveCount: 0,
        queuedOfflineCount: 1,
        requestedApprovalCount: 0,
        devices: [],
      },
      {
        status: 'revoked',
        paneId: SHARED_PANE.id,
        seq: 2,
        recipientUserId: FRIEND_MAYA.id,
        recipientDisplayName: 'Maya',
        deliveredLiveCount: 0,
        queuedOfflineCount: 0,
        requestedApprovalCount: 0,
        devices: [],
      },
    ];

    vi.mocked(api.sendPane)
      .mockResolvedValueOnce(responses[0]!)
      .mockResolvedValueOnce(responses[1]!)
      .mockResolvedValueOnce(responses[2]!)
      .mockRejectedValueOnce(new Error('Network unavailable'));

    render(
      <PaneStudioView
        paneId={SHARED_PANE.id}
        userId={ME.id}
        recipientFriend={FRIEND_MAYA}
        onBack={() => {}}
      />,
    );

    const sendBtn = await screen.findByRole('button', { name: /Skicka Pane/i });

    // 1. Sent live -> discreet green "Pane sent!" toast
    fireEvent.click(sendBtn);
    expect(await screen.findByText('Pane sent!')).toBeInTheDocument();

    // 2. Queued offline (server durably saved delivery for offline auto-apply) -> also shows "Pane sent!"
    fireEvent.click(sendBtn);
    expect(await screen.findByText('Pane sent!')).toBeInTheDocument();

    // 3. Revoked sharing permission (NOT accepted for delivery -> never shows "Pane sent!")
    fireEvent.click(sendBtn);
    expect(
      await screen.findByText(/Maya has revoked wallpaper updates/i),
    ).toBeInTheDocument();

    // 4. Error -> clear error message, never "Pane sent!"
    fireEvent.click(sendBtn);
    expect(await screen.findByText(/Network unavailable/i)).toBeInTheDocument();
  });
});
