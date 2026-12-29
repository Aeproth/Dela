import crypto from 'node:crypto';
import type { AssetKind } from '@dela/shared';
import type { DelaDatabase } from '../db/database.js';
import type { MediaStorage } from '../storage/media-storage.js';

function extractAssetIdsFromOpPayload(payloadJson: string): string[] {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    const ids: string[] = [];
    if (typeof payload.backgroundAssetId === 'string' && payload.backgroundAssetId) {
      ids.push(payload.backgroundAssetId);
    }
    const obj = payload.object as Record<string, unknown> | undefined;
    if (obj && typeof obj === 'object') {
      if (typeof obj.assetId === 'string' && obj.assetId) ids.push(obj.assetId);
      if (typeof obj.imageAssetId === 'string' && obj.imageAssetId) {
        ids.push(obj.imageAssetId);
      }
    }
    const patch = payload.patch as Record<string, unknown> | undefined;
    if (patch && typeof patch === 'object') {
      if (typeof patch.assetId === 'string' && patch.assetId) ids.push(patch.assetId);
      if (typeof patch.imageAssetId === 'string' && patch.imageAssetId) {
        ids.push(patch.imageAssetId);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export interface AssetRow {
  id: string;
  owner_id: string;
  kind: AssetKind;
  mime_type: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  storage_key: string;
  sha256: string;
  created_at: string;
}

export class AssetRepository {
  constructor(private readonly db: DelaDatabase) {}

  public create(input: {
    ownerId: string;
    kind: AssetKind;
    mimeType: string;
    byteSize: number;
    width: number;
    height: number;
    storageKey: string;
    sha256: string;
  }): AssetRow {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO assets (id, owner_id, kind, mime_type, byte_size, width, height, storage_key, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.kind,
        input.mimeType,
        input.byteSize,
        input.width,
        input.height,
        input.storageKey,
        input.sha256,
        now,
      );

    return this.findById(id)!;
  }

  public findById(id: string): AssetRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(id) as AssetRow | undefined;
    return row ?? null;
  }

  public getTotalBytesByOwner(ownerId: string): number {
    const row = this.db.sqlite
      .prepare(
        'SELECT COALESCE(SUM(byte_size), 0) AS total_bytes FROM assets WHERE owner_id = ?',
      )
      .get(ownerId) as { total_bytes: number } | undefined;
    return Number(row?.total_bytes ?? 0);
  }

  public linkAssetToDela(delaId: string, assetId: string, addedBy: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO dela_assets (dela_id, asset_id, added_by, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(delaId, assetId, addedBy, now);
  }

  public isAssetLinkedToDela(delaId: string, assetId: string): boolean {
    const row = this.db.sqlite
      .prepare('SELECT 1 FROM dela_assets WHERE dela_id = ? AND asset_id = ? LIMIT 1')
      .get(delaId, assetId);
    return Boolean(row);
  }

  public canUserAccessAsset(asset: AssetRow, requesterId: string): boolean {
    if (asset.owner_id === requesterId) {
      return true;
    }

    // Check bidirectional block first
    const blocked = this.db.sqlite
      .prepare(
        `SELECT 1 FROM blocks
         WHERE (blocker_id = ? AND blocked_id = ?)
            OR (blocker_id = ? AND blocked_id = ?)
         LIMIT 1`,
      )
      .get(asset.owner_id, requesterId, requesterId, asset.owner_id);

    if (blocked) {
      return false;
    }

    if (asset.kind === 'avatar') {
      return true;
    }

    if (asset.kind === 'wallpaper' || asset.kind === 'sticker') {
      // H-01: For assets owned by someone else that belong to `user_shared_wallpapers`,
      // only allow read access while sharing is actively enabled with an accepted friend
      // (or while the requester is the recipient of an active temporary wallpaper baseline).
      const isOwnersSharedWallpaper = Boolean(
        this.db.sqlite
          .prepare(
            `SELECT 1 FROM user_shared_wallpapers WHERE asset_id = ? AND user_id = ? LIMIT 1`,
          )
          .get(asset.id, asset.owner_id),
      );

      // Allow accepted non-blocked friends to read an explicitly shared original wallpaper
      const sharedFriend = this.db.sqlite
        .prepare(
          `SELECT 1 FROM user_shared_wallpapers usw
           JOIN friendships f
             ON ((f.requester_id = usw.user_id AND f.addressee_id = ?)
              OR (f.requester_id = ? AND f.addressee_id = usw.user_id))
            AND f.status = 'accepted'
           WHERE usw.asset_id = ?
             AND usw.sharing_enabled = 1
           LIMIT 1`,
        )
        .get(requesterId, requesterId, asset.id);
      if (sharedFriend) return true;

      // C-01: Allow ONLY the recipient (never the sender!) of a temporary wallpaper to read
      // their own referenced original baseline so senders cannot bypass sharing_enabled=0.
      const tempRef = this.db.sqlite
        .prepare(
          `SELECT 1 FROM temporary_wallpapers
           WHERE original_asset_id = ?
             AND recipient_user_id = ?
             AND status IN ('pending','applied','expired_pending_revert','revert_failed')
           LIMIT 1`,
        )
        .get(asset.id, requesterId);
      if (tempRef) return true;

      if (isOwnersSharedWallpaper) {
        return false;
      }

      const member = this.db.sqlite
        .prepare(
          `SELECT 1 FROM delas p
           JOIN dela_members pm ON pm.dela_id = p.id
           WHERE p.background_asset_id = ? AND pm.user_id = ?
           LIMIT 1`,
        )
        .get(asset.id, requesterId);
      if (member) return true;

      const canvasMember = this.db.sqlite
        .prepare(
          `SELECT 1 FROM dela_assets pa
           JOIN dela_members pm ON pm.dela_id = pa.dela_id
           WHERE pa.asset_id = ? AND pm.user_id = ?
           LIMIT 1`,
        )
        .get(asset.id, requesterId);
      return Boolean(canvasMember);
    }

    if (asset.kind === 'sticky_preview') {
      const nowIso = new Date().toISOString();
      const note = this.db.sqlite
        .prepare(
          `SELECT 1 FROM sticky_notes
           WHERE preview_asset_id = ?
             AND (sender_id = ? OR recipient_id = ?)
             AND (expires_at IS NULL OR expires_at > ?)
           LIMIT 1`,
        )
        .get(asset.id, requesterId, requesterId, nowIso);
      if (note) return true;

      const canvasMember = this.db.sqlite
        .prepare(
          `SELECT 1 FROM dela_assets pa
           JOIN dela_members pm ON pm.dela_id = pa.dela_id
           WHERE pa.asset_id = ? AND pm.user_id = ?
           LIMIT 1`,
        )
        .get(asset.id, requesterId);
      return Boolean(canvasMember);
    }

    return false;
  }

  public isStorageKeyReferenced(storageKey: string): boolean {
    const row = this.db.sqlite
      .prepare('SELECT 1 FROM assets WHERE storage_key = ? LIMIT 1')
      .get(storageKey);
    return Boolean(row);
  }

  public isAssetReferencedAnywhere(assetId: string): boolean {
    const direct = this.db.sqlite
      .prepare(
        `SELECT 1 FROM users WHERE avatar_asset_id = ?
         UNION ALL
         SELECT 1 FROM delas WHERE background_asset_id = ?
         UNION ALL
         SELECT 1 FROM dela_assets WHERE asset_id = ?
         UNION ALL
         SELECT 1 FROM sticky_notes WHERE preview_asset_id = ?
         UNION ALL
         SELECT 1 FROM user_shared_wallpapers WHERE asset_id = ?
         UNION ALL
         SELECT 1 FROM temporary_wallpapers
           WHERE original_asset_id = ?
             AND status IN ('pending','applied','expired_pending_revert','revert_failed')
         LIMIT 1`,
      )
      .get(assetId, assetId, assetId, assetId, assetId, assetId);
    if (direct) return true;

    const opRows = this.db.sqlite
      .prepare(
        `SELECT payload_json FROM canvas_ops
         WHERE payload_json LIKE ?
         LIMIT 25`,
      )
      .all(`%${assetId}%`) as unknown as Array<{ payload_json: string }>;
    for (const row of opRows) {
      if (extractAssetIdsFromOpPayload(row.payload_json).includes(assetId)) {
        return true;
      }
    }
    return false;
  }

  public collectDelaReferencedAssetIds(delaId: string): string[] {
    const ids = new Set<string>();
    const dela = this.db.sqlite
      .prepare('SELECT background_asset_id FROM delas WHERE id = ?')
      .get(delaId) as { background_asset_id: string | null } | undefined;
    if (dela?.background_asset_id) {
      ids.add(dela.background_asset_id);
    }

    const linked = this.db.sqlite
      .prepare('SELECT asset_id FROM dela_assets WHERE dela_id = ?')
      .all(delaId) as unknown as Array<{ asset_id: string }>;
    for (const row of linked) {
      ids.add(row.asset_id);
    }

    const ops = this.db.sqlite
      .prepare('SELECT payload_json FROM canvas_ops WHERE dela_id = ?')
      .all(delaId) as unknown as Array<{ payload_json: string }>;
    for (const row of ops) {
      for (const id of extractAssetIdsFromOpPayload(row.payload_json)) {
        ids.add(id);
      }
    }

    return Array.from(ids);
  }

  /**
   * Atomically deletes any candidate assets that have ZERO remaining references across
   * users, delas, dela_assets, sticky_notes, or canvas_ops, and records their storage keys
   * in `pending_file_deletions` inside the same transaction for crash-safe disk cleanup.
   */
  public purgeUnreferencedAssets(candidateAssetIds: string[]): string[] {
    if (candidateAssetIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(candidateAssetIds));
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      const queuedKeys: string[] = [];
      for (const assetId of uniqueIds) {
        const asset = this.findById(assetId);
        if (!asset) continue;
        if (this.isAssetReferencedAnywhere(assetId)) continue;

        this.db.sqlite.prepare('DELETE FROM assets WHERE id = ?').run(assetId);
        if (!this.isStorageKeyReferenced(asset.storage_key)) {
          this.db.sqlite
            .prepare(
              `INSERT OR IGNORE INTO pending_file_deletions (storage_key, created_at)
               VALUES (?, ?)`,
            )
            .run(asset.storage_key, now);
          queuedKeys.push(asset.storage_key);
        }
      }
      return queuedKeys;
    });
  }

  public listPendingFileDeletions(): string[] {
    const rows = this.db.sqlite
      .prepare('SELECT storage_key FROM pending_file_deletions ORDER BY created_at ASC')
      .all() as unknown as Array<{ storage_key: string }>;
    return rows.map((r) => r.storage_key);
  }

  /**
   * Drains the crash-safe `pending_file_deletions` outbox:
   * - Never deletes a file if any `assets` row still references its `storage_key`.
   * - Removes the outbox row ONLY after `storage.delete()` completes cleanly.
   * - If interrupted or an I/O error occurs, leaves the key queued for the next sweep/startup.
   */
  public async drainPendingFileDeletions(
    storage: MediaStorage,
  ): Promise<{ deletedCount: number; failedKeys: string[] }> {
    const keys = this.listPendingFileDeletions();
    let deletedCount = 0;
    const failedKeys: string[] = [];

    for (const storageKey of keys) {
      if (this.isStorageKeyReferenced(storageKey)) {
        this.db.sqlite
          .prepare('DELETE FROM pending_file_deletions WHERE storage_key = ?')
          .run(storageKey);
        continue;
      }

      try {
        await storage.delete(storageKey);
        this.db.sqlite
          .prepare('DELETE FROM pending_file_deletions WHERE storage_key = ?')
          .run(storageKey);
        deletedCount += 1;
      } catch {
        failedKeys.push(storageKey);
      }
    }

    return { deletedCount, failedKeys };
  }
}
