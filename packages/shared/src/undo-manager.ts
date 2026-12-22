import type {
  BackgroundCrop,
  CanvasObject,
  CanvasOp,
  ImageFilterSettings,
} from './types.js';

export type UndoableAction =
  | {
      kind: 'add_object';
      objectId: string;
    }
  | {
      kind: 'delete_object';
      objectId: string;
    }
  | {
      kind: 'update_object';
      objectId: string;
      prevPatch: Partial<CanvasObject>;
      nextPatch: Partial<CanvasObject>;
    }
  | {
      kind: 'set_background';
      prevBackgroundAssetId: string | null;
      prevBackgroundCrop: BackgroundCrop | null;
      prevBackgroundFilter?: ImageFilterSettings | null;
      prevBackgroundColor?: string | null;
      nextBackgroundAssetId: string | null;
      nextBackgroundCrop: BackgroundCrop | null;
      nextBackgroundFilter?: ImageFilterSettings | null;
      nextBackgroundColor?: string | null;
    }
  | {
      kind: 'reset_blank_canvas';
      prevBackgroundAssetId: string | null;
      prevBackgroundCrop: BackgroundCrop | null;
      prevBackgroundFilter?: ImageFilterSettings | null;
      prevBackgroundColor: string | null;
      nextBackgroundColor: string;
      clearedObjectIds: string[];
    }
  | {
      kind: 'clear_objects';
      objectIds: string[];
    }
  | {
      kind: 'clear_all_edits';
      objectIds: string[];
      backgroundAssetId: string | null;
      prevBackgroundCrop: BackgroundCrop | null;
      prevBackgroundFilter: ImageFilterSettings | null;
      prevBackgroundColor: string | null;
    }
  | {
      kind: 'replace_with_fresh_photo';
      clearedObjectIds: string[];
      prevBackgroundAssetId: string | null;
      prevBackgroundCrop: BackgroundCrop | null;
      prevBackgroundFilter: ImageFilterSettings | null;
      prevBackgroundColor: string | null;
      nextBackgroundAssetId: string;
    };

export interface UndoHistoryState {
  undoStack: UndoableAction[];
  redoStack: UndoableAction[];
}

export function createUndoHistory(): UndoHistoryState {
  return { undoStack: [], redoStack: [] };
}

export function pushUndoAction(
  history: UndoHistoryState,
  action: UndoableAction,
  maxDepth = 100,
): UndoHistoryState {
  const nextUndo = [...history.undoStack, action];
  if (nextUndo.length > maxDepth) {
    nextUndo.splice(0, nextUndo.length - maxDepth);
  }
  return {
    undoStack: nextUndo,
    redoStack: [],
  };
}

export function canUndo(history: UndoHistoryState): boolean {
  return history.undoStack.length > 0;
}

export function canRedo(history: UndoHistoryState): boolean {
  return history.redoStack.length > 0;
}

interface BuildOpParams {
  paneId: string;
  actorId: string;
  createId: () => string;
  now?: string;
}

function makeOp(
  params: BuildOpParams,
  opType: CanvasOp['opType'],
  targetObjectId: string | null,
  payload: Record<string, unknown>,
): CanvasOp {
  return {
    opId: params.createId(),
    paneId: params.paneId,
    actorId: params.actorId,
    clientOpId: params.createId(),
    opType,
    targetObjectId,
    payload,
    createdAt: params.now ?? new Date().toISOString(),
  };
}

/**
 * Generates collaborator-safe forward CanvasOps that undo the user's most recent
 * local action WITHOUT altering or removing other collaborators' work.
 */
