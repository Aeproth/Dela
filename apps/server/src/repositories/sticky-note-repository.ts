import crypto from 'node:crypto';
import type {
  CreateStickyNoteInput,
  DeliveryMode,
  StickyColorTheme,
  StickyDeliveryStatus,
  StickyNoteRecord,
  StickyNoteType,
  StrokeObject,
  UpdateStickyNoteInput,
} from '@dela/shared';
import type { DelaDatabase } from '../db/database.js';

interface JoinedStickyRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  dela_id: string | null;
  note_type: StickyNoteType;
  text_content: string;
  drawing_ops_json: string | null;
  preview_asset_id: string | null;
  color_theme: StickyColorTheme;
  delivery_mode: DeliveryMode;
  is_read: number;
  read_at: string | null;
  delivered_at: string | null;
  expires_at: string | null;
  created_at: string;
  s_username: string;
  s_display_name: string;
  s_bio: string;
  s_status_text: string;
  s_avatar_asset_id: string | null;
  r_username: string;
  r_display_name: string;
  r_bio: string;
  r_status_text: string;
  r_avatar_asset_id: string | null;
}

function parseStrokes(raw: string | null): StrokeObject[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StrokeObject[]) : [];
  } catch {
    return [];
  }
}

function toStickyRecord(row: JoinedStickyRow): StickyNoteRecord {
  const isRead = row.is_read === 1;
  const deliveryStatus: StickyDeliveryStatus = isRead
    ? 'read'
    : row.delivered_at
      ? 'delivered'
      : 'queued';

  return {
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    delaId: row.dela_id,
    noteType: row.note_type,
    textContent: row.text_content,
    drawingOps: parseStrokes(row.drawing_ops_json),
    previewAssetId: row.preview_asset_id,
    previewUrl: row.preview_asset_id ? `/api/assets/${row.preview_asset_id}` : null,
    colorTheme: row.color_theme,
    deliveryMode: row.delivery_mode,
    deliveryStatus,
    isRead,
    readAt: row.read_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    sender: {
      id: row.sender_id,
      username: row.s_username,
      displayName: row.s_display_name,
      bio: row.s_bio,
      statusText: row.s_status_text,
      avatarAssetId: row.s_avatar_asset_id,
      avatarUrl: row.s_avatar_asset_id ? `/api/assets/${row.s_avatar_asset_id}` : null,
    },
    recipient: {
      id: row.recipient_id,
      username: row.r_username,
      displayName: row.r_display_name,
      bio: row.r_bio,
      statusText: row.r_status_text,
      avatarAssetId: row.r_avatar_asset_id,
      avatarUrl: row.r_avatar_asset_id ? `/api/assets/${row.r_avatar_asset_id}` : null,
    },
  };
}

const JOINED_SELECT = `
  SELECT
    sn.*,
    s.username AS s_username, s.display_name AS s_display_name, s.bio AS s_bio, s.status_text AS s_status_text, s.avatar_asset_id AS s_avatar_asset_id,
    r.username AS r_username, r.display_name AS r_display_name, r.bio AS r_bio, r.status_text AS r_status_text, r.avatar_asset_id AS r_avatar_asset_id
  FROM sticky_notes sn
  JOIN users s ON s.id = sn.sender_id
  JOIN users r ON r.id = sn.recipient_id
`;

export class StickyNoteRepository {
  private readonly now: () => number;

  constructor(private readonly db: DelaDatabase, now?: () => number) {
    this.now = now ?? (() => Date.now());
  }

  public nowMs(): number {
    return this.now();
  }

