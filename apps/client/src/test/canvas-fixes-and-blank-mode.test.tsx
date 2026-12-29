import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canvasOpInputSchema,
  type CanvasOpInput,
  type DelaDetail,
} from '@dela/shared';
import { DelaStudioView } from '../components/studio/DelaStudioView.js';
import { api } from '../lib/api.js';
import {
  computeContainedRect,
  computeEffectivePhotoRatio,
  exportCanvasToPngBlob,
} from '../lib/canvas-renderer.js';
import {
  enqueuePendingOps,
  getPendingOps,
  pruneInvalidPendingOps,
} from '../lib/offline-queue.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  api: {
    getDela: vi.fn(),
    listDelaMembers: vi.fn().mockResolvedValue([]),
    appendOps: vi.fn(),
    updateDela: vi.fn(),
    uploadAsset: vi.fn(),
    fetchAssetBlob: vi.fn(),
    sendDela: vi.fn(),
  },
}));

const MOCK_DELA: DelaDetail = {
  id: '11111111-1111-4111-8111-111111111111',
  ownerId: 'user-1',
  title: 'Maya',
  kind: 'blank',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 0,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  ops: [],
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
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback, type?: string) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? 'image/png' }));
  });
}

describe('Canvas Bug Fixes, Simplified Menu, Blank Black/White Canvas & Auto Photo Fit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    stubCanvas2D();
    vi.mocked(api.getDela).mockResolvedValue(MOCK_DELA);
    vi.mocked(api.uploadAsset).mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      ownerId: 'user-1',
      kind: 'wallpaper',
      mimeType: 'image/png',
      byteSize: 1024,
      width: 2400,
      height: 1600,
      url: '/api/assets/22222222-2222-4222-8222-222222222222',
      sha256: 'abc',
      createdAt: '2026-12-04T00:00:00Z',
    });
    vi.mocked(api.fetchAssetBlob).mockResolvedValue(
      new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
    );
    let seq = 0;
    vi.mocked(api.appendOps).mockImplementation(async (_delaId, ops: CanvasOpInput[]) => {
      for (const op of ops) {
        const parsed = canvasOpInputSchema.safeParse(op);
        if (!parsed.success) {
          throw new Error(`Invalid canvas operation payload: ${parsed.error.message}`);
        }
      }
      seq += ops.length;
      return {
        currentSeq: seq,
        ops: ops.map((op, idx) => ({
          ...op,
          seq: seq - ops.length + idx + 1,
          delaId: MOCK_DELA.id,
          actorId: 'user-1',
          createdAt: '2026-12-04T00:00:01Z',
        })),
      };
    });
  });

  it('hides format selectors, sync/live badges, and Export text while keeping Photo, Blank, Undo, Redo, and icon-only Download', async () => {
    render(<DelaStudioView delaId={MOCK_DELA.id} userId="user-1" onBack={() => {}} />);
    expect(await screen.findByDisplayValue('Maya')).toBeInTheDocument();

    // Removed controls must NOT exist
    expect(screen.queryByLabelText('Aspect ratio')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Wallpaper target')).not.toBeInTheDocument();
    expect(screen.queryByText(/Portrait|Square|Wallpaper Frame|Phone/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Syncing|Live · Saved/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Export/i)).not.toBeInTheDocument();

    // Kept + new minimalist icon controls MUST exist (submenus closed by default)
    expect(screen.getByRole('button', { name: /Upload photo/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Switch to black background/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Redo' })).toBeInTheDocument();
    const downloadBtn = screen.getByRole('button', { name: /Download PNG/i });
    expect(downloadBtn).toBeInTheDocument();
    expect(downloadBtn.textContent?.trim()).toBe('');
  });

  it('uploads a photo, clamps out-of-bounds pointer strokes cleanly, supports Undo/Redo after upload, and auto-prunes poisoned queue ops', async () => {
    // Seed a poisoned out-of-range op in localStorage to verify self-healing
    enqueuePendingOps(MOCK_DELA.id, [
      {
        opId: 'bad-op',
        clientOpId: 'bad-client-op',
        opType: 'add_object',
        targetObjectId: 'bad-stroke',
        payload: {
          object: {
            id: 'bad-stroke',
            type: 'stroke',
            authorId: 'user-1',
            brush: 'pen',
            color: '#141517',
            size: 0.014,
            opacity: 1,
            points: [{ x: 9.9, y: -4.2, pressure: 0.5 }],
            x: 0,
            y: 0,
            scale: 1,
            rotation: 0,
            deleted: false,
          },
        },
      } as unknown as CanvasOpInput,
    ]);
    expect(getPendingOps(MOCK_DELA.id)).toHaveLength(1);
    expect(pruneInvalidPendingOps(MOCK_DELA.id)).toHaveLength(0);

    const { container } = render(
      <DelaStudioView delaId={MOCK_DELA.id} userId="user-1" onBack={() => {}} />,
    );
    expect(await screen.findByDisplayValue('Maya')).toBeInTheDocument();

    // Upload a photo via the hidden photo input
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'photo.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.appendOps).mock.calls[0]![1][0]!.opType).toBe('set_background');

    // Draw on top of the photo, dragging FAR outside canvas edges -> must stay schema-valid!
    const canvas = screen.getByLabelText('Interactive Dela drawing canvas');
    canvas.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 100,
        width: 300,
        height: 200,
        right: 400,
        bottom: 300,
        x: 100,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;

    fireEvent.pointerDown(canvas, { clientX: 150, clientY: 150, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: -600, clientY: 1200, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: -600, clientY: 1200, pointerId: 1 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(2));
    const strokeOp = vi.mocked(api.appendOps).mock.calls[1]![1][0]!;
    expect(strokeOp.opType).toBe('add_object');
    expect(canvasOpInputSchema.safeParse(strokeOp).success).toBe(true);

    // Undo stroke, then Undo photo upload, then Redo photo upload cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.appendOps).mock.calls[2]![1][0]!.opType).toBe('delete_object');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(4));
    expect(vi.mocked(api.appendOps).mock.calls[3]![1][0]!.opType).toBe('set_background');

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(5));
    expect(vi.mocked(api.appendOps).mock.calls[4]![1][0]!.opType).toBe('set_background');
  });

  it('creates a blank black canvas with white pen, switches to white canvas with black pen, and allows manual pen color override', async () => {
    render(<DelaStudioView delaId={MOCK_DELA.id} userId="user-1" onBack={() => {}} />);
    expect(await screen.findByDisplayValue('Maya')).toBeInTheDocument();

    const canvas = screen.getByLabelText('Interactive Dela drawing canvas');
    canvas.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 300,
        height: 500,
        right: 300,
        bottom: 500,
        x: 0,
        y: 0,
        toJSON: () => {},
      }) as DOMRect;

    // 1. Single-tap Black/White toggle -> black background + automatic white pen
    fireEvent.click(screen.getByRole('button', { name: /Switch to black background/i }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.appendOps).mock.calls[0]![1][0]!).toMatchObject({
      opType: 'set_background',
      payload: {
        backgroundAssetId: null,
        backgroundCrop: null,
        backgroundColor: '#000000',
      },
    });

    fireEvent.pointerDown(canvas, { clientX: 60, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 200, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 120, clientY: 200, pointerId: 1 });
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.appendOps).mock.calls[1]![1][0]!.payload).toMatchObject({
      object: { type: 'stroke', color: '#ffffff' },
    });

    // 2. Single-tap toggle again -> White background + automatic dark pen
    fireEvent.click(screen.getByRole('button', { name: /Switch to white background/i }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.appendOps).mock.calls[2]![1][0]!).toMatchObject({
      opType: 'set_background',
      payload: {
        backgroundAssetId: null,
        backgroundColor: '#ffffff',
      },
    });

    fireEvent.pointerDown(canvas, { clientX: 80, clientY: 120, pointerId: 2 });
    fireEvent.pointerMove(canvas, { clientX: 140, clientY: 220, pointerId: 2 });
    fireEvent.pointerUp(canvas, { clientX: 140, clientY: 220, pointerId: 2 });
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(4));
    expect(vi.mocked(api.appendOps).mock.calls[3]![1][0]!.payload).toMatchObject({
      object: { type: 'stroke', color: '#141517' },
    });

    // 3. Manual color override still works afterwards via Draw submenu
    fireEvent.click(screen.getByRole('button', { name: 'Draw tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Brush color #007aff' }));
    fireEvent.pointerDown(canvas, { clientX: 90, clientY: 130, pointerId: 3 });
    fireEvent.pointerMove(canvas, { clientX: 160, clientY: 230, pointerId: 3 });
    fireEvent.pointerUp(canvas, { clientX: 160, clientY: 230, pointerId: 3 });
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(5));
    expect(vi.mocked(api.appendOps).mock.calls[4]![1][0]!.payload).toMatchObject({
      object: { type: 'stroke', color: '#007aff' },
    });
  });

  it('auto-adapts exported PNG and contained rect to original photo proportions without stretching', async () => {
    const mockPhoto = {
      naturalWidth: 3000,
      naturalHeight: 2000,
      width: 3000,
      height: 2000,
    } as HTMLImageElement;

    expect(computeEffectivePhotoRatio(mockPhoto, null)).toBeCloseTo(1.5, 4);
    expect(
      computeEffectivePhotoRatio(mockPhoto, {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        rotation: 90,
      }),
    ).toBeCloseTo(2 / 3, 4);

    // Fitting a 3:2 landscape photo inside a 1080x2400 portrait phone preserves 3:2 inside centered rect
    const rect = computeContainedRect(1080, 2400, 1.5);
    expect(rect.w).toBeCloseTo(1080, 1);
    expect(rect.h).toBeCloseTo(720, 1);
    expect(rect.x).toBe(0);
    expect(rect.y).toBeCloseTo(840, 1);

    const createElSpy = vi.spyOn(document, 'createElement');
    await exportCanvasToPngBlob(
      {
        delaId: MOCK_DELA.id,
        lastSeq: 1,
        backgroundAssetId: '22222222-2222-4222-8222-222222222222',
        backgroundCrop: null,
        backgroundColor: null,
        objects: {},
        objectOrder: [],
      },
      '9:16',
      mockPhoto,
    );
    const canvasCall = createElSpy.mock.results.find(
      (r) => r.value instanceof HTMLCanvasElement,
    );
    const offscreen = canvasCall!.value as HTMLCanvasElement;
    // Matches 3:2 photo aspect (1920x1280) instead of forcing 9:16!
    expect(offscreen.width).toBe(1920);
    expect(offscreen.height).toBe(1280);
  });
});
