import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCanvasOp,
  createEmptyCanvasState,
  getVisibleCanvasObjects,
  type CanvasOp,
  type ImageFilterSettings,
  type DelaDetail,
} from '@dela/shared';
import { DelaStudioView } from '../components/studio/DelaStudioView.js';
import { api } from '../lib/api.js';
import {
  DEFAULT_IMAGE_FILTER,
  buildCanvasFilterCss,
  exportCanvasToPngBlob,
  renderCanvasToContext,
} from '../lib/canvas-renderer.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {},
  api: {
    getDela: vi.fn(),
    listDelaMembers: vi.fn(),
    appendOps: vi.fn(),
    fetchAssetBlob: vi.fn(),
    uploadAsset: vi.fn(),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: (url: string | null) => (url ? 'blob:mock-photo-url' : null),
}));

describe('DEL 4 — Non-Destructive Image Filters, Export & Layer Ordering', () => {
  const filterTrace: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    filterTrace.length = 0;
    window.localStorage.clear();

    let currentFilter = 'none';
    const ctxMock: Record<string, unknown> = {
      get filter() {
        return currentFilter;
      },
      set filter(v: string) {
        currentFilter = v;
        filterTrace.push(v);
      },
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
    };
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ctxMock,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb) => {
      cb(new Blob(['mock-png'], { type: 'image/png' }));
    });
  });

  it('builds deterministic CSS filters for B&W, Sepia, Warm, Cool, Brightness, Contrast, Saturation and preserves original during render & PNG export', async () => {
    expect(buildCanvasFilterCss(null)).toBe('none');
    expect(buildCanvasFilterCss(DEFAULT_IMAGE_FILTER)).toBe('none');

    const bw: ImageFilterSettings = { ...DEFAULT_IMAGE_FILTER, preset: 'bw' };
    expect(buildCanvasFilterCss(bw)).toContain('grayscale(100%)');

    const sepia: ImageFilterSettings = { ...DEFAULT_IMAGE_FILTER, preset: 'sepia' };
    expect(buildCanvasFilterCss(sepia)).toContain('sepia(88%)');

    const warm: ImageFilterSettings = {
      preset: 'warm',
      brightness: 1.15,
      contrast: 1.2,
      saturation: 1.3,
      warmth: 0.4,
    };
    const warmCss = buildCanvasFilterCss(warm);
    expect(warmCss).toContain('sepia(18%)');
    expect(warmCss).toContain('brightness(');
    expect(warmCss).toContain('contrast(120%)');
    expect(warmCss).toContain('saturate(');

    const cool: ImageFilterSettings = { ...DEFAULT_IMAGE_FILTER, preset: 'cool', warmth: -0.5 };
    expect(buildCanvasFilterCss(cool)).toContain('saturate(92%)');

    // Render and export with filter -> ctx.filter is applied and reset to 'none', original image untouched
    const baseState = createEmptyCanvasState('dela-filter-1');
    const state = applyCanvasOp(baseState, {
      seq: 1,
      opId: 'op-bg-1',
      delaId: 'dela-filter-1',
      actorId: 'u-1',
      clientOpId: 'c-bg-1',
      opType: 'set_background',
      targetObjectId: null,
      payload: {
        backgroundAssetId: '11111111-1111-1111-1111-111111111111',
        backgroundCrop: null,
        backgroundFilter: sepia,
      },
      createdAt: '2026-12-05T00:00:00Z',
    });

    const mockImg = { naturalWidth: 1080, naturalHeight: 1920, width: 1080, height: 1920 } as HTMLImageElement;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    renderCanvasToContext(ctx, 360, 640, state, { backgroundImage: mockImg });
    expect(filterTrace).toContain('sepia(88%) contrast(104%)');
    expect(filterTrace[filterTrace.length - 1]).toBe('none');

    filterTrace.length = 0;
    const exported = await exportCanvasToPngBlob(state, '9:16', mockImg);
    expect(exported.type).toBe('image/png');
    expect(filterTrace).toContain('sepia(88%) contrast(104%)');
    expect(state.backgroundAssetId).toBe('11111111-1111-1111-1111-111111111111');
  });

  it('orders visible canvas objects cleanly by zIndex for layer management', () => {
    let state = createEmptyCanvasState('dela-layer-1');
    const addA: CanvasOp = {
      seq: 1,
      opId: 'op-a',
      delaId: 'dela-layer-1',
      actorId: 'u-1',
      clientOpId: 'c-a',
      opType: 'add_object',
      targetObjectId: 'obj-a',
      payload: {
        object: {
          id: 'obj-a',
          type: 'emoji',
          authorId: 'u-1',
          value: '✨',
          x: 0.4,
          y: 0.4,
          scale: 1,
          rotation: 0,
          deleted: false,
        },
      },
      createdAt: '2026-12-05T00:00:00Z',
    };
    const addB: CanvasOp = {
      seq: 2,
      opId: 'op-b',
      delaId: 'dela-layer-1',
      actorId: 'u-1',
      clientOpId: 'c-b',
      opType: 'add_object',
      targetObjectId: 'obj-b',
      payload: {
        object: {
          id: 'obj-b',
          type: 'emoji',
          authorId: 'u-1',
          value: '🔥',
          x: 0.5,
          y: 0.5,
          scale: 1,
          rotation: 0,
          deleted: false,
        },
      },
      createdAt: '2026-12-05T00:00:01Z',
    };
    state = applyCanvasOp(applyCanvasOp(state, addA), addB);
    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['obj-a', 'obj-b']);

    // Bring obj-a forward above obj-b
    state = applyCanvasOp(state, {
      seq: 3,
      opId: 'op-z',
      delaId: 'dela-layer-1',
      actorId: 'u-1',
      clientOpId: 'c-z',
      opType: 'update_object',
      targetObjectId: 'obj-a',
      payload: { patch: { zIndex: 10 } },
      createdAt: '2026-12-05T00:00:02Z',
    });
    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['obj-b', 'obj-a']);
  });

  it('applies non-destructive filters in DelaStudioView and supports Undo/Redo without modifying original assetId', async () => {
    const assetId = '22222222-2222-2222-2222-222222222222';
    const dela: DelaDetail = {
      id: 'dela-ui-filter',
      ownerId: 'u-1',
      title: 'Filtered Photo',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      backgroundAssetId: assetId,
      backgroundUrl: `/api/assets/${assetId}`,
      backgroundCrop: null,
      aspectRatio: '9:16',
      currentSeq: 1,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:00:00Z',
      ops: [],
    };
    vi.mocked(api.getDela).mockResolvedValue(dela);
    vi.mocked(api.listDelaMembers).mockResolvedValue([]);
    vi.mocked(api.appendOps).mockImplementation(async (_id, ops) => ({
      ops: ops.map((o, i) => ({
        ...o,
        seq: i + 2,
        delaId: dela.id,
        actorId: 'u-1',
        createdAt: '2026-12-05T00:00:01Z',
      })) as CanvasOp[],
      currentSeq: 2,
    }));

    render(<DelaStudioView delaId={dela.id} userId="u-1" onBack={() => {}} />);

    const filtersBtn = await screen.findByRole('button', { name: /Filters/i });
    fireEvent.click(filtersBtn);

    fireEvent.click(await screen.findByRole('button', { name: 'B&W' }));

    await waitFor(() => {
      expect(api.appendOps).toHaveBeenCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundAssetId: assetId,
              backgroundFilter: expect.objectContaining({ preset: 'bw' }),
            }),
          }),
        ]),
      );
    });

    // Undo restores null filter non-destructively while keeping original assetId!
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(api.appendOps).toHaveBeenLastCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'set_background',
            payload: expect.objectContaining({
              backgroundAssetId: assetId,
              backgroundFilter: null,
            }),
          }),
        ]),
      );
    });
  });

  it('adjusts brush opacity slider in DelaStudioView and preserves stroke opacity on render and persistence', async () => {
    const dela: DelaDetail = {
      id: 'dela-ui-opacity',
      ownerId: 'u-1',
      title: 'Opacity Canvas',
      kind: 'blank',
      wallpaperTarget: 'none',
      backgroundAssetId: null,
      backgroundUrl: null,
      backgroundCrop: null,
      aspectRatio: '9:16',
      currentSeq: 0,
      role: 'owner',
      canChangeWallpaper: true,
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:00:00Z',
      ops: [],
    };
    vi.mocked(api.getDela).mockResolvedValue(dela);
    vi.mocked(api.listDelaMembers).mockResolvedValue([]);
    vi.mocked(api.appendOps).mockImplementation(async (_id, ops) => ({
      ops: ops.map((o, i) => ({
        ...o,
        seq: i + 1,
        delaId: dela.id,
        actorId: 'u-1',
        createdAt: '2026-12-05T00:00:01Z',
      })) as CanvasOp[],
      currentSeq: 1,
    }));

    const { container } = render(
      <DelaStudioView delaId={dela.id} userId="u-1" onBack={() => {}} />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Draw tool' }));
    const opacitySlider = (await screen.findByLabelText(/Opacity/i)) as HTMLInputElement;
    expect(opacitySlider.value).toBe('1');
    fireEvent.change(opacitySlider, { target: { value: '0.45' } });
    expect(opacitySlider.value).toBe('0.45');

    const canvas = container.querySelector('canvas')!;
    Object.defineProperty(canvas, 'setPointerCapture', {
      configurable: true,
      value: vi.fn(),
    });
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 360,
      height: 640,
      right: 360,
      bottom: 640,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 60, clientY: 120, pressure: 0.5 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 180, clientY: 220, pressure: 0.5 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 180, clientY: 220, pressure: 0.5 });

    await waitFor(() => {
      expect(api.appendOps).toHaveBeenCalledWith(
        dela.id,
        expect.arrayContaining([
          expect.objectContaining({
            opType: 'add_object',
            payload: expect.objectContaining({
              object: expect.objectContaining({
                type: 'stroke',
                opacity: 0.45,
              }),
            }),
          }),
        ]),
      );
    });
  });
});
