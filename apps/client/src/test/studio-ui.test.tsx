import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasOpInput, PaneDetail } from '@pane/shared';
import { CropOverlay } from '../components/studio/CropOverlay.js';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { api } from '../lib/api.js';
import { exportCanvasToPngBlob } from '../lib/canvas-renderer.js';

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
  id: 'pane-1',
  ownerId: 'user-1',
  title: 'Weekend Canvas',
  kind: 'blank',
  wallpaperTarget: 'lock',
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
    measureText: vi.fn(() => ({ width: 80 })),
    drawImage: vi.fn(),
  };

  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback, type?: string) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? 'image/png' }));
  });
  return ctxMock;
}

describe('PaneStudioView — Phase 2 Creative Studio Tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getPane).mockResolvedValue(MOCK_PANE);
    let seq = 0;
    vi.mocked(api.appendOps).mockImplementation(async (_paneId, ops: CanvasOpInput[]) => {
      seq += ops.length;
      return {
        currentSeq: seq,
        ops: ops.map((op, idx) => ({
          ...op,
          seq: seq - ops.length + idx + 1,
          paneId: 'pane-1',
          actorId: 'user-1',
          createdAt: '2026-12-01T00:00:01Z',
        })),
      };
    });
    stubCanvas2D();
  });

  it('draws strokes with custom brush/color/thickness, draws arrows, erases, and undoes/redoes cleanly', async () => {
    render(<PaneStudioView paneId="pane-1" userId="user-1" onBack={() => {}} />);
    expect(await screen.findByDisplayValue('Weekend Canvas')).toBeInTheDocument();

    const canvas = screen.getByLabelText('Interactive Pane drawing canvas');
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

    // Open Draw submenu (submenus start closed by default in minimalist Studio)
    expect(screen.queryByLabelText('Tool submenu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Draw tool' }));

    // Select Neon brush + Apple Blue swatch + adjust thickness
    fireEvent.click(screen.getByRole('button', { name: 'Neon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Brush color #007aff' }));
    fireEvent.change(screen.getByLabelText(/Thickness/i), {
      target: { value: '0.024' },
    });

    // Draw stroke via pointer events
    fireEvent.pointerDown(canvas, { clientX: 72, clientY: 128, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 180, clientY: 256, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 180, clientY: 256, pointerId: 1 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(1));
    const strokeOp = vi.mocked(api.appendOps).mock.calls[0]![1][0]!;
    expect(strokeOp.opType).toBe('add_object');
    expect(strokeOp.payload).toMatchObject({
      object: {
        type: 'stroke',
        brush: 'neon',
        color: '#007aff',
        size: 0.024,
      },
    });
    const pts = (strokeOp.payload as { object: { points: Array<{ x: number; y: number }> } }).object.points;
    expect(pts[0]!.x).toBeCloseTo(0.2, 2);
    expect(pts[0]!.y).toBeCloseTo(0.2, 2);
    expect(pts[1]!.x).toBeCloseTo(0.5, 2);
    expect(pts[1]!.y).toBeCloseTo(0.4, 2);

    // Switch to Shapes -> Arrow and drag to create an arrow
    fireEvent.click(screen.getByRole('button', { name: 'Shape tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Arrow' }));
    fireEvent.pointerDown(canvas, { clientX: 36, clientY: 64, pointerId: 2 });
    fireEvent.pointerMove(canvas, { clientX: 144, clientY: 192, pointerId: 2 });
    fireEvent.pointerUp(canvas, { clientX: 144, clientY: 192, pointerId: 2 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(2));
    const arrowOp = vi.mocked(api.appendOps).mock.calls[1]![1][0]!;
    expect(arrowOp.opType).toBe('add_object');
    expect(arrowOp.payload).toMatchObject({
      object: { type: 'shape', shapeKind: 'arrow' },
    });

    // Switch to Eraser inside Draw submenu and click over the stroke midpoint to erase it
    fireEvent.click(screen.getByRole('button', { name: 'Draw tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Eraser tool' }));
    fireEvent.pointerDown(canvas, { clientX: 126, clientY: 192, pointerId: 3 });
    fireEvent.pointerUp(canvas, { clientX: 126, clientY: 192, pointerId: 3 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(3));
    const eraseOp = vi.mocked(api.appendOps).mock.calls[2]![1][0]!;
    expect(eraseOp.opType).toBe('delete_object');

    // Undo the erase -> MUST restore the erased object!
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(4));
    expect(vi.mocked(api.appendOps).mock.calls[3]![1][0]!.opType).toBe(
      'restore_object',
    );
  });

  it('adds text, emoji, and sticker objects, moves selected object, and handles collaborator-safe Undo/Redo', async () => {
    render(<PaneStudioView paneId="pane-1" userId="user-1" onBack={() => {}} />);
    expect(await screen.findByDisplayValue('Weekend Canvas')).toBeInTheDocument();

    const canvas = screen.getByLabelText('Interactive Pane drawing canvas');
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

    // 1. Add Text Overlay via Text submenu
    fireEvent.click(screen.getByRole('button', { name: 'Text tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add text' }));
    const textarea = await screen.findByLabelText('Message');
    fireEvent.change(textarea, { target: { value: 'Hello Pane!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Place on Canvas' }));

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(1));
    const textCall = vi.mocked(api.appendOps).mock.calls[0]![1][0]!;
    expect(textCall.payload).toMatchObject({
      object: { type: 'text', content: 'Hello Pane!' },
    });

    // 2. Add Emoji and Sticker
    fireEvent.click(screen.getByRole('button', { name: 'Emoji and stickers tool' }));
    fireEvent.click(screen.getByRole('button', { name: '✨' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(2));
    const emojiCall = vi.mocked(api.appendOps).mock.calls[1]![1][0]!;
    expect(emojiCall.payload).toMatchObject({
      object: { type: 'emoji', value: '✨' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Emoji and stickers tool' }));
    fireEvent.click(screen.getByRole('button', { name: /GOOD MORNING/i }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(3));
    const stickerCall = vi.mocked(api.appendOps).mock.calls[2]![1][0]!;
    expect(stickerCall.payload).toMatchObject({
      object: { type: 'sticker', value: 'sticker:gm' },
    });

    // 3. Move the selected sticker by dragging on canvas
    fireEvent.pointerDown(canvas, { clientX: 180, clientY: 320, pointerId: 4 });
    fireEvent.pointerMove(canvas, { clientX: 216, clientY: 384, pointerId: 4 });
    fireEvent.pointerUp(canvas, { clientX: 216, clientY: 384, pointerId: 4 });

    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(4));
    const moveCall = vi.mocked(api.appendOps).mock.calls[3]![1][0]!;
    expect(moveCall.opType).toBe('update_object');
    expect(moveCall.targetObjectId).toBe(stickerCall.targetObjectId);

    // 4. Undo move -> emits inverse update_object; Redo -> restores moved position
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(5));
    expect(vi.mocked(api.appendOps).mock.calls[4]![1][0]!.opType).toBe('update_object');

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => expect(api.appendOps).toHaveBeenCalledTimes(6));
    expect(vi.mocked(api.appendOps).mock.calls[5]![1][0]!.opType).toBe('update_object');
  });

  it('exports high-resolution PNG blobs at full target wallpaper dimensions', async () => {
    const createElSpy = vi.spyOn(document, 'createElement');
    const blob = await exportCanvasToPngBlob(
      {
        paneId: 'pane-1',
        lastSeq: 0,
        backgroundAssetId: null,
        backgroundCrop: null,
        objects: {},
        objectOrder: [],
      },
      '16:9',
      null,
    );

    expect(blob.type).toBe('image/png');
    expect(blob.size).toBeGreaterThan(0);

    const canvasCall = createElSpy.mock.results.find(
      (r) => r.value instanceof HTMLCanvasElement,
    );
    expect(canvasCall).toBeTruthy();
    const offscreen = canvasCall!.value as HTMLCanvasElement;
    expect(offscreen.width).toBe(1920);
    expect(offscreen.height).toBe(1080);
  });

  it('rotates and applies non-destructive photo crops in CropOverlay', () => {
    const onApply = vi.fn();
    render(
      <CropOverlay
        imageSrc="blob:mock-photo"
        initialCrop={null}
        onApply={onApply}
        onCancel={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Rotate 90/i }));
    fireEvent.click(screen.getByRole('button', { name: /Apply Crop/i }));

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 90,
    });
  });
});
