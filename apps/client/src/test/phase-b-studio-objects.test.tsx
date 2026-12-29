import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyCanvasState,
  type CanvasOpInput,
  type ImageCanvasObject,
  type DelaDetail,
  type StickyCanvasObject,
} from '@dela/shared';
import { DelaStudioView } from '../components/studio/DelaStudioView.js';
import { api } from '../lib/api.js';
import {
  getObjectBounds,
  hitTestObject,
  renderCanvasToContext,
} from '../lib/canvas-renderer.js';

const mockDela: DelaDetail = {
  id: '99999999-9999-4999-8999-999999999999',
  ownerId: 'user-1',
  title: 'Android Surface Dela',
  kind: 'blank',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 0,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-02T15:00:00.000Z',
  updatedAt: '2026-12-02T15:00:00.000Z',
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
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    drawImage: vi.fn(),
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  return ctxMock;
}

describe('Phase B — Independent Sticky Notes & Image Objects in Renderer and Studio', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    stubCanvas2D();
  });

  it('computes bounds, hit-tests rotated sticky & image objects, and renders with safe zones cleanly', () => {
    const sticky: StickyCanvasObject = {
      id: 'st-1',
      type: 'sticky_note',
      authorId: 'user-1',
      title: 'Hello',
      content: 'Pin this to Android home screen!',
      colorTheme: 'lavender',
      backgroundColor: null,
      textColor: null,
      fontFamily: 'handwritten',
      fontSize: 0.036,
      align: 'left',
      doodleStrokes: [
        {
          id: 'd-1',
          type: 'stroke',
          authorId: 'user-1',
          brush: 'pen',
          color: '#291547',
          size: 0.02,
          opacity: 1,
          points: [
            { x: 0.1, y: 0.8 },
            { x: 0.8, y: 0.8 },
          ],
          x: 0,
          y: 0,
          scale: 1,
          rotation: 0,
          deleted: false,
        },
      ],
      imageAssetId: null,
      x: 0.2,
      y: 0.3,
      width: 0.4,
      height: 0.25,
      rotation: 10,
      pinned: true,
      deleted: false,
    };

    const imgObj: ImageCanvasObject = {
      id: 'im-1',
      type: 'image',
      authorId: 'user-1',
      assetId: '44444444-4444-4444-8444-444444444444',
      fit: 'cover',
      borderRadius: 0.08,
      opacity: 1,
      x: 0.5,
      y: 0.6,
      width: 0.35,
      height: 0.2,
      rotation: -8,
      deleted: false,
    };

    const aspect = 9 / 16;
    const stickyBounds = getObjectBounds(sticky, aspect);
    expect(stickyBounds.cx).toBeCloseTo(0.4, 3);
    expect(stickyBounds.cy).toBeCloseTo(0.425, 3);
    expect(hitTestObject(sticky, 0.4, 0.425, aspect)).toBe(true);
    expect(hitTestObject(sticky, 0.02, 0.02, aspect)).toBe(false);
    expect(hitTestObject(imgObj, 0.675, 0.7, aspect)).toBe(true);

    const state = {
      ...createEmptyCanvasState('p-1'),
      objects: { [sticky.id]: sticky, [imgObj.id]: imgObj },
      objectOrder: [sticky.id, imgObj.id],
    };

    const ctxMock = stubCanvas2D();
    const ctx = ctxMock as unknown as CanvasRenderingContext2D;
    expect(() =>
      renderCanvasToContext(ctx, 360, 640, state, {
        backgroundImage: null,
        selectedObjectId: sticky.id,
        showPhoneSafeZones: true,
      }),
    ).not.toThrow();

    const drawnTexts = ctxMock.fillText.mock.calls.map((c) => String(c[0]));
    expect(drawnTexts).toContain('Hello');
    expect(drawnTexts.some((t) => t.includes('Pin this'))).toBe(true);
    expect(drawnTexts).toContain('Lock screen clock');
    expect(drawnTexts).toContain('Home dock');
    expect(ctxMock.clip).toHaveBeenCalled();
    expect(ctxMock.stroke).toHaveBeenCalled();
  });

  it('places, edits without losing geometry, changes theme, and duplicates independent Sticky Notes in Studio', async () => {
    const submittedBatches: CanvasOpInput[][] = [];
    vi.spyOn(api, 'getDela').mockResolvedValue(mockDela);
    vi.spyOn(api, 'appendOps').mockImplementation(async (_id, ops) => {
      submittedBatches.push(ops);
      return {
        ops: ops.map((o, idx) => ({
          ...o,
          seq: submittedBatches.length * 10 + idx,
          delaId: mockDela.id,
          actorId: 'user-1',
          createdAt: new Date().toISOString(),
        })),
        currentSeq: submittedBatches.length * 10,
      };
    });

    render(
      <DelaStudioView delaId={mockDela.id} userId="user-1" onBack={() => {}} />,
    );

    expect(await screen.findByRole('button', { name: 'Text tool' })).toBeInTheDocument();

    // 1. Place a new independent sticky note via Text & Notes submenu
    fireEvent.click(screen.getByRole('button', { name: 'Text tool' }));
    fireEvent.click(screen.getByLabelText(/Add sticky note/i));
    fireEvent.change(screen.getByLabelText(/Header/i), {
      target: { value: 'Morning' },
    });
    fireEvent.change(screen.getByLabelText(/Note Text/i), {
      target: { value: 'Have a great day!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sky' }));
    fireEvent.click(screen.getByRole('button', { name: /Pin on Canvas/i }));

    await waitFor(() => expect(submittedBatches.length).toBeGreaterThanOrEqual(1));
    const addedOp = submittedBatches[0]![0]!;
    expect(addedOp.opType).toBe('add_object');
    if (addedOp.opType === 'add_object' && addedOp.payload.object.type === 'sticky_note') {
      expect(addedOp.payload.object.title).toBe('Morning');
      expect(addedOp.payload.object.content).toBe('Have a great day!');
      expect(addedOp.payload.object.colorTheme).toBe('sky');
      expect(addedOp.payload.object.width).toBeGreaterThan(0.2);
      expect(addedOp.payload.object.height).toBeGreaterThan(0.15);
    } else {
      throw new Error('Expected add_object with type sticky_note');
    }

    // 2. Open Layers submenu to edit the selected sticky note without losing position/size/rotation
    fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit Sticky Note/i }));
    fireEvent.change(screen.getByLabelText(/Note Text/i), {
      target: { value: 'Updated live note!' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Update Sticky Note/i }));

    await waitFor(() => expect(submittedBatches.length).toBeGreaterThanOrEqual(2));
    const editOp = submittedBatches[1]![0]!;
    expect(editOp.opType).toBe('update_object');
    if (editOp.opType === 'update_object') {
      expect(editOp.payload.patch.content).toBe('Updated live note!');
      // Position/width/height/rotation were NOT overwritten
      expect(editOp.payload.patch.x).toBeUndefined();
      expect(editOp.payload.patch.rotation).toBeUndefined();
    }

    // 3. Re-open Layers submenu and duplicate the sticky note to create a second independent note
    fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
    fireEvent.click(screen.getByRole('button', { name: /Duplicate Note/i }));
    await waitFor(() => expect(submittedBatches.length).toBeGreaterThanOrEqual(3));
    const dupOp = submittedBatches[2]![0]!;
    expect(dupOp.opType).toBe('add_object');
    expect(dupOp.targetObjectId).not.toBe(addedOp.targetObjectId);
  });
});
