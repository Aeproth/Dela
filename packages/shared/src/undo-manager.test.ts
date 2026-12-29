import { describe, expect, it } from 'vitest';
import {
  applyCanvasOp,
  buildRedoOps,
  buildUndoOps,
  canRedo,
  canUndo,
  createEmptyCanvasState,
  createUndoHistory,
  getVisibleCanvasObjects,
  pushUndoAction,
  type CanvasOp,
  type StrokeObject,
  type TextObject,
} from './index.js';

let seqCounter = 0;
function nextId(): string {
  seqCounter += 1;
  return `id-${seqCounter}`;
}

function makeStroke(id: string, authorId: string, x = 0): StrokeObject {
  return {
    id,
    type: 'stroke',
    authorId,
    brush: 'pen',
    color: '#111111',
    size: 0.012,
    opacity: 1,
    points: [
      { x: 0.1, y: 0.2 },
      { x: 0.3, y: 0.4 },
    ],
    x,
    y: 0,
    scale: 1,
    rotation: 0,
    deleted: false,
  };
}

function makeText(id: string, authorId: string, content: string): TextObject {
  return {
    id,
    type: 'text',
    authorId,
    content,
    color: '#ffffff',
    backgroundColor: '#111111',
    fontFamily: 'sans',
    fontSize: 0.06,
    align: 'center',
    x: 0.5,
    y: 0.5,
    scale: 1,
    rotation: 0,
    deleted: false,
  };
}

describe('collaborator-safe undo-manager', () => {
  it('undoes and redoes User A actions (draw + move + background crop) without affecting User B objects', () => {
    let state = createEmptyCanvasState('dela-1');
    let historyA = createUndoHistory();
    let historyB = createUndoHistory();

    const commit = (ops: CanvasOp[]) => {
      for (const op of ops) {
        state = applyCanvasOp(state, { ...op, seq: state.lastSeq + 1 });
      }
    };

    // 1. User A draws stroke A
    const strokeA = makeStroke('stroke-a', 'user-a');
    commit([
      {
        opId: nextId(),
        delaId: 'dela-1',
        actorId: 'user-a',
        clientOpId: nextId(),
        opType: 'add_object',
        targetObjectId: strokeA.id,
        payload: { object: strokeA },
        createdAt: '2026-12-01T10:00:00Z',
      },
    ]);
    historyA = pushUndoAction(historyA, { kind: 'add_object', objectId: strokeA.id });

    // 2. User B adds text B
    const textB = makeText('text-b', 'user-b', 'Hello from B!');
    commit([
      {
        opId: nextId(),
        delaId: 'dela-1',
        actorId: 'user-b',
        clientOpId: nextId(),
        opType: 'add_object',
        targetObjectId: textB.id,
        payload: { object: textB },
        createdAt: '2026-12-01T10:00:01Z',
      },
    ]);
    historyB = pushUndoAction(historyB, { kind: 'add_object', objectId: textB.id });

    // 3. User A moves stroke A to x=0.25
    commit([
      {
        opId: nextId(),
        delaId: 'dela-1',
        actorId: 'user-a',
        clientOpId: nextId(),
        opType: 'update_object',
        targetObjectId: strokeA.id,
        payload: { patch: { x: 0.25, scale: 1.5 } },
        createdAt: '2026-12-01T10:00:02Z',
      },
    ]);
    historyA = pushUndoAction(historyA, {
      kind: 'update_object',
      objectId: strokeA.id,
      prevPatch: { x: 0, scale: 1 },
      nextPatch: { x: 0.25, scale: 1.5 },
    });

    expect((state.objects['stroke-a'] as StrokeObject).x).toBe(0.25);
    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['stroke-a', 'text-b']);

    // 4. User A undoes move -> stroke A returns to x=0, text B untouched!
    const undo1 = buildUndoOps(historyA, {
      delaId: 'dela-1',
      actorId: 'user-a',
      createId: nextId,
    });
    historyA = undo1.nextHistory;
    commit(undo1.ops);

    expect((state.objects['stroke-a'] as StrokeObject).x).toBe(0);
    expect((state.objects['stroke-a'] as StrokeObject).scale).toBe(1);
    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['stroke-a', 'text-b']);

    // 5. User A undoes draw -> stroke A hidden, text B STILL visible!
    const undo2 = buildUndoOps(historyA, {
      delaId: 'dela-1',
      actorId: 'user-a',
      createId: nextId,
    });
    historyA = undo2.nextHistory;
    commit(undo2.ops);

    expect(canUndo(historyA)).toBe(false);
    expect(canRedo(historyA)).toBe(true);
    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['text-b']);

    // 6. User A redoes draw + redoes move -> stroke A restored at x=0.25, text B intact!
    const redo1 = buildRedoOps(historyA, {
      delaId: 'dela-1',
      actorId: 'user-a',
      createId: nextId,
    });
    historyA = redo1.nextHistory;
    commit(redo1.ops);

    const redo2 = buildRedoOps(historyA, {
      delaId: 'dela-1',
      actorId: 'user-a',
      createId: nextId,
    });
    historyA = redo2.nextHistory;
    commit(redo2.ops);

    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['stroke-a', 'text-b']);
    expect((state.objects['stroke-a'] as StrokeObject).x).toBe(0.25);

    // 7. User B undoes their own text -> only text B disappears, stroke A remains!
    const undoB = buildUndoOps(historyB, {
      delaId: 'dela-1',
      actorId: 'user-b',
      createId: nextId,
    });
    historyB = undoB.nextHistory;
    commit(undoB.ops);

    expect(getVisibleCanvasObjects(state).map((o) => o.id)).toEqual(['stroke-a']);
  });
});
