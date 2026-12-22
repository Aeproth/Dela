import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FriendsOverview,
  PaneDetail,
  PublicUserProfile,
  UserProfile,
} from '@pane/shared';
import { UserAvatar } from '../components/common/UserAvatar.js';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { FriendsView } from '../components/views/FriendsView.js';
import { MinimalHomeView } from '../components/views/MinimalHomeView.js';
import { api } from '../lib/api.js';
import { computeStudioKeyboardState } from '../lib/keyboard-viewport.js';
import { realtimeClient } from '../lib/realtime.js';
import { clearAuthenticatedImageCache } from '../lib/use-auth-image.js';

const ME: UserProfile = {
  id: 'u-me',
  username: 'erik',
  email: 'erik@pane.test',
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
  displayName: 'Anna Lind',
  bio: '',
  statusText: '',
  avatarAssetId: 'av-anna',
  avatarUrl: '/api/assets/av-anna',
};

const FRIEND_NO_WALL: PublicUserProfile = {
  id: 'u-oskar',
  username: 'oskar',
  displayName: 'Oskar Berg',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const INCOMING_SARA: PublicUserProfile = {
  id: 'u-sara',
  username: 'sara_k',
  displayName: 'Sara Karlsson',
  bio: '',
  statusText: '',
  avatarAssetId: 'av-sara',
  avatarUrl: '/api/assets/av-sara',
};

function makeFriendsOverview(overrides?: Partial<FriendsOverview>): FriendsOverview {
  return {
    friends: [
      {
        friendshipId: 'fs-anna',
        since: '2026-12-01T00:00:00Z',
        user: FRIEND_ANNA,
        wallpaperThumbUrl: '/api/friends/u-anna/wallpaper-thumbnail?v=aaaa1111bbbb',
        wallpaperUpdatedAt: '2026-12-08T10:00:00Z',
        myWallpaperPermission: 'active',
        friendWallpaperPermission: 'active',
      },
      {
        friendshipId: 'fs-oskar',
        since: '2026-12-02T00:00:00Z',
        user: FRIEND_NO_WALL,
        wallpaperThumbUrl: null,
        wallpaperUpdatedAt: null,
        myWallpaperPermission: 'paused',
        friendWallpaperPermission: 'active',
      },
    ],
    incomingRequests: [
      {
        id: 'req-sara-1',
        requesterId: INCOMING_SARA.id,
        addresseeId: ME.id,
        status: 'pending',
        createdAt: '2026-12-08T11:00:00Z',
        user: INCOMING_SARA,
      },
    ],
    outgoingRequests: [],
    blocked: [],
    ...overrides,
  };
}

const STUDIO_PANE: PaneDetail = {
  id: 'pane-kbd-1',
  ownerId: ME.id,
  title: 'Anna',
  kind: 'wallpaper',
  aspectRatio: '9:16',
  wallpaperTarget: 'both',
  backgroundAssetId: 'bg-photo-1',
  backgroundUrl: '/api/assets/bg-photo-1',
  backgroundCrop: null,
  currentSeq: 1,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-08T00:00:00Z',
  updatedAt: '2026-12-08T00:00:00Z',
  memberCount: 2,
  ops: [],
};

describe('Friend Wallpaper Avatars, Request Badges, Pause/Revoke Controls & Keyboard-Safe Studio Text Editor', () => {
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearAuthenticatedImageCache();
    window.sessionStorage.clear();
    localStorage.clear();

    URL.createObjectURL = vi.fn(() => `blob:pane-test-${Math.random().toString(36).slice(2)}`);
    URL.revokeObjectURL = vi.fn();

    vi.spyOn(realtimeClient, 'onMessage').mockReturnValue(() => {});
    vi.spyOn(realtimeClient, 'joinPane').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'leavePane').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'sendCursor').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'sendLiveStroke').mockReturnValue(false);
    vi.spyOn(realtimeClient, 'submitOps').mockReturnValue(false);

    vi.spyOn(api, 'fetchAssetBlob').mockImplementation(async (url: string) => {
      if (url.includes('broken-thumb')) {
        throw new Error('404 Not Found');
      }
      return new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' });
    });
  });

  afterEach(() => {
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    vi.restoreAllMocks();
  });

  it('computes accurate Studio keyboard viewport state across Android native IME insets and visualViewport changes', () => {
    // 1. Resting state (keyboard closed)
    expect(
      computeStudioKeyboardState({
        innerHeight: 860,
        visualViewportHeight: 860,
        nativeImeVisible: false,
        nativeImeHeightPx: 0,
      }),
    ).toEqual({
      keyboardOpen: false,
      effectiveHeightPx: null,
    });

    // 2. Android native IME event fires after adjustResize/insets already shrank window height
    // -> keyboardOpen=true WITHOUT double-shrinking effectiveHeightPx!
    expect(
      computeStudioKeyboardState({
        innerHeight: 510,
        visualViewportHeight: 510,
        nativeImeVisible: true,
        nativeImeHeightPx: 320,
      }),
    ).toEqual({
      keyboardOpen: true,
      effectiveHeightPx: null,
    });

    // 3. visualViewport shrank below innerHeight (Windows touch keyboard or WebView overlay)
    // -> keyboardOpen=true AND effectiveHeightPx pinned to visible viewport height!
    expect(
      computeStudioKeyboardState({
        innerHeight: 860,
        visualViewportHeight: 520,
        nativeImeVisible: false,
        nativeImeHeightPx: 0,
      }),
    ).toEqual({
      keyboardOpen: true,
      effectiveHeightPx: 520,
    });
  });

  it('keeps Studio text editor formatting controls + live preview visible while keyboard opens/closes and preserves font, color, size & dragged position', async () => {
    vi.spyOn(api, 'getPane').mockResolvedValue(STUDIO_PANE);
    vi.spyOn(api, 'appendOps').mockResolvedValue({ ops: [], currentSeq: 2 });
    vi.spyOn(api, 'getFriendsOverview').mockResolvedValue(makeFriendsOverview());
    vi.spyOn(api, 'listTrustGrants').mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.spyOn(api, 'getFriendSharedWallpaper').mockResolvedValue({
      ownerUserId: FRIEND_ANNA.id,
      sharingEnabled: false,
      sharedWallpaper: null,
    });
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([]);

    const { container } = render(
      <PaneStudioView
        paneId={STUDIO_PANE.id}
        userId={ME.id}
        isPersonalPane={true}
        onBack={vi.fn()}
      />,
    );

    const canvas = await screen.findByLabelText('Interactive Pane drawing canvas');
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

    // Open Text tool -> Add text
    fireEvent.click(screen.getByRole('button', { name: 'Text tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));

    // Verify compact non-clipped placeholder ("Type text…") & enterKeyHint="done"
    const input = await screen.findByLabelText('Message');
    expect(input).toHaveAttribute('placeholder', 'Type text…');
    expect(input).toHaveAttribute('enterkeyhint', 'done');

    // Type text and choose Script font + Red color + Left alignment + Size 0.12
    fireEvent.change(input, { target: { value: 'Hello OnePlus!' } });
    const scriptBtn = screen.getByRole('button', { name: 'Script' });
    // Tapping formatting buttons calls preventDefault on mousedown so the soft keyboard stays open
    expect(fireEvent.mouseDown(scriptBtn)).toBe(false);
    fireEvent.click(scriptBtn);

    const redSwatch = screen.getByRole('button', { name: 'Color #ff3b30' });
    fireEvent.click(redSwatch);
    fireEvent.click(screen.getByRole('button', { name: 'Align left' }));
    const sizeSlider = screen.getByLabelText('Size') as HTMLInputElement;
    fireEvent.change(sizeSlider, { target: { value: '0.12' } });

    // Drag directly on the canvas to reposition live text before keyboard toggles
    fireEvent.pointerDown(canvas, { clientX: 180, clientY: 288, pointerId: 21 });
    fireEvent.pointerMove(canvas, { clientX: 252, clientY: 384, pointerId: 21 });
    fireEvent.pointerUp(canvas, { clientX: 252, clientY: 384, pointerId: 21 });
    const draggedPos = canvas.getAttribute('data-live-text-pos');
    expect(draggedPos).toBeTruthy();
    expect(draggedPos).not.toBe('0.500,0.450');

    // Simulate Android soft keyboard opening via native pane:ime event!
    act(() => {
      window.dispatchEvent(
        new CustomEvent('pane:ime', { detail: { visible: true, heightPx: 340 } }),
      );
    });

    // Root enters keyboard-open compact mode; ALL controls AND live canvas preview stay visible!
    const rootEl = container.querySelector('.studio-root');
    const textDock = screen.getByRole('region', { name: 'Live text editor' });
    expect(rootEl).toHaveAttribute('data-keyboard-open', 'true');
    expect(textDock).toHaveClass('studio-text-dock--compact');
    expect(textDock).toHaveAttribute('data-keyboard-open', 'true');
    expect(screen.getByLabelText('Message')).toHaveValue('Hello OnePlus!');
    expect(screen.getByRole('button', { name: 'Modern' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Classic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Script' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Typewriter' })).toBeInTheDocument();
    expect(screen.getByLabelText('Size')).toHaveValue('0.12');
    expect(screen.getByRole('button', { name: 'Place on Canvas' })).toBeInTheDocument();
    expect(canvas).toHaveAttribute('data-live-text-content', 'Hello OnePlus!');
    expect(canvas).toHaveAttribute('data-live-text-font', 'handwritten');
    expect(canvas).toHaveAttribute('data-live-text-color', '#ff3b30');
    expect(canvas).toHaveAttribute('data-live-text-align', 'left');
    expect(canvas).toHaveAttribute('data-live-text-size', '0.120');
    expect(canvas).toHaveAttribute('data-live-text-pos', draggedPos);

    // Simulate keyboard closing -> font, color, size, alignment & dragged position MUST be 100% preserved!
    act(() => {
      window.dispatchEvent(
        new CustomEvent('pane:ime', { detail: { visible: false, heightPx: 0 } }),
      );
    });

    expect(rootEl).toHaveAttribute('data-keyboard-open', 'false');
    expect(screen.getByRole('button', { name: 'Script' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Color #ff3b30' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByLabelText('Size')).toHaveValue('0.12');
    expect(canvas).toHaveAttribute('data-live-text-font', 'handwritten');
    expect(canvas).toHaveAttribute('data-live-text-color', '#ff3b30');
    expect(canvas).toHaveAttribute('data-live-text-align', 'left');
    expect(canvas).toHaveAttribute('data-live-text-size', '0.120');
    expect(canvas).toHaveAttribute('data-live-text-pos', draggedPos);
  });

  it('gracefully falls back to deterministic initials in UserAvatar when wallpaper thumbnail is missing, fails HTTP fetch, or fails <img> decode', async () => {
    // 1. Broken/404 thumbnail URL -> falls back to initials "AL" without rendering broken <img>
    const { rerender } = render(
      <UserAvatar
        user={FRIEND_ANNA}
        imageUrl="/api/friends/u-anna/wallpaper-thumbnail?v=broken-thumb"
        size={48}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText('AL')).toBeInTheDocument();
    });
    expect(document.querySelector('img')).toBeNull();

    // 2. Valid thumbnail URL renders <img>; if <img> fires onError, immediately falls back to initials
    rerender(
      <UserAvatar
        user={FRIEND_ANNA}
        imageUrl="/api/friends/u-anna/wallpaper-thumbnail?v=valid1234"
        size={48}
      />,
    );
    const img = await waitFor(() => {
      const el = document.querySelector('img');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.error(img);
    await waitFor(() => {
      expect(screen.getByText('AL')).toBeInTheDocument();
    });
  });

  it('renders friend wallpaper avatars with live WS refresh, incoming request badge, and distinct Pause/Revoke/Remove controls', async () => {
    const wsListeners = new Set<(msg: unknown) => void>();
    vi.spyOn(realtimeClient, 'onMessage').mockImplementation((listener) => {
      wsListeners.add(listener as (msg: unknown) => void);
      return () => {
        wsListeners.delete(listener as (msg: unknown) => void);
      };
    });

    let currentOverview = makeFriendsOverview();
    vi.spyOn(api, 'getFriendsOverview').mockImplementation(async () => currentOverview);
    vi.spyOn(api, 'listTrustGrants').mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.spyOn(api, 'openPersonalPane').mockResolvedValue(STUDIO_PANE);
    vi.spyOn(api, 'listStickyNotes').mockResolvedValue({ inbox: [], sent: [] });
    vi.spyOn(api, 'listActiveTemporaryWallpapers').mockResolvedValue([]);

    const acceptSpy = vi.spyOn(api, 'acceptFriendRequest').mockImplementation(async () => {
      currentOverview = makeFriendsOverview({
        incomingRequests: [],
        friends: [
          ...currentOverview.friends,
          {
            friendshipId: 'req-sara-1',
            since: '2026-12-08T12:00:00Z',
            user: INCOMING_SARA,
            wallpaperThumbUrl: null,
            myWallpaperPermission: 'active',
            friendWallpaperPermission: 'active',
          },
        ],
      });
    });

    // 1. MinimalHomeView: shows red friend-request badge "1", renders Anna's wallpaper thumbnail,
    //    Oskar's initials fallback, and incoming Sara request with profile image & Accept/Decline
    const { unmount } = render(
      <MinimalHomeView
        user={ME}
        capabilities={null}
        realtimeStatus="connected"
        theme="aurora"
        onToggleTheme={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Anna Lind')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('1 pending friend requests')).toHaveTextContent('1');
    expect(screen.getByText('Sara Karlsson')).toBeInTheDocument();
    expect(screen.getByText('@sara_k')).toBeInTheDocument();
    expect(screen.getByText('OB')).toBeInTheDocument(); // Oskar initials fallback

    // Verify Anna's circular wallpaper thumbnail was fetched
    await waitFor(() => {
      expect(api.fetchAssetBlob).toHaveBeenCalledWith(
        '/api/friends/u-anna/wallpaper-thumbnail?v=aaaa1111bbbb',
      );
    });

    // Simulate live WS shared_wallpaper_updated -> automatically fetches new cache-busted thumbnail!
    currentOverview = makeFriendsOverview({
      friends: [
        {
          ...currentOverview.friends[0]!,
          wallpaperThumbUrl: '/api/friends/u-anna/wallpaper-thumbnail?v=ffff9999eeee',
        },
        currentOverview.friends[1]!,
      ],
    });
    act(() => {
      for (const listener of wsListeners) {
        listener({
          type: 'shared_wallpaper_updated',
          ownerUserId: FRIEND_ANNA.id,
          sharingEnabled: true,
          version: 2,
          assetId: 'asset-wall-2',
        });
      }
    });
    await waitFor(() => {
      expect(api.fetchAssetBlob).toHaveBeenCalledWith(
        '/api/friends/u-anna/wallpaper-thumbnail?v=ffff9999eeee',
      );
    });

    // Accept Sara's friend request -> badge disappears and Sara appears in friend list immediately!
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(acceptSpy).toHaveBeenCalledWith('req-sara-1');
      expect(screen.queryByLabelText(/pending friend requests/i)).not.toBeInTheDocument();
    });
    unmount();

    // 2. FriendsView: distinct Pause Sharing, Revoke, and Remove Friend controls
    const permSpy = vi
      .spyOn(api, 'updateFriendWallpaperPermission')
      .mockResolvedValue({
        ok: true,
        friendUserId: FRIEND_ANNA.id,
        status: 'paused',
        clearedPendingCount: 0,
        grants: [],
      });
    const removeSpy = vi.spyOn(api, 'removeFriend').mockResolvedValue();

    render(<FriendsView />);

    await waitFor(() => {
      expect(screen.getByText('Anna Lind')).toBeInTheDocument();
    });

    const pauseBtn = screen.getByRole('button', {
      name: 'Pause wallpaper sharing for anna',
    });
    const revokeBtn = screen.getByRole('button', {
      name: 'Revoke wallpaper sharing for anna',
    });
    const removeBtn = screen.getByRole('button', {
      name: 'Remove friend anna',
    });
    expect(pauseBtn).toBeInTheDocument();
    expect(revokeBtn).toBeInTheDocument();
    expect(removeBtn).toBeInTheDocument();

    fireEvent.click(pauseBtn);
    await waitFor(() => {
      expect(permSpy).toHaveBeenCalledWith(FRIEND_ANNA.id, 'paused');
    });

    fireEvent.click(revokeBtn);
    await waitFor(() => {
      expect(permSpy).toHaveBeenCalledWith(FRIEND_ANNA.id, 'revoked');
    });

    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith(FRIEND_ANNA.id);
    });
  });
});
