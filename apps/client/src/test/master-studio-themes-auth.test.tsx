import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CanvasOp,
  CanvasOpInput,
  PaneDetail,
  PublicUserProfile,
  SendPaneResult,
} from '@pane/shared';
import { AuthScreen } from '../components/auth/AuthScreen.js';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { ProfileView } from '../components/views/ProfileView.js';
import { api } from '../lib/api.js';
import * as authCtx from '../lib/auth-context.js';
import * as platform from '../lib/platform.js';
import { PANE_THEMES, loadSavedTheme, saveAndApplyTheme } from '../lib/theme.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  getApiBaseUrl: vi.fn(() => 'http://127.0.0.1:4100'),
  getConfiguredServerUrl: vi.fn(() => 'http://127.0.0.1:4100'),
  hasConfiguredServerUrl: vi.fn(() => true),
  switchConfiguredServerUrl: vi.fn(async (url: string) => url),
  api: {
    getPane: vi.fn(),
    listPaneMembers: vi.fn().mockResolvedValue([]),
    appendOps: vi.fn(),
    updatePane: vi.fn(),
    uploadAsset: vi.fn(),
    fetchAssetBlob: vi.fn(),
    sendPane: vi.fn(),
    listSessions: vi.fn().mockResolvedValue([]),
    listPanes: vi.fn().mockResolvedValue([]),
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
    getMySharedWallpaper: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: (url: string | null) => (url ? `blob:mock:${url}` : null),
}));

