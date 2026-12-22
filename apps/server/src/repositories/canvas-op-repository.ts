import type { CanvasOp, CanvasOpInput } from '@pane/shared';
import type { PaneDatabase } from '../db/database.js';

interface CanvasOpRow {
  seq: number;
  op_id: string;
  pane_id: string;
  actor_id: string;
  client_op_id: string;
  op_type: CanvasOp['opType'];
  target_object_id: string | null;
  payload_json: string;
  created_at: string;
}

function toCanvasOp(row: CanvasOpRow): CanvasOp {
  return {
    seq: row.seq,
    opId: row.op_id,
    paneId: row.pane_id,
    actorId: row.actor_id,
    clientOpId: row.client_op_id,
    opType: row.op_type,
    targetObjectId: row.target_object_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export class CanvasOpRepository {
  constructor(private readonly db: PaneDatabase) {}

  public listOps(paneId: string, afterSeq = 0): CanvasOp[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM canvas_ops
         WHERE pane_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(paneId, afterSeq) as unknown as CanvasOpRow[];
    return rows.map(toCanvasOp);
  }

  public appendBatch(
    paneId: string,
    actorId: string,
    inputs: CanvasOpInput[],
  ): { ops: CanvasOp[]; currentSeq: number } {
    return this.db.transaction(() => {
      const findExisting = this.db.sqlite.prepare(
        `SELECT * FROM canvas_ops
         WHERE pane_id = ? AND actor_id = ? AND client_op_id = ?
         LIMIT 1`,
      );
      const insertOp = this.db.sqlite.prepare(
        `INSERT INTO canvas_ops (
           op_id, pane_id, actor_id, client_op_id, op_type,
           target_object_id, payload_json, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const findBySeq = this.db.sqlite.prepare(
        'SELECT * FROM canvas_ops WHERE seq = ?',
      );
      const updatePaneSeq = this.db.sqlite.prepare(
        'UPDATE panes SET current_seq = MAX(current_seq, ?), updated_at = ? WHERE id = ?',
      );
      const updatePaneBg = this.db.sqlite.prepare(
        `UPDATE panes
         SET background_asset_id = ?, background_crop_json = ?, kind = ?, updated_at = ?
         WHERE id = ?`,
      );

      const committed: CanvasOp[] = [];
      const now = new Date().toISOString();

      for (const input of inputs) {
        // Idempotent replay support (crucial for offline queues & retries)
        const existing = findExisting.get(
          paneId,
          actorId,
          input.clientOpId,
        ) as unknown as CanvasOpRow | undefined;

        if (existing) {
          committed.push(toCanvasOp(existing));
          continue;
        }

        // Enforce server-authoritative authorId on newly added objects
        let sanitizedPayload: Record<string, unknown> = input.payload as Record<
          string,
          unknown
        >;
        if (input.opType === 'add_object') {
          sanitizedPayload = {
            ...input.payload,
            object: {
              ...input.payload.object,
              authorId: actorId,
              deleted: false,
            },
          };
        }

        const result = insertOp.run(
          input.opId,
          paneId,
          actorId,
          input.clientOpId,
          input.opType,
          input.targetObjectId,
          JSON.stringify(sanitizedPayload),
          now,
        );

        const seq = Number(result.lastInsertRowid);
        updatePaneSeq.run(seq, now, paneId);

        if (input.opType === 'set_background') {
          const bgId = input.payload.backgroundAssetId;
          const bgCrop = input.payload.backgroundCrop
            ? JSON.stringify(input.payload.backgroundCrop)
            : null;
          const kind = bgId ? 'wallpaper' : 'blank';
          updatePaneBg.run(bgId, bgCrop, kind, now, paneId);
        }

        const insertedRow = findBySeq.get(seq) as unknown as CanvasOpRow;
        committed.push(toCanvasOp(insertedRow));
      }

      const seqRow = this.db.sqlite
        .prepare('SELECT current_seq FROM panes WHERE id = ?')
        .get(paneId) as { current_seq: number } | undefined;

      return {
        ops: committed,
        currentSeq: seqRow?.current_seq ?? 0,
      };
    });
  }
}