  public create(
    senderId: string,
    input: CreateStickyNoteInput,
    deliveredImmediately: boolean,
  ): StickyNoteRecord {
    const id = crypto.randomUUID();
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const deliveredAt = deliveredImmediately ? createdAt : null;
    const expiresAt = input.expiresInHours
      ? new Date(nowMs + input.expiresInHours * 3600 * 1000).toISOString()
      : null;

    // Sanitize authorId on every doodle stroke
    const sanitizedStrokes = input.drawingOps.map((stroke) => ({
      ...stroke,
      authorId: senderId,
      deleted: false,
    }));

    const inferredType: StickyNoteType =
      sanitizedStrokes.length > 0 && input.textContent.length > 0
        ? 'mixed'
        : sanitizedStrokes.length > 0
          ? 'drawing'
          : input.noteType;

    this.db.sqlite
      .prepare(
        `INSERT INTO sticky_notes (
           id, sender_id, recipient_id, dela_id, note_type,
           text_content, drawing_ops_json, preview_asset_id, color_theme,
           delivery_mode, is_read, read_at, delivered_at, expires_at, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        senderId,
        input.recipientId,
        input.delaId ?? null,
        inferredType,
        input.textContent,
        sanitizedStrokes.length > 0 ? JSON.stringify(sanitizedStrokes) : null,
        input.previewAssetId ?? null,
        input.colorTheme,
        input.deliveryMode,
        deliveredAt,
        expiresAt,
        createdAt,
      );

    return this.findById(id)!;
  }

  public findById(id: string): StickyNoteRecord | null {
    const row = this.db.sqlite
      .prepare(`${JOINED_SELECT} WHERE sn.id = ? LIMIT 1`)
      .get(id) as unknown as JoinedStickyRow | undefined;
    return row ? toStickyRecord(row) : null;
  }

  /**
   * Fetches a single non-expired, non-blocked sticky note belonging to `recipientId`
   * (used by authenticated Android FCM wakeup fetches) and marks it delivered atomically.
   */
  public findByIdForRecipient(
    id: string,
    recipientId: string,
  ): StickyNoteRecord | null {
    const now = new Date(this.now()).toISOString();
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare(
          `${JOINED_SELECT}
           WHERE sn.id = ?
             AND sn.recipient_id = ?
             AND (sn.expires_at IS NULL OR sn.expires_at > ?)
             AND NOT EXISTS (
               SELECT 1 FROM blocks b
               WHERE (b.blocker_id = sn.sender_id AND b.blocked_id = ?)
                  OR (b.blocker_id = ? AND b.blocked_id = sn.sender_id)
             )
           LIMIT 1`,
        )
        .get(id, recipientId, now, recipientId, recipientId) as unknown as
        | JoinedStickyRow
        | undefined;

      if (!row) return null;

      if (!row.delivered_at) {
        this.db.sqlite
          .prepare(
            `UPDATE sticky_notes
             SET delivered_at = ?
             WHERE id = ? AND recipient_id = ? AND delivered_at IS NULL`,
          )
          .run(now, id, recipientId);
        return toStickyRecord({ ...row, delivered_at: now });
      }

      return toStickyRecord(row);
    });
  }

  public countUnreadInbox(userId: string): number {
    const now = new Date(this.now()).toISOString();
    const row = this.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM sticky_notes sn
         WHERE sn.recipient_id = ?
           AND sn.is_read = 0
           AND (sn.expires_at IS NULL OR sn.expires_at > ?)
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = sn.sender_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = sn.sender_id)
           )`,
      )
      .get(userId, now, userId, userId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listInbox(userId: string): StickyNoteRecord[] {
    const now = new Date(this.now()).toISOString();
    return this.db.transaction(() => {
      const rows = this.db.sqlite
        .prepare(
          `${JOINED_SELECT}
           WHERE sn.recipient_id = ?
             AND (sn.expires_at IS NULL OR sn.expires_at > ?)
             AND NOT EXISTS (
               SELECT 1 FROM blocks b
               WHERE (b.blocker_id = sn.sender_id AND b.blocked_id = ?)
                  OR (b.blocker_id = ? AND b.blocked_id = sn.sender_id)
             )
           ORDER BY sn.created_at DESC
           LIMIT 100`,
        )
        .all(userId, now, userId, userId) as unknown as JoinedStickyRow[];

      // Mark only returned non-expired, non-blocked rows as delivered (H-09)
      const undeliveredIds = rows.filter((r) => r.delivered_at === null).map((r) => r.id);
      if (undeliveredIds.length > 0) {
        const markStmt = this.db.sqlite.prepare(
          'UPDATE sticky_notes SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
        );
        for (const id of undeliveredIds) {
          markStmt.run(now, id);
        }
      }

      return rows.map((r) =>
        r.delivered_at === null ? toStickyRecord({ ...r, delivered_at: now }) : toStickyRecord(r),
      );
    });
  }

  public listSent(userId: string): StickyNoteRecord[] {
    const now = new Date(this.now()).toISOString();
    const rows = this.db.sqlite
      .prepare(
        `${JOINED_SELECT}
         WHERE sn.sender_id = ?
           AND (sn.expires_at IS NULL OR sn.expires_at > ?)
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = sn.recipient_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = sn.recipient_id)
           )
         ORDER BY sn.created_at DESC
         LIMIT 100`,
      )
      .all(userId, now, userId, userId) as unknown as JoinedStickyRow[];

    return rows.map(toStickyRecord);
  }

  public markUndeliveredForRecipient(userId: string): StickyNoteRecord[] {
    const now = new Date(this.now()).toISOString();
    return this.db.transaction(() => {
      const rows = this.db.sqlite
        .prepare(
          `${JOINED_SELECT}
           WHERE sn.recipient_id = ?
             AND sn.delivered_at IS NULL
             AND (sn.expires_at IS NULL OR sn.expires_at > ?)
             AND NOT EXISTS (
               SELECT 1 FROM blocks b
               WHERE (b.blocker_id = sn.sender_id AND b.blocked_id = ?)
                  OR (b.blocker_id = ? AND b.blocked_id = sn.sender_id)
             )
           ORDER BY sn.created_at ASC`,
        )
        .all(userId, now, userId, userId) as unknown as JoinedStickyRow[];

      if (rows.length > 0) {
        const markStmt = this.db.sqlite.prepare(
          `UPDATE sticky_notes SET delivered_at = ?
           WHERE id = ? AND recipient_id = ? AND delivered_at IS NULL`,
        );
        for (const r of rows) {
          markStmt.run(now, r.id, userId);
        }
      }

      return rows.map((r) => toStickyRecord({ ...r, delivered_at: now }));
    });
  }

  public markRead(
    noteId: string,
    recipientId: string,
  ):
    | { ok: true; note: StickyNoteRecord }
    | { ok: false; code: number; error: string } {
    const existing = this.findById(noteId);
    if (!existing) {
      return { ok: false, code: 404, error: 'Sticky note not found' };
    }
    if (existing.recipientId !== recipientId) {
      return {
        ok: false,
        code: 403,
        error: 'Only the recipient can mark a sticky note as read',
      };
    }
    if (existing.expiresAt && Date.parse(existing.expiresAt) <= this.now()) {
      return { ok: false, code: 410, error: 'Sticky note has expired' };
    }
    const blocked = this.db.sqlite
      .prepare(
        `SELECT 1 FROM blocks
         WHERE (blocker_id = ? AND blocked_id = ?)
            OR (blocker_id = ? AND blocked_id = ?)
         LIMIT 1`,
      )
      .get(existing.senderId, recipientId, recipientId, existing.senderId);
    if (blocked) {
      return { ok: false, code: 404, error: 'Sticky note not found' };
    }

    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE sticky_notes
         SET is_read = 1, read_at = COALESCE(read_at, ?), delivered_at = COALESCE(delivered_at, ?)
         WHERE id = ?`,
      )
      .run(now, now, noteId);

    return { ok: true, note: this.findById(noteId)! };
  }

  public update(
    noteId: string,
    senderId: string,
    patch: UpdateStickyNoteInput,
  ):
    | { ok: true; note: StickyNoteRecord }
    | { ok: false; code: number; error: string } {
    const existing = this.findById(noteId);
    if (!existing) {
      return { ok: false, code: 404, error: 'Sticky note not found' };
    }
    if (existing.senderId !== senderId) {
      return {
        ok: false,
        code: 403,
        error: 'Only the sender can edit a sticky note',
      };
    }
    if (existing.expiresAt && Date.parse(existing.expiresAt) <= this.now()) {
      return { ok: false, code: 410, error: 'Expired sticky notes cannot be edited' };
    }

    const nextText =
      patch.textContent !== undefined ? patch.textContent : existing.textContent;
    const nextStrokes =
      patch.drawingOps !== undefined
        ? patch.drawingOps.map((stroke) => ({
            ...stroke,
            authorId: senderId,
            deleted: false,
          }))
        : existing.drawingOps;

    if (nextText.trim().length === 0 && nextStrokes.length === 0) {
      return {
        ok: false,
        code: 400,
        error: 'Sticky note must keep text or a doodle',
      };
    }

    const nextTheme = patch.colorTheme ?? existing.colorTheme;
    const nextDeliveryMode = patch.deliveryMode ?? existing.deliveryMode;
    const inferredType: StickyNoteType =
      nextStrokes.length > 0 && nextText.trim().length > 0
        ? 'mixed'
        : nextStrokes.length > 0
          ? 'drawing'
          : existing.noteType === 'emoji'
            ? 'emoji'
            : 'text';

    this.db.sqlite
      .prepare(
        `UPDATE sticky_notes
         SET note_type = ?, text_content = ?, drawing_ops_json = ?, color_theme = ?, delivery_mode = ?
         WHERE id = ? AND sender_id = ?`,
      )
      .run(
        inferredType,
        nextText,
        nextStrokes.length > 0 ? JSON.stringify(nextStrokes) : null,
        nextTheme,
        nextDeliveryMode,
        noteId,
        senderId,
      );

    return { ok: true, note: this.findById(noteId)! };
  }

  public delete(
    noteId: string,
    userId: string,
  ):
    | { ok: true; note: StickyNoteRecord }
    | { ok: false; code: number; error: string } {
    const existing = this.findById(noteId);
    if (!existing) {
      return { ok: false, code: 404, error: 'Sticky note not found' };
    }
    if (existing.senderId !== userId && existing.recipientId !== userId) {
      return { ok: false, code: 403, error: 'Not authorized to delete this note' };
    }

    this.db.sqlite.prepare('DELETE FROM sticky_notes WHERE id = ?').run(noteId);
    return { ok: true, note: existing };
  }
}