export function buildUndoOps(
  history: UndoHistoryState,
  params: BuildOpParams,
): { nextHistory: UndoHistoryState; ops: CanvasOp[] } {
  if (history.undoStack.length === 0) {
    return { nextHistory: history, ops: [] };
  }

  const action = history.undoStack[history.undoStack.length - 1]!;
  const nextHistory: UndoHistoryState = {
    undoStack: history.undoStack.slice(0, -1),
    redoStack: [...history.redoStack, action],
  };

  switch (action.kind) {
    case 'add_object':
      return {
        nextHistory,
        ops: [makeOp(params, 'delete_object', action.objectId, {})],
      };

    case 'delete_object':
      return {
        nextHistory,
        ops: [makeOp(params, 'restore_object', action.objectId, {})],
      };

    case 'update_object':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'update_object', action.objectId, {
            patch: action.prevPatch,
          }),
        ],
      };

    case 'set_background':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.prevBackgroundAssetId,
            backgroundCrop: action.prevBackgroundCrop,
            ...(action.prevBackgroundFilter !== undefined
              ? { backgroundFilter: action.prevBackgroundFilter }
              : {}),
            ...(action.prevBackgroundColor !== undefined
              ? { backgroundColor: action.prevBackgroundColor }
              : {}),
          }),
        ],
      };

    case 'reset_blank_canvas':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.prevBackgroundAssetId,
            backgroundCrop: action.prevBackgroundCrop,
            backgroundFilter: action.prevBackgroundFilter ?? null,
            backgroundColor: action.prevBackgroundColor,
          }),
          ...action.clearedObjectIds.map((id) =>
            makeOp(params, 'restore_object', id, {}),
          ),
        ],
      };

    case 'clear_objects':
      return {
        nextHistory,
        ops: action.objectIds.map((id) =>
          makeOp(params, 'restore_object', id, {}),
        ),
      };

    case 'clear_all_edits':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.backgroundAssetId,
            backgroundCrop: action.prevBackgroundCrop,
            backgroundFilter: action.prevBackgroundFilter,
            backgroundColor: action.prevBackgroundColor,
          }),
          ...action.objectIds.map((id) =>
            makeOp(params, 'restore_object', id, {}),
          ),
        ],
      };

    case 'replace_with_fresh_photo':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.prevBackgroundAssetId,
            backgroundCrop: action.prevBackgroundCrop,
            backgroundFilter: action.prevBackgroundFilter,
            backgroundColor: action.prevBackgroundColor,
          }),
          ...action.clearedObjectIds.map((id) =>
            makeOp(params, 'restore_object', id, {}),
          ),
        ],
      };
  }
}

/**
 * Generates collaborator-safe forward CanvasOps that redo the user's most recently
 * undone local action.
 */
export function buildRedoOps(
  history: UndoHistoryState,
  params: BuildOpParams,
): { nextHistory: UndoHistoryState; ops: CanvasOp[] } {
  if (history.redoStack.length === 0) {
    return { nextHistory: history, ops: [] };
  }

  const action = history.redoStack[history.redoStack.length - 1]!;
  const nextHistory: UndoHistoryState = {
    undoStack: [...history.undoStack, action],
    redoStack: history.redoStack.slice(0, -1),
  };

  switch (action.kind) {
    case 'add_object':
      return {
        nextHistory,
        ops: [makeOp(params, 'restore_object', action.objectId, {})],
      };

    case 'delete_object':
      return {
        nextHistory,
        ops: [makeOp(params, 'delete_object', action.objectId, {})],
      };

    case 'update_object':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'update_object', action.objectId, {
            patch: action.nextPatch,
          }),
        ],
      };

    case 'set_background':
      return {
        nextHistory,
        ops: [
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.nextBackgroundAssetId,
            backgroundCrop: action.nextBackgroundCrop,
            ...(action.nextBackgroundFilter !== undefined
              ? { backgroundFilter: action.nextBackgroundFilter }
              : {}),
            ...(action.nextBackgroundColor !== undefined
              ? { backgroundColor: action.nextBackgroundColor }
              : {}),
          }),
        ],
      };

    case 'reset_blank_canvas':
      return {
        nextHistory,
        ops: [
          ...action.clearedObjectIds.map((id) =>
            makeOp(params, 'delete_object', id, {}),
          ),
          makeOp(params, 'set_background', null, {
            backgroundAssetId: null,
            backgroundCrop: null,
            backgroundFilter: null,
            backgroundColor: action.nextBackgroundColor,
          }),
        ],
      };

    case 'clear_objects':
      return {
        nextHistory,
        ops: action.objectIds.map((id) =>
          makeOp(params, 'delete_object', id, {}),
        ),
      };

    case 'clear_all_edits':
      return {
        nextHistory,
        ops: [
          ...action.objectIds.map((id) =>
            makeOp(params, 'delete_object', id, {}),
          ),
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.backgroundAssetId,
            backgroundCrop: null,
            backgroundFilter: null,
            backgroundColor: action.prevBackgroundColor,
          }),
        ],
      };

    case 'replace_with_fresh_photo':
      return {
        nextHistory,
        ops: [
          ...action.clearedObjectIds.map((id) =>
            makeOp(params, 'delete_object', id, {}),
          ),
          makeOp(params, 'set_background', null, {
            backgroundAssetId: action.nextBackgroundAssetId,
            backgroundCrop: null,
            backgroundFilter: null,
            backgroundColor: null,
          }),
        ],
      };
  }
}
