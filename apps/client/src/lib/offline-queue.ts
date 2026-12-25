import { canvasOpInputSchema, type CanvasOpInput } from '@pane/shared';
import { readStorage, removeStorage, writeStorage } from './storage.js';

const QUEUE_STORAGE_KEY = 'pane.offline.ops.v1';

type QueueMap = Record<string, CanvasOpInput[]>;

function loadQueueMap(): QueueMap {
  const raw = readStorage(QUEUE_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as QueueMap) : {};
  } catch {
    return {};
  }
}

function saveQueueMap(map: QueueMap): void {
  writeStorage(QUEUE_STORAGE_KEY, JSON.stringify(map));
}

export function getPendingOps(paneId: string): CanvasOpInput[] {
  const map = loadQueueMap();
  return map[paneId] ?? [];
}

export function enqueuePendingOps(
  paneId: string,
  ops: CanvasOpInput[],
): CanvasOpInput[] {
  if (ops.length === 0) return getPendingOps(paneId);
  const map = loadQueueMap();
  const existing = map[paneId] ?? [];
  const seen = new Set(existing.map((o) => o.clientOpId));
  const merged = [...existing];
  for (const op of ops) {
    if (!seen.has(op.clientOpId)) {
      seen.add(op.clientOpId);
      merged.push(op);
    }
  }
  map[paneId] = merged;
  saveQueueMap(map);
  return merged;
}

export function acknowledgePendingOps(
  paneId: string,
  ackedClientOpIds: string[],
): CanvasOpInput[] {
  if (ackedClientOpIds.length === 0) return getPendingOps(paneId);
  const ackSet = new Set(ackedClientOpIds);
  const map = loadQueueMap();
  const existing = map[paneId] ?? [];
  const remaining = existing.filter((op) => !ackSet.has(op.clientOpId));
  if (remaining.length === 0) {
    delete map[paneId];
  } else {
    map[paneId] = remaining;
  }
  saveQueueMap(map);
  return remaining;
}

export function clearPendingOps(paneId: string): void {
  const map = loadQueueMap();
  delete map[paneId];
  saveQueueMap(map);
}

export function clearAllPendingOps(): void {
  removeStorage(QUEUE_STORAGE_KEY);
}

/**
 * Validates queued ops against the canonical @pane/shared schema and removes any
 * corrupted/poisoned entries so a single bad op can never block future saves or Send Pane.
 */
export function pruneInvalidPendingOps(paneId: string): CanvasOpInput[] {
  const map = loadQueueMap();
  const existing = map[paneId] ?? [];
  if (existing.length === 0) return [];
  const valid = existing.filter((op) => canvasOpInputSchema.safeParse(op).success);
  if (valid.length !== existing.length) {
    if (valid.length === 0) {
      delete map[paneId];
    } else {
      map[paneId] = valid;
    }
    saveQueueMap(map);
  }
  return valid;
}
