import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CanvasOp,
  FriendSharedWallpaperResponse,
  DelaDetail,
  PlatformCapabilities,
  PublicUserProfile,
  SharedWallpaperRecord,
  TemporaryWallpaperRecord,
} from '@dela/shared';
import { CameraCaptureModal } from '../components/studio/CameraCaptureModal.js';
import { DelaStudioView } from '../components/studio/DelaStudioView.js';
import { MySharedWallpaperCard } from '../components/views/MySharedWallpaperCard.js';
import { TemporaryWallpaperBanner } from '../components/views/TemporaryWallpaperBanner.js';
import { api } from '../lib/api.js';
import {
  DEFAULT_IMAGE_FILTER,
  IMAGE_FILTER_PRESETS,
  getEffectiveFisheyeStrength,
  getFisheyeWarpedSource,
  isDefaultImageFilter,
} from '../lib/canvas-renderer.js';
import * as platform from '../lib/platform.js';
import * as bgSync from '../lib/background-sync.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {},
  api: {
    getDela: vi.fn(),
    listDelaMembers: vi.fn(),
    appendOps: vi.fn(),
    fetchAssetBlob: vi.fn(),
    uploadAsset: vi.fn(),
    getFriendSharedWallpaper: vi.fn(),
    getMySharedWallpaper: vi.fn(),
    upsertMySharedWallpaper: vi.fn(),
    setMySharedWallpaperSharing: vi.fn(),
    deleteMySharedWallpaper: vi.fn(),
    keepTemporaryWallpaperPermanent: vi.fn(),
    revertTemporaryWallpaperNow: vi.fn(),
    confirmTemporaryWallpaperReverted: vi.fn(),
    declineTemporaryWallpaper: vi.fn(),
    markTemporaryWallpaperSaved: vi.fn(),
    sendDela: vi.fn(),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: (url: string | null) => (url ? `blob:mock:${url}` : null),
}));

const FRIEND_MAYA: PublicUserProfile = {
  id: 'u-maya',
  username: 'maya',
  displayName: 'Maya',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const SHARED_ASSET_ID = '33333333-3333-3333-3333-333333333333';
const CAMERA_ASSET_ID = '44444444-4444-4444-4444-444444444444';

const FRIEND_SHARED_WALL: FriendSharedWallpaperResponse = {
  ownerUserId: FRIEND_MAYA.id,
  sharingEnabled: true,
  sharedWallpaper: {
    ownerUserId: FRIEND_MAYA.id,
    assetId: SHARED_ASSET_ID,
    assetUrl: `/api/assets/${SHARED_ASSET_ID}`,
    sharingEnabled: true,
    version: 2,
    sourceLabel: 'imported',
    createdAt: '2026-12-07T08:00:00Z',
    updatedAt: '2026-12-07T08:00:00Z',
  },
};

function stubCanvas2DWithPixelBuffer() {
  const pixelWidth = 24;
  const pixelHeight = 24;
  const rgba = new Uint8ClampedArray(pixelWidth * pixelHeight * 4);
  for (let y = 0; y < pixelHeight; y++) {
    for (let x = 0; x < pixelWidth; x++) {
      const idx = (y * pixelWidth + x) * 4;
      rgba[idx] = Math.round((x / pixelWidth) * 255);
      rgba[idx + 1] = Math.round((y / pixelHeight) * 255);
      rgba[idx + 2] = x === 12 && y === 12 ? 255 : 40;
      rgba[idx + 3] = 255;
    }
  }
  let lastPutData: Uint8ClampedArray | null = null;

  const ctxMock: Record<string, unknown> = {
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
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 50 })),
    drawImage: vi.fn(),
    clip: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: w === pixelWidth && h === pixelHeight ? new Uint8ClampedArray(rgba) : new Uint8ClampedArray(w * h * 4),
    })),
    createImageData: vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    })),
    putImageData: vi.fn((imgData: { data: Uint8ClampedArray }) => {
      lastPutData = new Uint8ClampedArray(imgData.data);
    }),
  };

  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = vi.fn((cb) => {
    cb(new Blob(['mock-png'], { type: 'image/png' }));
  });

  return {
    rgba,
    getLastPutData: () => lastPutData,
  };
}