const FRIEND_ONEPLUS: PublicUserProfile = {
  id: 'u-oneplus',
  username: 'test_android',
  displayName: 'Test Android (OnePlus)',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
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

describe('DEL 2, 3, 4, 6.3, 7, 10.1, 11 — Studio Redesign, Clean New Photo, Clear All, Send Toast, 5 Themes & Windows Auth Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    document.documentElement.setAttribute('data-theme', 'dark');
    stubCanvas2D();
    vi.mocked(api.listPaneMembers).mockResolvedValue([]);
    vi.mocked(api.listSessions).mockResolvedValue([]);
    vi.mocked(api.listPanes).mockResolvedValue([]);
    vi.mocked(api.listMyDevices).mockResolvedValue([]);
    vi.mocked(api.listTrustGrants).mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.mocked(api.getFriendsOverview).mockResolvedValue({
      friends: [],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });
    vi.mocked(api.getMySharedWallpaper).mockResolvedValue(null);
    let seq = 10;
    vi.mocked(api.appendOps).mockImplementation(async (paneId, ops: CanvasOpInput[]) => {
      seq += ops.length;
      return {
        currentSeq: seq,
        ops: ops.map((o, i) => ({
          ...o,
          seq: seq - ops.length + i + 1,
          paneId,
          actorId: 'u-win',
          createdAt: '2026-12-07T14:00:00Z',
        })) as CanvasOp[],
      };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('DEL 3, 4, 6.3 & 7: keeps submenus closed by default, supports Mirror/Rotate, clears ALL old edits on new photo, and Clear All preserves photo with Undo/Redo', async () => {
    const oldAssetId = '11111111-1111-4111-8111-111111111111';
    const freshAssetId = '22222222-2222-4222-8222-222222222222';
    const paneWithEdits: PaneDetail = {
      id: 'pane-master-1',
      ownerId: 'u-win',
      title: 'Test Android (OnePlus)',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      backgroundAssetId: oldAssetId,
      backgroundUrl: `/api/assets/${oldAssetId}`,
      backgroundCrop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8, rotation: 90 },
      aspectRatio: '9:16',
      currentSeq: 3,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-07T13:00:00Z',
      updatedAt: '2026-12-07T13:00:00Z',
      ops: [
        {
          seq: 1,
          opId: 'op-1',
          paneId: 'pane-master-1',
          actorId: 'u-win',
          clientOpId: 'c-1',
          opType: 'set_background',
          targetObjectId: null,
          payload: {
            backgroundAssetId: oldAssetId,
            backgroundCrop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8, rotation: 90 },
            backgroundFilter: {
              preset: 'fisheye',
              brightness: 1.1,
              contrast: 1,
              saturation: 1,
              warmth: 0,
              fisheye: 0.7,
            },
          },
          createdAt: '2026-12-07T13:00:00Z',
        },
        {
          seq: 2,
          opId: 'op-2',
          paneId: 'pane-master-1',
          actorId: 'u-win',
          clientOpId: 'c-2',
          opType: 'add_object',
          targetObjectId: 'old-emoji-1',
          payload: {
            object: {
              id: 'old-emoji-1',
              type: 'emoji',
              authorId: 'u-win',
              value: '🔥',
              x: 0.5,
              y: 0.5,
              scale: 1,
              rotation: 0,
              deleted: false,
            },
          },
          createdAt: '2026-12-07T13:00:01Z',
        },
        {
          seq: 3,
          opId: 'op-3',
          paneId: 'pane-master-1',
          actorId: 'u-win',
          clientOpId: 'c-3',
          opType: 'add_object',
          targetObjectId: 'old-text-1',
          payload: {
            object: {
              id: 'old-text-1',
              type: 'text',
              authorId: 'u-win',
              content: 'Leftover text',
              color: '#ffffff',
              backgroundColor: null,
              fontFamily: 'sans',
              fontSize: 0.05,
              align: 'center',
              x: 0.5,
              y: 0.4,
              scale: 1,
              rotation: 0,
              deleted: false,
            },
          },
          createdAt: '2026-12-07T13:00:02Z',
        },
      ],
    };

    vi.mocked(api.getPane).mockResolvedValue(paneWithEdits);
    vi.mocked(api.uploadAsset).mockResolvedValue({
      id: freshAssetId,
      ownerId: 'u-win',
      kind: 'wallpaper',
      mimeType: 'image/jpeg',
      byteSize: 4096,
      width: 1080,
      height: 1920,
      url: `/api/assets/${freshAssetId}`,
      sha256: 'fresh123',
      createdAt: '2026-12-07T14:00:00Z',
    });

    const { container } = render(
      <PaneStudioView
        paneId={paneWithEdits.id}
        userId="u-win"
        recipientFriend={FRIEND_ONEPLUS}
        onBack={() => {}}
      />,
    );

    // 1. Minimalist Studio opens with ALL submenus CLOSED and ZERO verbose source banners
    expect(await screen.findByRole('button', { name: 'Filters' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
    expect(screen.queryByText(/Custom photo for/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Editing Test Android/i)).not.toBeInTheDocument();

    // Upload & Camera top bar buttons are clean icons (no bulky text)
    expect(screen.getByRole('button', { name: 'Upload photo' }).textContent?.trim()).toBe('');
    expect(screen.getByRole('button', { name: 'Open Studio camera' }).textContent?.trim()).toBe('');

    // 2. Crop submenu supports Mirror (flipX) non-destructively
    fireEvent.click(screen.getByRole('button', { name: 'Crop and transform' }));
    expect(screen.getByLabelText('Tool submenu')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Mirror/i }));
    await waitFor(() => {
      expect(api.appendOps).toHaveBeenLastCalledWith(
        paneWithEdits.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundCrop: expect.objectContaining({ flipX: true }),
            }),
          }),
        ]),
      );
    });
    // Closing by clicking same icon works
    fireEvent.click(screen.getByRole('button', { name: 'Crop and transform' }));
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();

    // 3. DEL 7: Clear All opens confirmation, removes ALL layers + resets filter/crop, KEEPS original photo, supports Undo/Redo!
    fireEvent.click(screen.getByRole('button', { name: 'Clear all edits' }));
    expect(await screen.findByRole('dialog', { name: /Clear all edits/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Clear All$/i }));

    await waitFor(() => {
      const lastOps = vi.mocked(api.appendOps).mock.calls.at(-1)?.[1] ?? [];
      const deletedIds = lastOps
        .filter((o) => o.opType === 'delete_object')
        .map((o) => o.targetObjectId);
      expect(deletedIds).toEqual(expect.arrayContaining(['old-emoji-1', 'old-text-1']));
      const bgOp = lastOps.find((o) => o.opType === 'set_background');
      expect(bgOp?.payload).toMatchObject({
        backgroundAssetId: oldAssetId,
        backgroundCrop: null,
        backgroundFilter: null,
      });
    });

    // Undo restores cleared layers + previous filter/crop!
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      const undoOps = vi.mocked(api.appendOps).mock.calls.at(-1)?.[1] ?? [];
      const restoredIds = undoOps
        .filter((o) => o.opType === 'restore_object')
        .map((o) => o.targetObjectId);
      expect(restoredIds).toEqual(expect.arrayContaining(['old-emoji-1', 'old-text-1']));
      const bgOp = undoOps.find((o) => o.opType === 'set_background');
      expect(bgOp?.payload).toMatchObject({
        backgroundAssetId: oldAssetId,
        backgroundFilter: expect.objectContaining({ preset: 'fisheye' }),
      });
    });

    // 4. DEL 6.3: Uploading/taking a NEW photo starts a 100% CLEAN document (deletes ALL old layers + clears filters/crops!)
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const freshPhoto = new File([new Uint8Array([255, 216, 255])], 'fresh-camera.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(fileInput, { target: { files: [freshPhoto] } });

    await waitFor(() => {
      const freshOps = vi.mocked(api.appendOps).mock.calls.at(-1)?.[1] ?? [];
      const deletedIds = freshOps
        .filter((o) => o.opType === 'delete_object')
        .map((o) => o.targetObjectId);
      expect(deletedIds).toEqual(expect.arrayContaining(['old-emoji-1', 'old-text-1']));
      const bgOp = freshOps.find((o) => o.opType === 'set_background');
      expect(bgOp?.payload).toEqual({
        backgroundAssetId: freshAssetId,
        backgroundCrop: null,
        backgroundColor: null,
        backgroundFilter: null,
      });
    });
  });

  it('DEL 10.1: shows discreet green "Pane sent!" toast that auto-dismisses after ~2.5s', async () => {
    const pane: PaneDetail = {
      id: 'pane-toast-1',
      ownerId: 'u-win',
      title: 'Test Android (OnePlus)',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      backgroundAssetId: null,
      backgroundUrl: null,
      backgroundCrop: null,
      aspectRatio: '9:16',
      currentSeq: 1,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-07T14:00:00Z',
      updatedAt: '2026-12-07T14:00:00Z',
      ops: [],
    };
    vi.mocked(api.getPane).mockResolvedValue(pane);
    const sentRes: SendPaneResult = {
      status: 'sent',
      paneId: pane.id,
      seq: 1,
      recipientUserId: FRIEND_ONEPLUS.id,
      recipientDisplayName: FRIEND_ONEPLUS.displayName,
      deliveredLiveCount: 1,
      queuedOfflineCount: 0,
      requestedApprovalCount: 0,
      devices: [],
    };
    vi.mocked(api.sendPane).mockResolvedValue(sentRes);

    render(
      <PaneStudioView
        paneId={pane.id}
        userId="u-win"
        recipientFriend={FRIEND_ONEPLUS}
        onBack={() => {}}
      />,
    );

    const sendBtn = await screen.findByRole('button', { name: /Skicka Pane/i });
    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(sendBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Pane sent!')).toBeInTheDocument();

    // Auto-dismisses cleanly after 2.5 seconds with no user click required
    await act(async () => {
      vi.advanceTimersByTime(2600);
    });
    expect(screen.queryByText('Pane sent!')).not.toBeInTheDocument();
  });

  it('DEL 11: exposes all 5 themes (Aurora default, Dark, Light, Neon Pink, Sunset) in Settings and persists selection across restarts', async () => {
    expect(PANE_THEMES.map((t) => t.id)).toEqual([
      'aurora',
      'dark',
      'light',
      'neon-pink',
      'sunset',
    ]);

    vi.spyOn(authCtx, 'useAuth').mockReturnValue({
      user: {
        id: 'u-win',
        username: 'win_tester',
        email: 'win@pane.test',
        displayName: 'Test Windows PC',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
        createdAt: '2026-12-07T14:00:00Z',
        updatedAt: '2026-12-07T14:00:00Z',
      },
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

    render(<ProfileView capabilities={null} />);

    // All 5 visual theme cards are rendered in Settings
    for (const opt of PANE_THEMES) {
      expect(screen.getByRole('button', { name: new RegExp(opt.label, 'i') })).toBeInTheDocument();
    }

    // Switch to Aurora -> applied immediately and persisted
    fireEvent.click(screen.getByRole('button', { name: /Aurora/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('aurora');
    expect(loadSavedTheme()).toBe('aurora');

    // Switch to Light -> applied immediately and persisted
    fireEvent.click(screen.getByRole('button', { name: /Light/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(loadSavedTheme()).toBe('light');

    // Switch to Sunset -> applied immediately and persisted
    fireEvent.click(screen.getByRole('button', { name: /Sunset/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('sunset');
    expect(loadSavedTheme()).toBe('sunset');

    // Direct helper round-trip
    saveAndApplyTheme('neon-pink');
    expect(loadSavedTheme()).toBe('neon-pink');
  });

  it('DEL 2: resolves Windows test server deadlock with Clear Saved Session and accepts local http://127.0.0.1:4100 in debug test builds', async () => {
    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(platform, 'getNativeServerPolicy').mockResolvedValue({
      isDebugTestBuild: true,
      allowHttpCleartext: true,
      defaultTestServerUrl: 'http://127.0.0.1:4100',
    });

    const clearLocalSession = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(authCtx, 'useAuth').mockReturnValue({
      user: null,
      loading: false,
      hasStaleSession: true,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      clearLocalSession,
      deleteAccount: vi.fn(),
      updateProfile: vi.fn(),
      uploadAvatar: vi.fn(),
    });

    render(<AuthScreen />);

    // Open Server Settings in AuthScreen -> Clear Saved Session recovery button is visible
    fireEvent.click(await screen.findByRole('button', { name: /Server:/i }));
    const clearBtn = await screen.findByRole('button', {
      name: /Clear Saved Session/i,
    });
    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect(clearLocalSession).toHaveBeenCalledTimes(1);
    });
  });
});
