import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCanvasOp,
  createEmptyCanvasState,
  type CanvasOpInput,
  type PaneDetail,
  type TextObject,
} from '@pane/shared';
import {
  displayBoxToSourceCrop,
  sourceCropToDisplayBox,
} from '../components/studio/CropOverlay.js';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { api } from '../lib/api.js';
import { renderCanvasToContext } from '../lib/canvas-renderer.js';
import * as platform from '../lib/platform.js';

vi.mock('../lib/api.js', () => ({
  api: {
    getPane: vi.fn(),
    appendOps: vi.fn(),
    updatePane: vi.fn(),
    uploadAsset: vi.fn(),
    fetchAssetBlob: vi.fn(),
  },
}));

const MOCK_PANE: PaneDetail = {
  id: 'pane-audit-1',
  ownerId: 'user-1',
  title: 'Audit Canvas',
  kind: 'blank',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 0,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-22T00:00:00Z',
  updatedAt: '2026-12-22T00:00:00Z',
  ops: [],
};

function stubCanvas2D() {
  const fillTextCalls: Array<{ text: string; x: number; y: number; textAlign: string }> = [];
  const ctxMock: Record<string, unknown> = {
    textAlign: 'left',
    textBaseline: 'alphabetic',
    font: '16px sans-serif',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    globalAlpha: 1,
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
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 20 })),
    fillText: vi.fn((text: string, x: number, y: number) => {
      fillTextCalls.push({ text, x, y, textAlign: String(ctxMock.textAlign) });
    }),
  };

  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback, type?: string) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? 'image/png' }));
  });
  return { ctxMock, fillTextCalls };
}

describe('Full Audit Client Regressions (FE-01, FE-03, FE-06)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getPane).mockResolvedValue(MOCK_PANE);
    vi.mocked(api.appendOps).mockImplementation(async (_paneId, ops: CanvasOpInput[]) => ({
      currentSeq: ops.length,
      ops: ops.map((op, idx) => ({
        ...op,
        seq: idx + 1,
        paneId: MOCK_PANE.id,
        actorId: 'user-1',
        createdAt: '2026-12-22T00:00:01Z',
      })),
    }));
  });

  it('FE-03: maps crop boxes accurately between visual display space and source-image space under 90/180/270 rotation and flipX', () => {
    const cases: Array<{ rotation: number; flipX: boolean }> = [
      { rotation: 0, flipX: false },
      { rotation: 0, flipX: true },
      { rotation: 90, flipX: false },
      { rotation: 90, flipX: true },
      { rotation: 180, flipX: false },
      { rotation: 270, flipX: false },
      { rotation: 270, flipX: true },
    ];
    const srcCrop = { x: 0.1, y: 0.2, width: 0.4, height: 0.3 };

    for (const c of cases) {
      const display = sourceCropToDisplayBox({ ...srcCrop, ...c });
      const roundTrip = displayBoxToSourceCrop(display, c.rotation, c.flipX);
      expect(roundTrip.x).toBeCloseTo(srcCrop.x, 5);
      expect(roundTrip.y).toBeCloseTo(srcCrop.y, 5);
      expect(roundTrip.width).toBeCloseTo(srcCrop.width, 5);
      expect(roundTrip.height).toBeCloseTo(srcCrop.height, 5);
    }

    // Specific sanity check: flipX mirrors x -> 1 - x - width
    const flipped = sourceCropToDisplayBox({
      x: 0.1,
      y: 0.2,
      width: 0.4,
      height: 0.3,
      rotation: 0,
      flipX: true,
    });
    expect(flipped.x).toBeCloseTo(0.5, 5);
    expect(flipped.y).toBeCloseTo(0.2, 5);

    // 90 deg CW: source top-left (0.1, 0.2) size (0.4w, 0.3h) maps to display x=1-(0.2+0.3)=0.5, y=0.1, w=0.3, h=0.4
    const rot90 = sourceCropToDisplayBox({
      x: 0.1,
      y: 0.2,
      width: 0.4,
      height: 0.3,
      rotation: 90,
      flipX: false,
    });
    expect(rot90.x).toBeCloseTo(0.5, 5);
    expect(rot90.y).toBeCloseTo(0.1, 5);
    expect(rot90.width).toBeCloseTo(0.3, 5);
    expect(rot90.height).toBeCloseTo(0.4, 5);
  });

  it('FE-06: wraps long text onto multiple lines and shifts horizontal anchor for left/center/right align', () => {
    const { ctxMock, fillTextCalls } = stubCanvas2D();

    function renderWithAlign(align: 'left' | 'center' | 'right') {
      fillTextCalls.length = 0;
      let state = createEmptyCanvasState('pane-text');
      const textObj: TextObject = {
        id: 'txt-wrap',
        type: 'text',
        authorId: 'u1',
        content: 'This is a long caption that should wrap nicely across multiple lines on screen',
        color: '#ffffff',
        backgroundColor: '#141517',
        fontFamily: 'sans',
        fontSize: 0.06,
        align,
        x: 0.5,
        y: 0.5,
        scale: 1,
        rotation: 0,
        deleted: false,
      };
      state = applyCanvasOp(state, {
        seq: 1,
        opId: 'op-t1',
        paneId: 'pane-text',
        actorId: 'u1',
        clientOpId: 'c-t1',
        opType: 'add_object',
        targetObjectId: textObj.id,
        payload: { object: textObj },
        createdAt: '2026-12-22T00:00:00Z',
      });
      renderCanvasToContext(ctxMock as unknown as CanvasRenderingContext2D, 500, 900, state, {
        backgroundImage: null,
        assetImages: new Map(),
        selectedObjectId: null,
        showPhoneSafeZones: false,
      });
      return [...fillTextCalls];
    }

    const leftCalls = renderWithAlign('left');
    const centerCalls = renderWithAlign('center');
    const rightCalls = renderWithAlign('right');

    // Word-wrapping produces multiple rendered lines (maxWidth = 0.86 * 500 = 430px, 78 chars * 20px = 1560px)
    expect(leftCalls.length).toBeGreaterThan(2);
    expect(leftCalls[0]!.textAlign).toBe('left');
    expect(centerCalls[0]!.textAlign).toBe('center');
    expect(rightCalls[0]!.textAlign).toBe('right');
    // Left anchor is negative (-maxLineWidth/2), center is 0, right is positive (+maxLineWidth/2)
    expect(leftCalls[0]!.x).toBeLessThan(0);
    expect(centerCalls[0]!.x).toBe(0);
    expect(rightCalls[0]!.x).toBeGreaterThan(0);
  });

  it('FE-01: HD PNG export delegates to native saveImageToGalleryOrPictures and displays save feedback', async () => {
    stubCanvas2D();
    const saveSpy = vi
      .spyOn(platform, 'saveImageToGalleryOrPictures')
      .mockResolvedValue({
        supported: true,
        saved: true,
        method: 'android-mediastore',
        fileName: 'audit-canvas.png',
      });

    render(
      <PaneStudioView
        paneId={MOCK_PANE.id}
        userId="user-1"
        capabilities={{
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
        }}
        onBack={() => {}}
      />,
    );

    const exportBtn = await screen.findByRole('button', { name: /download png/i });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    expect(saveSpy.mock.calls[0]![0]).toMatchObject({
      fileName: 'audit-canvas.png',
      os: 'android',
    });
    expect(await screen.findByText(/Saved HD PNG to Gallery/i)).toBeInTheDocument();
  });
});
