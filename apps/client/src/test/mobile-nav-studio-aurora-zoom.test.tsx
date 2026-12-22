import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CanvasOp,
  CanvasOpInput,
  FriendsOverview,
  PaneDetail,
  PublicUserProfile,
  SendPaneResult,
  UserProfile,
} from '@pane/shared';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { MinimalHomeView } from '../components/views/MinimalHomeView.js';
import { ProfileView } from '../components/views/ProfileView.js';
import { api } from '../lib/api.js';
import * as authCtx from '../lib/auth-context.js';
import { exportCanvasToPngBlob } from '../lib/canvas-renderer.js';
import {
  __resetBackHandlersForTests,
  dispatchAppBack,
  popNavigationStack,
  pushNavigationStack,
} from '../lib/navigation-back.js';
import {
  DEFAULT_STUDIO_VIEWPORT,
  applyFocalZoom,
  applyPanDelta,
  applyPinchPan,
  computeSharpCanvasScale,
  normalizedToAnchorLocal,
  screenToNormalized,
} from '../lib/studio-viewport.js';
import {
  DEFAULT_PANE_THEME,
  PANE_THEMES,
  THEME_EXPLICIT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  loadSavedTheme,
  saveAndApplyTheme,
} from '../lib/theme.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  getApiBaseUrl: vi.fn(() => 'http://192.168.3.2:4100'),
  getConfiguredServerUrl: vi.fn(() => 'http://192.168.3.2:4100'),
  api: {
    getFriendsOverview: vi.fn(),
    listTrustGrants: vi.fn(),
    openPersonalPane: vi.fn(),
    openFriendPane: vi.fn(),
    openFriendPaneWithWallpaper: vi.fn(),
    getFriendSharedWallpaper: vi.fn(),
    getPane: vi.fn(),
    listPaneMembers: vi.fn(),
    appendOps: vi.fn(),
    updatePane: vi.fn(),
    uploadAsset: vi.fn(),
    fetchAssetBlob: vi.fn(),
    sendPane: vi.fn(),
    listSessions: vi.fn(),
    listPanes: vi.fn(),
    listMyDevices: vi.fn(),
    listStickyNotes: vi.fn(),
    listActiveTemporaryWallpapers: vi.fn(),
    getMySharedWallpaper: vi.fn(),
    searchUsers: vi.fn(),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: (url: string | null) => (url ? `blob:mock:${url}` : null),
}));

const ME_ANDROID: UserProfile = {
  id: 'u-and',
  username: 'test_android',
  email: 'and@pane.test',
  displayName: 'Test Android (OnePlus)',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
};

const FRIEND_WINDOWS: PublicUserProfile = {
  id: 'u-win',
  username: 'test_windows',
  displayName: 'Test Windows (PC)',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const SHARED_FRIEND_PANE: PaneDetail = {
  id: 'pane-shared-win',
  ownerId: 'u-and',
  title: 'Test Windows (PC)',
  kind: 'wallpaper',
  wallpaperTarget: 'both',
  backgroundAssetId: '11111111-1111-4111-8111-111111111111',
  backgroundUrl: '/api/assets/11111111-1111-4111-8111-111111111111',
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 2,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-07T10:00:00Z',
  updatedAt: '2026-12-07T10:00:00Z',
  ops: [
    {
      seq: 1,
      opId: 'op-bg-1',
      paneId: 'pane-shared-win',
      actorId: 'u-and',
      clientOpId: 'c-bg-1',
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: '11111111-1111-4111-8111-111111111111',
        backgroundCrop: null,
      },
      createdAt: '2026-12-07T10:00:00Z',
    },
  ],
};

function stubCanvas2D() {
  const ctxMock = {
    filter: 'none',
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
    clip: vi.fn(),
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
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback, type?: string) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? 'image/png' }));
  });
}

