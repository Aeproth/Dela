import { describe, expect, it } from 'vitest';
import { reduceCanvasOps } from './canvas-reducer.js';
import { canvasObjectSchema } from './schemas.js';
import {
  SURFACE_RENDER_SPEC_VERSION,
  buildSurfaceRenderDocument,
  collectReferencedAssetIds,
} from './surface-spec.js';
import type { CanvasOp, ImageCanvasObject, StickyCanvasObject } from './types.js';
import {
  buildRedoOps,
  buildUndoOps,
  createUndoHistory,
  pushUndoAction,
} from './undo-manager.js';

const ASSET_BG = '11111111-1111-4111-8111-111111111111';
const ASSET_PHOTO = '22222222-2222-4222-8222-222222222222';
const ASSET_STICKY_IMG = '33333333-3333-4333-8333-333333333333';

describe('Phase B — Independent Sticky & Image Canvas Objects + Unified Surface Spec', () => {
  const sticky1: StickyCanvasObject = {
    id: 'sticky-1',
    type: 'sticky_note',
    authorId: 'user-a',
    title: 'Coffee?',
    content: 'Meet at 3pm!',
    colorTheme: 'cream',
    backgroundColor: null,
    textColor: null,
    fontFamily: 'handwritten',
    fontSize: 0.036,
    align: 'left',
    doodleStrokes: [
      {
        id: 'doodle-1',
        type: 'stroke',
        authorId: 'user-a',
        brush: 'pen',
        color: '#1c1917',
        size: 0.02,
        opacity: 1,
        points: [
          { x: 0.1, y: 0.8 },
          { x: 0.9, y: 0.85 },
        ],
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        deleted: false,
      },
    ],
    imageAssetId: ASSET_STICKY_IMG,
    x: 0.12,
    y: 0.25,
    width: 0.42,
    height: 0.24,
    rotation: -4,
    pinned: true,
    deleted: false,
  };

  const photoObj: ImageCanvasObject = {
    id: 'img-1',
    type: 'image',
    authorId: 'user-b',
    assetId: ASSET_PHOTO,
    fit: 'cover',
    borderRadius: 0.08,
    opacity: 0.95,
    x: 0.52,
    y: 0.48,
    width: 0.36,
    height: 0.26,
    rotation: 6,
    deleted: false,
  };

  it('validates StickyCanvasObject and ImageCanvasObject schemas strictly', () => {
    expect(canvasObjectSchema.safeParse(sticky1).success).toBe(true);
    expect(canvasObjectSchema.safeParse(photoObj).success).toBe(true);

    // Reject empty sticky note with no title, content, doodles, or image
    const emptySticky = {
      ...sticky1,
      title: '   ',
      content: '',
      doodleStrokes: [],
      imageAssetId: null,
    };
    expect(canvasObjectSchema.safeParse(emptySticky).success).toBe(false);

    // Reject image object with non-UUID assetId
    expect(
      canvasObjectSchema.safeParse({ ...photoObj, assetId: 'not-a-uuid' }).success,
    ).toBe(false);
  });

  it('updates individual sticky properties without losing position, size, rotation, or doodles, and supports collaborator-safe undo/redo', () => {
    const ops: CanvasOp[] = [
      {
        seq: 1,
        opId: 'op-bg',
        paneId: 'pane-1',
        actorId: 'user-a',
        clientOpId: 'c-bg',
        opType: 'set_background',
        targetObjectId: null,
        payload: { backgroundAssetId: ASSET_BG, backgroundCrop: null },
        createdAt: '2026-12-02T15:00:00.000Z',
      },
      {
        seq: 2,
        opId: 'op-1',
        paneId: 'pane-1',
        actorId: 'user-a',
        clientOpId: 'c-1',
        opType: 'add_object',
        targetObjectId: sticky1.id,
        payload: { object: sticky1 },
        createdAt: '2026-12-02T15:00:01.000Z',
      },
      {
        seq: 3,
        opId: 'op-2',
        paneId: 'pane-1',
        actorId: 'user-b',
        clientOpId: 'c-2',
        opType: 'add_object',
        targetObjectId: photoObj.id,
        payload: { object: photoObj },
        createdAt: '2026-12-02T15:00:02.000Z',
      },
      {
        seq: 4,
        opId: 'op-3',
        paneId: 'pane-1',
        actorId: 'user-a',
        clientOpId: 'c-3',
        opType: 'update_object',
        targetObjectId: sticky1.id,
        payload: {
          patch: {
            x: 0.2,
            y: 0.35,
            width: 0.48,
            height: 0.28,
            rotation: 8,
            content: 'Meet at 4pm instead!',
            colorTheme: 'sky',
          },
        },
        createdAt: '2026-12-02T15:00:03.000Z',
      },
    ];

    const state = reduceCanvasOps('pane-1', ops);
    const updatedSticky = state.objects[sticky1.id] as StickyCanvasObject;
    expect(updatedSticky.x).toBe(0.2);
    expect(updatedSticky.y).toBe(0.35);
    expect(updatedSticky.width).toBe(0.48);
    expect(updatedSticky.height).toBe(0.28);
    expect(updatedSticky.rotation).toBe(8);
    expect(updatedSticky.content).toBe('Meet at 4pm instead!');
    expect(updatedSticky.colorTheme).toBe('sky');
    // Unpatched independent properties stay intact
    expect(updatedSticky.title).toBe('Coffee?');
    expect(updatedSticky.doodleStrokes).toHaveLength(1);
    expect(updatedSticky.imageAssetId).toBe(ASSET_STICKY_IMG);
    expect(updatedSticky.pinned).toBe(true);

    // Undo / Redo restores exact previous sticky state without affecting User B's image object
    let history = createUndoHistory();
    history = pushUndoAction(history, {
      kind: 'update_object',
      objectId: sticky1.id,
      prevPatch: { content: 'Meet at 3pm!', colorTheme: 'cream', rotation: -4 },
      nextPatch: { content: 'Meet at 4pm instead!', colorTheme: 'sky', rotation: 8 },
    });
    let seq = 10;
    const undo = buildUndoOps(history, {
      paneId: 'pane-1',
      actorId: 'user-a',
      createId: () => `u-${seq++}`,
    });
    const afterUndo = reduceCanvasOps('pane-1', [...ops, ...undo.ops]);
    expect((afterUndo.objects[sticky1.id] as StickyCanvasObject).colorTheme).toBe('cream');
    expect((afterUndo.objects[photoObj.id] as ImageCanvasObject).assetId).toBe(ASSET_PHOTO);

    const redo = buildRedoOps(undo.nextHistory, {
      paneId: 'pane-1',
      actorId: 'user-a',
      createId: () => `r-${seq++}`,
    });
    const afterRedo = reduceCanvasOps('pane-1', [...ops, ...undo.ops, ...redo.ops]);
    expect((afterRedo.objects[sticky1.id] as StickyCanvasObject).colorTheme).toBe('sky');

    // Canonical SurfaceRenderDocument for Android Wallpaper vs Android Sticky Board Widget
    const wallDoc = buildSurfaceRenderDocument({
      state,
      aspectRatio: '9:16',
      target: 'android_wallpaper',
    });
    expect(wallDoc.specVersion).toBe(SURFACE_RENDER_SPEC_VERSION);
    expect(wallDoc.background.assetId).toBe(ASSET_BG);
    expect(wallDoc.objects.map((o) => o.id)).toEqual(['sticky-1', 'img-1']);
    expect(wallDoc.referencedAssetIds.sort()).toEqual(
      [ASSET_BG, ASSET_PHOTO, ASSET_STICKY_IMG].sort(),
    );

    const widgetDoc = buildSurfaceRenderDocument({
      state,
      aspectRatio: '9:16',
      target: 'android_sticky_widget',
    });
    expect(widgetDoc.background.assetId).toBeNull();
    expect(widgetDoc.objects.map((o) => o.id)).toEqual(['sticky-1', 'img-1']);
    expect(widgetDoc.referencedAssetIds.sort()).toEqual(
      [ASSET_PHOTO, ASSET_STICKY_IMG].sort(),
    );
    expect(collectReferencedAssetIds(state, false).sort()).toEqual(
      [ASSET_PHOTO, ASSET_STICKY_IMG].sort(),
    );
  });
});
