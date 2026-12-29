import { describe, expect, it } from 'vitest';
import {
  applyCanvasOp,
  createEmptyCanvasState,
  type EmojiStickerObject,
  type ShapeObject,
  type StrokeObject,
  type TextObject,
} from '@dela/shared';
import {
  ASPECT_SPECS,
  getObjectBounds,
  hitTestTopmostObject,
} from '../lib/canvas-renderer.js';

describe('canvas-renderer geometry & hit-testing', () => {
  it('detects topmost object under pointer and ignores deleted objects', () => {
    let state = createEmptyCanvasState('dela-hit');
    const stroke: StrokeObject = {
      id: 's1',
      type: 'stroke',
      authorId: 'u1',
      brush: 'pen',
      color: '#141517',
      size: 0.015,
      opacity: 1,
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.4, y: 0.2 },
      ],
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    const shape: ShapeObject = {
      id: 'sh1',
      type: 'shape',
      authorId: 'u1',
      shapeKind: 'rect',
      color: '#007aff',
      fillColor: null,
      strokeWidth: 0.01,
      x: 0.45,
      y: 0.45,
      width: 0.2,
      height: 0.2,
      rotation: 0,
      deleted: false,
    };
    const text: TextObject = {
      id: 't1',
      type: 'text',
      authorId: 'u1',
      content: 'Hi Dela',
      color: '#ffffff',
      backgroundColor: '#141517',
      fontFamily: 'sans',
      fontSize: 0.06,
      align: 'center',
      x: 0.55,
      y: 0.55,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    const emoji: EmojiStickerObject = {
      id: 'e1',
      type: 'emoji',
      authorId: 'u1',
      value: '✨',
      x: 0.8,
      y: 0.8,
      scale: 1,
      rotation: 0,
      deleted: false,
    };

    const add = (obj: StrokeObject | ShapeObject | TextObject | EmojiStickerObject, seq: number) => {
      state = applyCanvasOp(state, {
        seq,
        opId: `op-${seq}`,
        delaId: 'dela-hit',
        actorId: 'u1',
        clientOpId: `c-${seq}`,
        opType: 'add_object',
        targetObjectId: obj.id,
        payload: { object: obj },
        createdAt: '2026-12-01T00:00:00Z',
      });
    };

    add(stroke, 1);
    add(shape, 2);
    add(text, 3);
    add(emoji, 4);

    const ratio = ASPECT_SPECS['9:16'].ratio;

    // Hits stroke segment
    expect(hitTestTopmostObject(state, 0.3, 0.2, ratio)?.id).toBe('s1');
    // Text overlaps shape at (0.55, 0.55) and was added later, so text wins
    expect(hitTestTopmostObject(state, 0.55, 0.55, ratio)?.id).toBe('t1');
    // Emoji hit
    expect(hitTestTopmostObject(state, 0.8, 0.8, ratio)?.id).toBe('e1');
    // Empty space returns null
    expect(hitTestTopmostObject(state, 0.05, 0.95, ratio)).toBeNull();

    // Delete text -> same point now hits shape underneath
    state = applyCanvasOp(state, {
      seq: 5,
      opId: 'op-5',
      delaId: 'dela-hit',
      actorId: 'u1',
      clientOpId: 'c-5',
      opType: 'delete_object',
      targetObjectId: 't1',
      payload: {},
      createdAt: '2026-12-01T00:00:01Z',
    });
    expect(hitTestTopmostObject(state, 0.55, 0.55, ratio)?.id).toBe('sh1');

    const bounds = getObjectBounds(shape, ratio);
    expect(bounds.cx).toBeCloseTo(0.55);
    expect(bounds.cy).toBeCloseTo(0.55);
  });
});
