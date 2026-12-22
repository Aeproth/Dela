import type {
  BackgroundCrop,
  CanvasObject,
  CanvasOp,
  CanvasState,
  ImageFilterSettings,
} from './types.js';

export function createEmptyCanvasState(paneId: string): CanvasState {
  return {
    paneId,
    lastSeq: 0,
    backgroundAssetId: null,
    backgroundCrop: null,
    backgroundFilter: null,
    backgroundColor: null,
    objects: {},
    objectOrder: [],
  };
}

/**
 * Deterministic pure reducer that folds a CanvasOp into CanvasState.
 * Used identically on server and client so all collaborators converge
 * to the exact same state regardless of local undo/redo or reconnect replay.
 */
export function applyCanvasOp(state: CanvasState, op: CanvasOp): CanvasState {
  const nextSeq =
    typeof op.seq === 'number' && op.seq > state.lastSeq ? op.seq : state.lastSeq;

  switch (op.opType) {
    case 'add_object': {
      const obj = op.payload.object as CanvasObject | undefined;
      if (!obj || typeof obj.id !== 'string') {
        return { ...state, lastSeq: nextSeq };
      }
      const exists = Boolean(state.objects[obj.id]);
      return {
        ...state,
        lastSeq: nextSeq,
        objects: {
          ...state.objects,
          [obj.id]: { ...obj, deleted: false },
        },
        objectOrder: exists ? state.objectOrder : [...state.objectOrder, obj.id],
      };
    }

    case 'update_object': {
      const id = op.targetObjectId;
      if (!id || !state.objects[id]) {
        return { ...state, lastSeq: nextSeq };
      }
      const patch = op.payload.patch as Partial<CanvasObject> | undefined;
      if (!patch || typeof patch !== 'object') {
        return { ...state, lastSeq: nextSeq };
      }
      const existing = state.objects[id];
      const updated = {
        ...existing,
        ...patch,
        id: existing.id,
        type: existing.type,
        authorId: existing.authorId,
      } as CanvasObject;

      return {
        ...state,
        lastSeq: nextSeq,
        objects: {
          ...state.objects,
          [id]: updated,
        },
      };
    }

    case 'delete_object': {
      const id = op.targetObjectId;
      if (!id || !state.objects[id]) {
        return { ...state, lastSeq: nextSeq };
      }
      return {
        ...state,
        lastSeq: nextSeq,
        objects: {
          ...state.objects,
          [id]: { ...state.objects[id], deleted: true },
        },
      };
    }

    case 'restore_object': {
      const id = op.targetObjectId;
      if (!id || !state.objects[id]) {
        return { ...state, lastSeq: nextSeq };
      }
      return {
        ...state,
        lastSeq: nextSeq,
        objects: {
          ...state.objects,
          [id]: { ...state.objects[id], deleted: false },
        },
      };
    }

    case 'set_background': {
      const backgroundAssetId =
        typeof op.payload.backgroundAssetId === 'string'
          ? op.payload.backgroundAssetId
          : null;
      const backgroundCrop = (op.payload.backgroundCrop as BackgroundCrop | null) ?? null;
      const backgroundFilter =
        op.payload.backgroundFilter !== undefined
          ? (op.payload.backgroundFilter as ImageFilterSettings | null)
          : backgroundAssetId === state.backgroundAssetId
            ? state.backgroundFilter ?? null
            : null;
      const backgroundColor =
        op.payload.backgroundColor !== undefined
          ? typeof op.payload.backgroundColor === 'string'
            ? op.payload.backgroundColor
            : null
          : state.backgroundColor ?? null;
      return {
        ...state,
        lastSeq: nextSeq,
        backgroundAssetId,
        backgroundCrop,
        backgroundFilter,
        backgroundColor,
      };
    }

    case 'clear_canvas': {
      const clearedObjects: Record<string, CanvasObject> = {};
      for (const [id, obj] of Object.entries(state.objects)) {
        clearedObjects[id] = { ...obj, deleted: true };
      }
      return {
        ...state,
        lastSeq: nextSeq,
        objects: clearedObjects,
      };
    }

    default:
      return { ...state, lastSeq: nextSeq };
  }
}

export function reduceCanvasOps(paneId: string, ops: CanvasOp[]): CanvasState {
  return ops.reduce(applyCanvasOp, createEmptyCanvasState(paneId));
}

export function getVisibleCanvasObjects(state: CanvasState): CanvasObject[] {
  const indexed: Array<{ obj: CanvasObject; order: number }> = [];
  for (let i = 0; i < state.objectOrder.length; i += 1) {
    const id = state.objectOrder[i]!;
    const obj = state.objects[id];
    if (obj && !obj.deleted) {
      indexed.push({ obj, order: i });
    }
  }
  indexed.sort((a, b) => {
    const za = typeof a.obj.zIndex === 'number' ? a.obj.zIndex : a.order;
    const zb = typeof b.obj.zIndex === 'number' ? b.obj.zIndex : b.order;
    return za !== zb ? za - zb : a.order - b.order;
  });
  return indexed.map((entry) => entry.obj);
}
