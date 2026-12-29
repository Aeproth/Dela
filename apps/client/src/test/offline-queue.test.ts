import { beforeEach, describe, expect, it } from 'vitest';
import type { CanvasOpInput } from '@dela/shared';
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

  it('queues, deduplicates by clientOpId, acknowledges, and clears per dela', () => {
    expect(getPendingOps('dela-1')).toEqual([]);

    const op1 = makeOp('c-1');
    const op2 = makeOp('c-2');

    enqueuePendingOps('dela-1', [op1, op2]);
    // Re-enqueueing duplicate op1 MUST NOT duplicate
    enqueuePendingOps('dela-1', [op1]);

    expect(getPendingOps('dela-1').map((o) => o.clientOpId)).toEqual(['c-1', 'c-2']);

    // Acknowledge op1 -> only op2 remains
    acknowledgePendingOps('dela-1', ['c-1']);
    expect(getPendingOps('dela-1').map((o) => o.clientOpId)).toEqual(['c-2']);

    // Separate dela queue is unaffected
    enqueuePendingOps('dela-2', [makeOp('c-9')]);
    clearPendingOps('dela-1');
    expect(getPendingOps('dela-1')).toEqual([]);
    expect(getPendingOps('dela-2')).toHaveLength(1);
  });
});
