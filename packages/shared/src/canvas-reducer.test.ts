import { describe, expect, it } from 'vitest';
import {
  getVisibleCanvasObjects,
  reduceCanvasOps,
  type CanvasOp,
  type StrokeObject,
} from './index.js';

function makeStroke(id: string, authorId: string): StrokeObject {
  return {
    id,
    type: 'stroke',
    authorId,
    brush: 'pen',
    color: '#111111',
    size: 0.01,
    opacity: 1,
    points: [
      { x: 0.1, y: 0.1 },
      { x: 0.4, y: 0.5 },
    ],
    x: 0,
    y: 0,
    scale: 1,
    rotation: 0,
    deleted: false,
  };
}

describe('canvas-reducer', () => {
  it('preserves collaborator B strokes when collaborator A undoes and redoes their own stroke', () => {
    const strokeA = makeStroke('obj-a', 'user-a');
    const strokeB = makeStroke('obj-b', 'user-b');

    const ops: CanvasOp[] = [
      {
        seq: 1,
        opId: 'op-1',
        delaId: 'dela-1',
        actorId: 'user-a',
        clientOpId: 'c-1',
        opType: 'add_object',
        targetObjectId: strokeA.id,
        payload: { object: strokeA },
        createdAt: '2026-12-01T00:00:01Z',
      },
      {
        seq: 2,
        opId: 'op-2',
        delaId: 'dela-1',
        actorId: 'user-b',
        clientOpId: 'c-2',
        opType: 'add_object',
        targetObjectId: strokeB.id,
        payload: { object: strokeB },
        createdAt: '2026-12-01T00:00:02Z',
      },
      // User A undoes only their own stroke via forward delete_object op
      {
        seq: 3,
        opId: 'op-3',
        delaId: 'dela-1',
        actorId: 'user-a',
        clientOpId: 'c-3',
        opType: 'delete_object',
        targetObjectId: strokeA.id,
        payload: {},
        createdAt: '2026-12-01T00:00:03Z',
      },
    ];

    const afterUndo = reduceCanvasOps('dela-1', ops);
    expect(afterUndo.lastSeq).toBe(3);
    expect(getVisibleCanvasObjects(afterUndo).map((o) => o.id)).toEqual(['obj-b']);

    // User A redoes via forward restore_object op
    const afterRedo = reduceCanvasOps('dela-1', [
      ...ops,
      {
        seq: 4,
        opId: 'op-4',
        delaId: 'dela-1',
        actorId: 'user-a',
        clientOpId: 'c-4',
        opType: 'restore_object',
        targetObjectId: strokeA.id,
        payload: {},
        createdAt: '2026-12-01T00:00:04Z',
      },
    ]);
    expect(afterRedo.lastSeq).toBe(4);
    expect(getVisibleCanvasObjects(afterRedo).map((o) => o.id)).toEqual([
      'obj-a',
      'obj-b',
    ]);
  });
});