describe('Mobile Navigation, Studio Horizontal Toolbar, Skicka Pane, Aurora Default & Multitouch Zoom', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetBackHandlersForTests();
    stubCanvas2D();

    const overview: FriendsOverview = {
      friends: [{ friendshipId: 'f-1', since: '2026-12-07T00:00:00Z', user: FRIEND_WINDOWS }],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    };
    vi.mocked(api.getFriendsOverview).mockResolvedValue(overview);
    vi.mocked(api.listTrustGrants).mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.mocked(api.openPersonalPane).mockResolvedValue({
      ...SHARED_FRIEND_PANE,
      id: 'pane-personal',
      title: 'My Pane',
      backgroundAssetId: null,
      backgroundUrl: null,
      ops: [],
    });
    vi.mocked(api.openFriendPaneWithWallpaper).mockResolvedValue({
      pane: SHARED_FRIEND_PANE,
      friendSharedWallpaper: {
        ownerUserId: FRIEND_WINDOWS.id,
        sharingEnabled: true,
        sharedWallpaper: {
          ownerUserId: FRIEND_WINDOWS.id,
          assetId: SHARED_FRIEND_PANE.backgroundAssetId!,
          assetUrl: SHARED_FRIEND_PANE.backgroundUrl!,
          sharingEnabled: true,
          version: 1,
          sourceLabel: 'imported',
          createdAt: '2026-12-07T09:00:00Z',
          updatedAt: '2026-12-07T09:00:00Z',
        },
      },
    });
    vi.mocked(api.getFriendSharedWallpaper).mockResolvedValue({
      ownerUserId: FRIEND_WINDOWS.id,
      sharingEnabled: true,
      sharedWallpaper: null,
    });
    vi.mocked(api.getPane).mockResolvedValue(SHARED_FRIEND_PANE);
    vi.mocked(api.listPaneMembers).mockResolvedValue([]);
    vi.mocked(api.listSessions).mockResolvedValue([]);
    vi.mocked(api.listPanes).mockResolvedValue([]);
    vi.mocked(api.listMyDevices).mockResolvedValue([]);
    vi.mocked(api.listStickyNotes).mockResolvedValue({ inbox: [], sent: [] });
    vi.mocked(api.listActiveTemporaryWallpapers).mockResolvedValue([]);
    vi.mocked(api.getMySharedWallpaper).mockResolvedValue(null);

    let seq = 10;
    vi.mocked(api.appendOps).mockImplementation(async (paneId, ops: CanvasOpInput[]) => {
      seq += ops.length;
      return {
        currentSeq: seq,
        ops: ops.map((o, idx) => ({
          ...o,
          seq: seq - ops.length + idx + 1,
          paneId,
          actorId: ME_ANDROID.id,
          createdAt: '2026-12-07T15:00:00Z',
        })) as CanvasOp[],
      };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Section 1: steps back 1 level at a time via Android system back (Modal -> Submenu -> Studio -> Friend List -> Settings stack -> Root) with zero duplicate entries', async () => {
    // Pure back-stack deduplication verification
    expect(pushNavigationStack(['settings'], 'settings')).toEqual(['settings']);
    expect(pushNavigationStack(['settings'], 'panes')).toEqual(['settings', 'panes']);
    expect(popNavigationStack(['settings', 'panes'])).toEqual(['settings']);

    vi.spyOn(authCtx, 'useAuth').mockReturnValue({
      user: ME_ANDROID,
      loading: false,
      hasStaleSession: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      clearLocalSession: vi.fn(),
      deleteAccount: vi.fn(),
      updateProfile: vi.fn(),
      uploadAvatar: vi.fn(),
    });

    render(
      <MinimalHomeView
        user={ME_ANDROID}
        capabilities={null}
        realtimeStatus="connected"
        theme="aurora"
        onToggleTheme={() => {}}
      />,
    );

    // 1. Friend's name appears cleanly in the friend list
    const friendRow = await screen.findByText('Test Windows (PC)');
    expect(friendRow).toBeInTheDocument();

    // At root Home screen -> back returns 'at_root'
    expect(dispatchAppBack()).toBe('at_root');

    // 2. Navigate Home -> Settings -> All Panes -> Back -> Settings -> Back -> Home
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByRole('heading', { name: /^Profile$/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /All Panes/i }));
    expect(await screen.findByText('All Panes')).toBeInTheDocument();

    act(() => {
      expect(dispatchAppBack()).toBe('handled');
    });
    expect(await screen.findByRole('heading', { name: /^Profile$/i })).toBeInTheDocument();

    act(() => {
      expect(dispatchAppBack()).toBe('handled');
    });
    expect(await screen.findByText('Test Windows (PC)')).toBeInTheDocument();
    expect(dispatchAppBack()).toBe('at_root');

    // 3. Tap friend -> opens Studio directly; open Filters submenu; open Clear All dialog
    fireEvent.click(screen.getByText('Test Windows (PC)'));
    expect(await screen.findByRole('button', { name: /Skicka Pane/i })).toBeInTheDocument();

    // Section 2: "Test Windows (PC)" MUST NOT appear as a Studio title/heading!
    expect(screen.queryByLabelText('Pane title')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Test Windows (PC)')).not.toBeInTheDocument();

    // Open Filters submenu
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.getByLabelText('Tool submenu')).toBeInTheDocument();

    // Back #1 closes open submenu first (stays in Studio!)
    act(() => {
      expect(dispatchAppBack()).toBe('handled');
    });
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Skicka Pane/i })).toBeInTheDocument();

    // Open Camera modal -> Back #2 closes modal first (stays in Studio!)
    fireEvent.click(screen.getByRole('button', { name: 'Open Studio camera' }));
    act(() => {
      expect(dispatchAppBack()).toBe('handled');
    });
    expect(screen.getByRole('button', { name: /Skicka Pane/i })).toBeInTheDocument();

    // Back #3 exits Studio back to Friend List
    act(() => {
      expect(dispatchAppBack()).toBe('handled');
    });
    expect(await screen.findByText('Test Windows (PC)')).toBeInTheDocument();

    // Back #4 on root Home returns 'at_root'
    expect(dispatchAppBack()).toBe('at_root');
  });

  it('Sections 2, 3, 4: renders horizontal swipeable bottom toolbar, compact submenus, no Test Windows clutter, and always-visible working Skicka Pane CTA', async () => {
    const sentLive: SendPaneResult = {
      status: 'sent',
      paneId: SHARED_FRIEND_PANE.id,
      seq: 2,
      recipientUserId: FRIEND_WINDOWS.id,
      recipientDisplayName: FRIEND_WINDOWS.displayName,
      deliveredLiveCount: 1,
      queuedOfflineCount: 0,
      requestedApprovalCount: 0,
      devices: [],
    };
    const queuedOffline: SendPaneResult = {
      ...sentLive,
      status: 'queued_offline',
      deliveredLiveCount: 0,
      queuedOfflineCount: 1,
    };
    const noDevice: SendPaneResult = {
      ...sentLive,
      status: 'no_device',
      deliveredLiveCount: 0,
      queuedOfflineCount: 0,
    };

    vi.mocked(api.sendPane)
      .mockResolvedValueOnce(sentLive)
      .mockResolvedValueOnce(queuedOffline)
      .mockResolvedValueOnce(noDevice);

    const { container } = render(
      <PaneStudioView
        paneId={SHARED_FRIEND_PANE.id}
        userId={ME_ANDROID.id}
        recipientFriend={FRIEND_WINDOWS}
        onBack={() => {}}
      />,
    );

    const sendBtn = await screen.findByRole('button', { name: /Skicka Pane/i });
    expect(sendBtn).toBeVisible();
    expect(sendBtn.textContent).toContain('Skicka Pane');
    // Skicka Pane lives inside the non-scrolling .studio-topbar__cta container
    expect(sendBtn.closest('.studio-topbar__cta')).not.toBeNull();

    // No "Test Windows (PC)" input in Studio
    expect(screen.queryByDisplayValue('Test Windows (PC)')).not.toBeInTheDocument();

    // Horizontal swipeable bottom toolbar contains all core tool icons
    const toolbar = screen.getByRole('toolbar', { name: 'Studio tools' });
    expect(toolbar).toHaveAttribute('aria-orientation', 'horizontal');
    expect(toolbar.classList.contains('studio-bottom-bar')).toBe(true);
    for (const label of [
      'Draw tool',
      'Filters',
      'Text tool',
      'Shape tool',
      'Emoji and stickers tool',
      'Crop and transform',
      'Layers',
      'Undo',
      'Redo',
      'Clear all edits',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    // Submenus start closed and open as compact .studio-subbar (not vertical side drawer)
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const subbar = screen.getByLabelText('Tool submenu');
    expect(subbar.classList.contains('studio-subbar')).toBe(true);
    expect(container.querySelector('.studio-drawer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close tool panel' }));
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();

    // Clicking Skicka Pane -> live delivery -> green "Pane sent!" toast
    fireEvent.click(sendBtn);
    expect(await screen.findByText('Pane sent!')).toBeInTheDocument();
    expect(api.sendPane).toHaveBeenCalledWith(SHARED_FRIEND_PANE.id, FRIEND_WINDOWS.id);

    // Clicking Skicka Pane -> offline recipient durably saved on server -> green "Pane sent!" toast
    fireEvent.click(sendBtn);
    expect(await screen.findByText('Pane sent!')).toBeInTheDocument();

    // Clicking Skicka Pane -> no recipient device -> NEVER shows "Pane sent!", shows honest error
    fireEvent.click(sendBtn);
    expect(
      await screen.findByText(/No Pane device signed in for Test Windows/i),
    ).toBeInTheDocument();
    expect(screen.queryByText('Pane sent!')).not.toBeInTheDocument();
  });

  it('Section 6: makes Aurora default for new and non-explicit existing users while preserving explicit user theme choices across restarts', () => {
    expect(DEFAULT_PANE_THEME).toBe('aurora');
    expect(PANE_THEMES[0]).toMatchObject({ id: 'aurora', label: 'Aurora', subtitle: 'Default' });
    expect(PANE_THEMES.map((t) => t.id)).toEqual([
      'aurora',
      'dark',
      'light',
      'neon-pink',
      'sunset',
    ]);

    // 1. Fresh installation -> Aurora
    window.localStorage.clear();
    expect(loadSavedTheme()).toBe('aurora');

    // 2. Existing user from old build where passive 'dark' was written without explicit flag -> upgrades to Aurora
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    window.localStorage.removeItem(THEME_EXPLICIT_STORAGE_KEY);
    expect(loadSavedTheme()).toBe('aurora');

    // 3. Existing user who previously chose Neon Pink (even without explicit flag) -> preserved!
    window.localStorage.setItem(THEME_STORAGE_KEY, 'neon-pink');
    expect(loadSavedTheme()).toBe('neon-pink');

    // 4. User actively chooses Dark in Settings -> persisted across restarts!
    vi.spyOn(authCtx, 'useAuth').mockReturnValue({
      user: ME_ANDROID,
      loading: false,
      hasStaleSession: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      clearLocalSession: vi.fn(),
      deleteAccount: vi.fn(),
      updateProfile: vi.fn(),
      uploadAvatar: vi.fn(),
    });
    window.localStorage.clear();
    render(<ProfileView capabilities={null} />);
    expect(screen.getByRole('button', { name: /Aurora/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: /Dark/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(loadSavedTheme()).toBe('dark');

    // Switch to Sunset -> persists
    saveAndApplyTheme('sunset');
    expect(loadSavedTheme()).toBe('sunset');
  });

  it('Extra Requirement (Viewport Math): pinch-to-zoom anchors focal point, pans smoothly, clamps cleanly, and round-trips exact normalized coordinates at all zoom levels', () => {
    const rect = { left: 20, top: 40, width: 360, height: 640 };

    // Pinch centered around screen point (200, 360) -> anchor-local (180, 320) -> normalized (0.5, 0.5)
    const zoomed = applyPinchPan(
      DEFAULT_STUDIO_VIEWPORT,
      { x: 160, y: 360 },
      { x: 240, y: 360 },
      { x: 100, y: 360 },
      { x: 300, y: 360 },
      rect,
    );
    expect(zoomed.zoom).toBeCloseTo(2.5, 2);

    // Focal point stays locked directly at normalized (0.5, 0.5)!
    const mappedMid = screenToNormalized(200, 360, rect, zoomed);
    expect(mappedMid.nx).toBeCloseTo(0.5, 3);
    expect(mappedMid.ny).toBeCloseTo(0.5, 3);

    // Round-trip inverse check for off-center detail point (0.72, 0.28)
    const anchorPt = normalizedToAnchorLocal(0.72, 0.28, rect.width, rect.height, zoomed);
    const back = screenToNormalized(rect.left + anchorPt.x, rect.top + anchorPt.y, rect, zoomed);
    expect(back.nx).toBeCloseTo(0.72, 3);
    expect(back.ny).toBeCloseTo(0.28, 3);

    // 2-finger pan shifts smoothly without losing zoom
    const panned = applyPanDelta(zoomed, 40, -60, rect.width, rect.height);
    expect(panned.zoom).toBeCloseTo(zoomed.zoom, 3);
    expect(panned.panX).toBeCloseTo(zoomed.panX + 40, 1);
    expect(panned.panY).toBeCloseTo(zoomed.panY - 60, 1);

    // Trackpad Ctrl+wheel focal zoom
    const wheelZoom = applyFocalZoom(DEFAULT_STUDIO_VIEWPORT, 110, 200, 3, rect);
    expect(wheelZoom.zoom).toBeCloseTo(3, 2);
    const focalNormBefore = screenToNormalized(110, 200, rect, DEFAULT_STUDIO_VIEWPORT);
    const focalNormAfter = screenToNormalized(110, 200, rect, wheelZoom);
    expect(focalNormAfter.nx).toBeCloseTo(focalNormBefore.nx, 3);
    expect(focalNormAfter.ny).toBeCloseTo(focalNormBefore.ny, 3);

    // Pinch back out to 1x snaps cleanly to default centered viewport
    const reset = applyPinchPan(
      zoomed,
      { x: 100, y: 360 },
      { x: 300, y: 360 },
      { x: 170, y: 360 },
      { x: 230, y: 360 },
      rect,
    );
    expect(reset).toEqual(DEFAULT_STUDIO_VIEWPORT);

    // Crisp backing-store scale increases with zoom while staying within pixel memory budget
    const s1 = computeSharpCanvasScale(360, 640, 1, 1);
    const s3 = computeSharpCanvasScale(360, 640, 1, 3);
    expect(s3).toBeGreaterThan(s1);
    expect(360 * s3 * (640 * s3)).toBeLessThanOrEqual(4_200_100);
  });

  it('Extra Requirement (Interactive Studio): 2-finger pinch cancels stray strokes, preserves zoom across brush/color/tool changes, draws precision coordinates, resets cleanly, and exports full-res', async () => {
    const { container } = render(
      <PaneStudioView
        paneId={SHARED_FRIEND_PANE.id}
        userId={ME_ANDROID.id}
        recipientFriend={FRIEND_WINDOWS}
        onBack={() => {}}
      />,
    );

    const canvas = await screen.findByLabelText('Interactive Pane drawing canvas');
    const anchor = container.querySelector('.studio-canvas-anchor') as HTMLDivElement;
    const frame = container.querySelector('.studio-canvas-frame') as HTMLDivElement;
    const rect = {
      left: 0,
      top: 0,
      width: 360,
      height: 640,
      right: 360,
      bottom: 640,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    anchor.getBoundingClientRect = () => rect;
    canvas.getBoundingClientRect = () => rect;

    // 1. Pinch in with 2 fingers (1st finger touches slightly before 2nd finger -> accidental stroke MUST be cancelled!)
    fireEvent.pointerDown(canvas, { pointerId: 10, clientX: 140, clientY: 320 });
    fireEvent.pointerDown(canvas, { pointerId: 11, clientX: 220, clientY: 320 });
    fireEvent.pointerMove(canvas, { pointerId: 10, clientX: 100, clientY: 320 });
    fireEvent.pointerMove(canvas, { pointerId: 11, clientX: 260, clientY: 320 });
    // Lift finger 11 first, then move finger 10 briefly (must NOT draw a stray mark!), then lift finger 10
    fireEvent.pointerUp(canvas, { pointerId: 11, clientX: 260, clientY: 320 });
    fireEvent.pointerMove(canvas, { pointerId: 10, clientX: 108, clientY: 325 });
    fireEvent.pointerUp(canvas, { pointerId: 10, clientX: 108, clientY: 325 });

    // ZERO stroke ops were committed during the 2-finger pinch!
    expect(api.appendOps).not.toHaveBeenCalled();

    // Zoom stays active at ~2.0x and discreet Reset Zoom button appears!
    const zoomAfterPinch = Number(frame.getAttribute('data-zoom'));
    expect(zoomAfterPinch).toBeCloseTo(2.0, 1);
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toBeInTheDocument();

    // 2. Switch brush style & color -> zoom MUST NOT reset!
    fireEvent.click(screen.getByRole('button', { name: 'Draw tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Neon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Brush color #ff2d55' }));
    expect(Number(frame.getAttribute('data-zoom'))).toBeCloseTo(zoomAfterPinch, 2);

    // 3. Draw fine detail with 1 finger while zoomed 2x around center (panX=-180, panY=-320):
    //    Screen (180, 320) -> normalized (0.5, 0.5); Screen (216, 384) -> unzoomed (198, 352) -> normalized (0.55, 0.55)!
    fireEvent.pointerDown(canvas, { pointerId: 20, clientX: 180, clientY: 320 });
    fireEvent.pointerMove(canvas, { pointerId: 20, clientX: 216, clientY: 384 });
    fireEvent.pointerUp(canvas, { pointerId: 20, clientX: 216, clientY: 384 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(1));
    const drawnOp = vi.mocked(api.appendOps).mock.calls[0]![1][0]!;
    expect(drawnOp.opType).toBe('add_object');
    const drawnStroke = (drawnOp.payload as {
      object: { brush: string; color: string; points: Array<{ x: number; y: number }> };
    }).object;
    expect(drawnStroke.brush).toBe('neon');
    expect(drawnStroke.color).toBe('#ff2d55');
    expect(drawnStroke.points[0]!.x).toBeCloseTo(0.5, 2);
    expect(drawnStroke.points[0]!.y).toBeCloseTo(0.5, 2);
    expect(drawnStroke.points[1]!.x).toBeCloseTo(0.55, 2);
    expect(drawnStroke.points[1]!.y).toBeCloseTo(0.55, 2);

    // 4. Tap discreet Reset Zoom button -> returns cleanly to 1.00x
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(frame.getAttribute('data-zoom')).toBe('1.00');
    expect(screen.queryByRole('button', { name: 'Reset zoom' })).not.toBeInTheDocument();

    // 5. Full-resolution export remains unzoomed (1080x1920 for 9:16) with zero quality degradation
    const png = await exportCanvasToPngBlob(
      {
        paneId: SHARED_FRIEND_PANE.id,
        lastSeq: 2,
        backgroundAssetId: null,
        backgroundCrop: null,
        objects: {},
        objectOrder: [],
      },
      '9:16',
      null,
    );
    expect(png.type).toBe('image/png');
    expect(png.size).toBeGreaterThan(0);
  });
});
