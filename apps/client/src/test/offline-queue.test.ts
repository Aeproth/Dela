import { beforeEach, describe, expect, it } from 'vitest';
import type { CanvasOpInput } from '@pane/shared';
import {
  acknowledgePendingOps,
  clearPendingOps,
  enqueuePendingOps,
  getPendingOps,
} from '../lib/offline-queue.js';

function makeOp(clientOpId: string): CanvasOpInput {
  return {
    opId: `op-${clientOpId}`,
    clientOpId,
    opType: 'delete_object',
    targetObjectId: `obj-${clientOpId}`,
    payload: {},
  };
}

describe('offline-queue', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('queues, deduplicates by clientOpId, acknowledges, and clears per pane', () => {
    expect(getPendingOps('pane-1')).toEqual([]);

    const op1 = makeOp('c-1');
    const op2 = makeOp('c-2');

    enqueuePendingOps('pane-1', [op1, op2]);
    // Re-enqueueing duplicate op1 MUST NOT duplicate
    enqueuePendingOps('pane-1', [op1]);

    expect(getPendingOps('pane-1').map((o) => o.clientOpId)).toEqual(['c-1', 'c-2']);

    // Acknowledge op1 -> only op2 remains
    acknowledgePendingOps('pane-1', ['c-1']);
    expect(getPendingOps('pane-1').map((o) => o.clientOpId)).toEqual(['c-2']);

    // Separate pane queue is unaffected
    enqueuePendingOps('pane-2', [makeOp('c-9')]);
    clearPendingOps('pane-1');
    expect(getPendingOps('pane-1')).toEqual([]);
    expect(getPendingOps('pane-2')).toHaveLength(1);
  });
});