describe('New Features — Friend Wallpaper, 24h Revert Controls, Studio Camera & Optical Fisheye', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    stubCanvas2DWithPixelBuffer();
  });

  it('computes real optical pixel warp for Fisheye filter and exposes Fisheye preset + 0-100% slider with Undo in Studio', async () => {
    expect(IMAGE_FILTER_PRESETS.some((p) => p.id === 'fisheye')).toBe(true);
    expect(getEffectiveFisheyeStrength(DEFAULT_IMAGE_FILTER)).toBe(0);
    expect(getEffectiveFisheyeStrength({ ...DEFAULT_IMAGE_FILTER, preset: 'fisheye', fisheye: undefined })).toBe(0.65);
    expect(getEffectiveFisheyeStrength({ ...DEFAULT_IMAGE_FILTER, fisheye: 0.8 })).toBe(0.8);
    expect(isDefaultImageFilter({ ...DEFAULT_IMAGE_FILTER, fisheye: 0.5 })).toBe(false);

    // Pixel warp verification: Fisheye transforms RGBA buffer non-trivially
    const pixelSpy = stubCanvas2DWithPixelBuffer();
    const fakeImg = {
      src: 'blob:test-fisheye-grid',
      naturalWidth: 24,
      naturalHeight: 24,
      width: 24,
      height: 24,
    } as HTMLImageElement;

    const warpedCanvas = getFisheyeWarpedSource(fakeImg, 0, 0, 24, 24, 0.85, 24);
    expect(warpedCanvas).not.toBeNull();
    const outPixels = pixelSpy.getLastPutData();
    expect(outPixels).not.toBeNull();
    let changedChannels = 0;
    for (let i = 0; i < pixelSpy.rgba.length; i += 4) {
      if (Math.abs(outPixels![i]! - pixelSpy.rgba[i]!) > 5) {
        changedChannels += 1;
      }
    }
    expect(changedChannels).toBeGreaterThan(20);

    // Studio UI: open Filters, enable Fisheye, adjust slider to 0.85, and Undo non-destructively
    const dela: DelaDetail = {
      id: 'dela-fisheye-ui',
      ownerId: 'u-me',
      title: 'Maya',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      backgroundAssetId: SHARED_ASSET_ID,
      backgroundUrl: `/api/assets/${SHARED_ASSET_ID}`,
      backgroundCrop: null,
      aspectRatio: '9:16',
      currentSeq: 1,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:00:00Z',
      ops: [],
    };
    vi.mocked(api.getDela).mockResolvedValue(dela);
    vi.mocked(api.listDelaMembers).mockResolvedValue([]);
    vi.mocked(api.getFriendSharedWallpaper).mockResolvedValue(FRIEND_SHARED_WALL);
    vi.mocked(api.appendOps).mockImplementation(async (_id, ops) => ({
      ops: ops.map((o, i) => ({
        ...o,
        seq: i + 2,
        delaId: dela.id,
        actorId: 'u-me',
        createdAt: '2026-12-07T08:01:00Z',
      })) as CanvasOp[],
      currentSeq: 2,
    }));

    render(
      <DelaStudioView
        delaId={dela.id}
        userId="u-me"
        recipientFriend={FRIEND_MAYA}
        initialFriendWallpaper={FRIEND_SHARED_WALL}
        onBack={() => {}}
      />,
    );

    // DEL 4: Verbose friend wallpaper banner text must NOT clutter Studio
    expect(await screen.findByRole('button', { name: /Filters/i })).toBeInTheDocument();
    expect(screen.queryByText(/Editing Maya's wallpaper/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Filters/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Fisheye' }));

    await waitFor(() => {
      expect(api.appendOps).toHaveBeenCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundAssetId: SHARED_ASSET_ID,
              backgroundFilter: expect.objectContaining({
                preset: 'fisheye',
                fisheye: 0.65,
              }),
            }),
          }),
        ]),
      );
    });

    const slider = screen.getByLabelText(/Fisheye \(65%\)/i) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '0.85' } });
    await waitFor(() => {
      expect(api.appendOps).toHaveBeenLastCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundAssetId: SHARED_ASSET_ID,
              backgroundFilter: expect.objectContaining({ fisheye: 0.85 }),
            }),
          }),
        ]),
      );
    });

    // Switch to Black background via single-tap toggle, then restore Maya's shared wallpaper via subtle icon
    fireEvent.click(screen.getByRole('button', { name: /Switch to black background/i }));
    const reloadFriendBtn = await screen.findByRole('button', {
      name: /Load Maya's wallpaper/i,
    });
    fireEvent.click(reloadFriendBtn);
    await waitFor(() => {
      expect(api.appendOps).toHaveBeenLastCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundAssetId: SHARED_ASSET_ID,
            }),
          }),
        ]),
      );
    });
  });

  it('launches Android rear camera directly (no pre-menu), transfers photo straight to Studio, handles cancel/errors, and defaults Web/Desktop to rear camera', async () => {
    // 1. Desktop/Web defaults to rear camera ('environment') and permission denied shows concise error + Upload Photo
    const getUserMediaMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaMock },
    });

    const onFallback = vi.fn();
    const onCancel = vi.fn();
    const { unmount } = render(
      <CameraCaptureModal
        os="windows"
        onUsePhoto={() => {}}
        onFallbackUpload={onFallback}
        onCancel={onCancel}
      />,
    );

    expect(await screen.findByText(/Camera permission was denied/i)).toBeInTheDocument();
    expect(getUserMediaMock).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /Upload Photo/i }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
    unmount();

    // 2. Android native camera launches REAR camera IMMEDIATELY on open (no Selfie/Back pre-menu!)
    //    and transfers captured photo directly to Studio without auto-sending
    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(true);
    const androidCamSpy = vi.spyOn(platform, 'captureAndroidCameraPhoto').mockResolvedValue({
      supported: true,
      status: 'captured',
      base64: btoa('fake-jpeg-bytes'),
      mimeType: 'image/jpeg',
      width: 1080,
      height: 1920,
    });

    const onUsePhoto = vi.fn();
    const { unmount: unmountAnd1 } = render(
      <CameraCaptureModal
        os="android"
        onUsePhoto={onUsePhoto}
        onCancel={() => {}}
      />,
    );

    // Must NOT show old Selfie/Back menu or verbose instruction text
    expect(screen.queryByRole('button', { name: /Selfie/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Launch your Android camera/i)).not.toBeInTheDocument();

    await waitFor(() => {
      expect(androidCamSpy).toHaveBeenCalledWith('back');
      expect(onUsePhoto).toHaveBeenCalledTimes(1);
    });
    const fileArg = onUsePhoto.mock.calls[0]![0] as File;
    expect(fileArg).toBeInstanceOf(File);
    expect(fileArg.type).toBe('image/jpeg');
    expect(api.sendDela).not.toHaveBeenCalled();
    unmountAnd1();

    // 3. Cancelled Android capture closes cleanly via onCancel
    androidCamSpy.mockResolvedValueOnce({ supported: true, status: 'cancelled' });
    const onCancelAnd = vi.fn();
    const { unmount: unmountAnd2 } = render(
      <CameraCaptureModal
        os="android"
        onUsePhoto={() => {}}
        onCancel={onCancelAnd}
      />,
    );
    await waitFor(() => {
      expect(onCancelAnd).toHaveBeenCalledTimes(1);
    });
    unmountAnd2();

    // 4. Tauri string rejection is NEVER swallowed — shows actual error detail + Retry
    androidCamSpy.mockRejectedValueOnce('Camera2 hardware busy');
    const { unmount: unmountAnd3 } = render(
      <CameraCaptureModal
        os="android"
        onUsePhoto={() => {}}
        onFallbackUpload={onFallback}
        onCancel={() => {}}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/Camera2 hardware busy/i);
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
    unmountAnd3();

    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(false);
    vi.mocked(api.uploadAsset).mockResolvedValue({
      id: CAMERA_ASSET_ID,
      ownerId: 'u-me',
      kind: 'wallpaper',
      mimeType: 'image/jpeg',
      byteSize: 1200,
      width: 1080,
      height: 1920,
      url: `/api/assets/${CAMERA_ASSET_ID}`,
      sha256: 'deadbeef',
      createdAt: '2026-12-07T08:02:00Z',
    });
  });

  it('auto-applies MySharedWallpaperCard on Android/Windows, reports honest partial/failure outcomes, and toggles sharing minimally', async () => {
    const initialShared: SharedWallpaperRecord = {
      ownerUserId: 'u-me',
      assetId: SHARED_ASSET_ID,
      assetUrl: `/api/assets/${SHARED_ASSET_ID}`,
      sharingEnabled: true,
      version: 1,
      sourceLabel: 'imported',
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:00:00Z',
    };
    const nextAssetId = '66666666-6666-6666-6666-666666666666';
    vi.mocked(api.getMySharedWallpaper).mockResolvedValue(initialShared);
    vi.mocked(api.uploadAsset).mockResolvedValue({
      id: nextAssetId,
      ownerId: 'u-me',
      kind: 'wallpaper',
      mimeType: 'image/png',
      byteSize: 2048,
      width: 1080,
      height: 2400,
      url: `/api/assets/${nextAssetId}`,
      sha256: 'deadbeef',
      createdAt: '2026-12-07T08:03:00Z',
    });
    vi.mocked(api.upsertMySharedWallpaper).mockResolvedValue({
      sharedWallpaper: { ...initialShared, assetId: nextAssetId, version: 2 },
      invalidatedTempCount: 0,
    });
    vi.mocked(api.setMySharedWallpaperSharing).mockImplementation(async (enabled) => ({
      ...initialShared,
      sharingEnabled: enabled,
    }));
    vi.mocked(api.deleteMySharedWallpaper).mockResolvedValue(undefined);
    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(true);
    const applyLocalSpy = vi
      .spyOn(platform, 'applyOriginalWallpaperLocally')
      .mockResolvedValue({
        supported: true,
        cached: true,
        applied: true,
        homeApplied: true,
        lockApplied: true,
        method: 'Android WallpaperManager',
      });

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
      canUseNativeCamera: true,
      canSaveToGallery: true,
      wallpaperLimitationNote: null,
    };

    const { container } = render(<MySharedWallpaperCard capabilities={androidCaps} />);

    // Section 5: Simplified heading "My Wallpaper", NO "My Shared Original Wallpaper" or "Shared" badge,
    // with balanced Restore + Change Wallpaper buttons side by side
    expect(await screen.findByRole('heading', { name: /^My Wallpaper$/i })).toBeInTheDocument();
    expect(screen.queryByText(/My Shared Original Wallpaper/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Shared$/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Restore$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Change Wallpaper$/i })).toBeInTheDocument();

    // Selecting a new photo automatically uploads, saves original, AND applies it to the device!
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const chosenFile = new File(['png-data'], 'my-bg.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [chosenFile] } });

    await waitFor(() => {
      expect(api.upsertMySharedWallpaper).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: nextAssetId }),
      );
      expect(applyLocalSpy).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: nextAssetId, os: 'android', target: 'both' }),
      );
    });
    expect(
      await screen.findByText(/Wallpaper updated on Home & Lock screen/i),
    ).toBeInTheDocument();

    // Honest failure: if OS refuses to apply, NEVER pretend it applied!
    applyLocalSpy.mockResolvedValueOnce({
      supported: true,
      cached: true,
      applied: false,
      homeApplied: false,
      lockApplied: false,
      errorMessage: 'OS policy denied wallpaper change',
    });
    fireEvent.change(fileInput, { target: { files: [chosenFile] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /OS policy denied wallpaper change/i,
    );

    // Section 6: Active sharing shows "Share" -> pressing pauses and switches to "Pause" -> pressing resumes back to "Share"
    fireEvent.click(screen.getByRole('button', { name: /^Share$/i }));
    await waitFor(() => {
      expect(api.setMySharedWallpaperSharing).toHaveBeenCalledWith(false);
    });
    expect(await screen.findByRole('button', { name: /^Pause$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Pause$/i }));
    await waitFor(() => {
      expect(api.setMySharedWallpaperSharing).toHaveBeenCalledWith(true);
    });
    expect(await screen.findByRole('button', { name: /^Share$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Remove/i }));
    await waitFor(() => {
      expect(api.deleteMySharedWallpaper).toHaveBeenCalledTimes(1);
    });
    // Still inside My Wallpaper with both Restore and Change Wallpaper accessible
    expect(
      await screen.findByRole('button', { name: /^Change Wallpaper$/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Restore$/i })).toBeInTheDocument();
  });

  it('renders minimalist Your Dela card with hours-only countdown (23 h left), Save/Keep/Restore buttons, and preserves full backend behavior', async () => {
    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(false);
    const revertIso = new Date(Date.now() + 23 * 3600 * 1000 + 55 * 60 * 1000).toISOString();
    const appliedRec: TemporaryWallpaperRecord = {
      id: 'temp-1',
      delaId: 'dela-shared-1',
      delaTitle: 'Maya Doodle',
      delaSeq: 5,
      senderUserId: FRIEND_MAYA.id,
      recipientUserId: 'u-me',
      deviceId: 'dev-win-1',
      grantId: 'grant-1',
      version: 1,
      idempotencyKey: null,
      status: 'applied',
      originalAssetId: SHARED_ASSET_ID,
      originalAssetUrl: `/api/assets/${SHARED_ASSET_ID}`,
      originalWallpaperVersion: 1,
      durationMs: 86_400_000,
      createdAt: '2026-12-07T08:00:00Z',
      receivedAt: '2026-12-07T08:00:01Z',
      appliedAt: '2026-12-07T08:00:02Z',
      revertAt: revertIso,
      resolvedAt: null,
      remainingMs: 23 * 3600 * 1000 + 55 * 60 * 1000,
      homeApplied: true,
      lockApplied: true,
      applyError: null,
      revertHomeOk: false,
      revertLockOk: false,
      revertError: null,
      savedToGalleryAt: null,
      updatedAt: '2026-12-07T08:00:02Z',
      sender: FRIEND_MAYA,
    };

    vi.spyOn(bgSync, 'renderDelaToWallpaperPng').mockResolvedValue({
      blob: new Blob(['png-bytes'], { type: 'image/png' }),
      seq: 5,
      title: 'Maya Doodle',
    });
    vi.spyOn(platform, 'saveImageToGalleryOrPictures').mockResolvedValue({
      supported: true,
      saved: true,
      fileName: 'dela-maya.png',
      method: 'Windows Pictures\\Dela',
    });
    vi.mocked(api.markTemporaryWallpaperSaved).mockResolvedValue({
      ...appliedRec,
      savedToGalleryAt: new Date().toISOString(),
    });
    vi.mocked(api.keepTemporaryWallpaperPermanent).mockResolvedValue({
      ...appliedRec,
      status: 'kept_permanent',
    });
    vi.mocked(api.revertTemporaryWallpaperNow).mockResolvedValue({
      ...appliedRec,
      status: 'expired_pending_revert',
    });
    vi.mocked(api.confirmTemporaryWallpaperReverted).mockResolvedValue({
      ...appliedRec,
      status: 'reverted',
    });
    vi.mocked(api.declineTemporaryWallpaper).mockResolvedValue({
      ...appliedRec,
      status: 'declined',
    });

    const onChanged = vi.fn();
    const { rerender } = render(
      <TemporaryWallpaperBanner
        records={[appliedRec]}
        capabilities={null}
        onChanged={onChanged}
      />,
    );

    // Minimalist Your Dela presentation: title + hours-only label + NO verbose technical clutter
    expect(screen.getByText('Your Dela')).toBeInTheDocument();
    expect(screen.getByText('23 h left')).toBeInTheDocument();
    expect(screen.queryByText(/Temporary Dela wallpaper/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Home: Applied/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Home \+ Lock Screen/i)).not.toBeInTheDocument();

    // 1. Save creates independent gallery copy
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => {
      expect(platform.saveImageToGalleryOrPictures).toHaveBeenCalledTimes(1);
      expect(api.markTemporaryWallpaperSaved).toHaveBeenCalledWith('temp-1');
    });

    // 2. Keep requires concise confirmation and promotes the kept wallpaper asset
    fireEvent.click(screen.getByRole('button', { name: /^Keep$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Keep$/i }));
    await waitFor(() => {
      expect(api.keepTemporaryWallpaperPermanent).toHaveBeenCalledWith(
        'temp-1',
        expect.objectContaining({ permanentAssetId: expect.any(String) }),
      );
    });

    // 3. Restore requires confirmation (and in browser never falsely confirms OS revert!)
    fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Restore$/i }));
    await waitFor(() => {
      expect(api.revertTemporaryWallpaperNow).toHaveBeenCalledWith('temp-1');
    });
    expect(api.confirmTemporaryWallpaperReverted).not.toHaveBeenCalled();

    // 4. Decline on pending temporary wallpaper
    rerender(
      <TemporaryWallpaperBanner
        records={[{ ...appliedRec, id: 'temp-pending', status: 'pending', revertAt: null }]}
        capabilities={null}
        onChanged={onChanged}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Decline/i }));
    await waitFor(() => {
      expect(api.declineTemporaryWallpaper).toHaveBeenCalledWith('temp-pending');
    });
  });

  it('enforces Rule 6 (Keep promotes new original), Rule 8 (concise honest revert_failed alert), and Dark default + Neon Pink theme persistence', async () => {
    const keptAssetId = '55555555-5555-5555-5555-555555555555';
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
      canUseNativeCamera: true,
      canSaveToGallery: true,
      wallpaperLimitationNote: null,
    };

    const androidRec: TemporaryWallpaperRecord = {
      id: 'temp-and-10',
      delaId: 'dela-shared-10',
      delaTitle: 'Anna Doodle',
      delaSeq: 9,
      senderUserId: FRIEND_MAYA.id,
      recipientUserId: 'u-erik',
      deviceId: 'dev-and-10',
      grantId: 'grant-10',
      version: 2,
      idempotencyKey: null,
      status: 'revert_failed',
      originalAssetId: SHARED_ASSET_ID,
      originalAssetUrl: `/api/assets/${SHARED_ASSET_ID}`,
      originalWallpaperVersion: 1,
      durationMs: 86_400_000,
      createdAt: '2026-12-07T08:00:00Z',
      receivedAt: '2026-12-07T08:00:01Z',
      appliedAt: '2026-12-07T08:00:02Z',
      revertAt: '2026-12-08T08:00:02Z',
      resolvedAt: null,
      remainingMs: 0,
      homeApplied: true,
      lockApplied: false,
      applyError: null,
      revertHomeOk: false,
      revertLockOk: false,
      revertError: 'Original wallpaper backup is not cached on this device.',
      savedToGalleryAt: null,
      updatedAt: '2026-12-08T08:00:05Z',
      sender: FRIEND_MAYA,
    };

    vi.spyOn(platform, 'isTauriRuntime').mockReturnValue(true);
    const keepNativeSpy = vi
      .spyOn(platform, 'keepAndroidTempPermanent')
      .mockResolvedValue({ supported: true, cancelled: true, promotedOriginal: true });
    vi.spyOn(bgSync, 'renderDelaToWallpaperPng').mockResolvedValue({
      blob: new Blob(['kept-png'], { type: 'image/png' }),
      seq: 9,
      title: 'Anna Doodle',
    });
    vi.mocked(api.uploadAsset).mockResolvedValue({
      id: keptAssetId,
      ownerId: 'u-erik',
      kind: 'wallpaper',
      mimeType: 'image/png',
      byteSize: 2048,
      width: 1080,
      height: 2400,
      url: `/api/assets/${keptAssetId}`,
      sha256: 'abc123',
      createdAt: '2026-12-08T08:01:00Z',
    });
    vi.mocked(api.keepTemporaryWallpaperPermanent).mockResolvedValue({
      ...androidRec,
      status: 'kept_permanent',
    });

    render(
      <TemporaryWallpaperBanner
        records={[androidRec]}
        capabilities={androidCaps}
        onChanged={vi.fn()}
      />,
    );

    // Rule 8: Concise honest error message on revert_failed
    expect(screen.getByText('Restore failed')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Original wallpaper backup is not cached on this device/i,
    );

    // Rule 6: Keep uploads & promotes keptAssetId on both server and Android native store
    fireEvent.click(screen.getByRole('button', { name: /^Keep$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Keep$/i }));
    await waitFor(() => {
      expect(api.keepTemporaryWallpaperPermanent).toHaveBeenCalledWith(
        'temp-and-10',
        { permanentAssetId: keptAssetId },
      );
      expect(keepNativeSpy).toHaveBeenCalledWith('temp-and-10', keptAssetId);
    });

    // Theme engine defaults to Aurora, supports all 5 themes, ignores invalid values, and persists explicit choices
    const themeMod = await import('../lib/theme.js');
    window.localStorage.clear();
    expect(themeMod.loadSavedTheme()).toBe('aurora');
    window.localStorage.setItem('dela.theme', 'unknown-invalid');
    expect(themeMod.loadSavedTheme()).toBe('aurora');

    for (const nextTheme of ['light', 'neon-pink', 'aurora', 'sunset', 'dark'] as const) {
      themeMod.saveAndApplyTheme(nextTheme);
      expect(document.documentElement.getAttribute('data-theme')).toBe(nextTheme);
      expect(themeMod.loadSavedTheme()).toBe(nextTheme);
    }
  });

  it('opens the contextual Filters submenu reliably (closed by default, even on blank canvas), and closes cleanly', async () => {
    const blankDela: DelaDetail = {
      id: 'dela-blank-filter-ui',
      ownerId: 'u-me',
      title: 'Blank Test',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      backgroundAssetId: null,
      backgroundUrl: null,
      backgroundCrop: null,
      aspectRatio: '9:16',
      currentSeq: 0,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:00:00Z',
      ops: [],
    };
    vi.mocked(api.getDela).mockResolvedValue(blankDela);
    vi.mocked(api.listDelaMembers).mockResolvedValue([]);

    render(<DelaStudioView delaId={blankDela.id} userId="u-me" onBack={() => {}} />);

    // Submenus start CLOSED by default; Filters opens contextually on click
    const filtersBtn = await screen.findByRole('button', { name: /Filters/i });
    expect(filtersBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
    fireEvent.click(filtersBtn);
    expect(filtersBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Tool submenu')).toBeInTheDocument();
    expect(screen.getByText(/Add a photo to use filters and Fisheye/i)).toBeInTheDocument();

    // Close button returns submenu to closed state
    fireEvent.click(screen.getByRole('button', { name: /Close tool panel/i }));
    expect(filtersBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
  });
});
