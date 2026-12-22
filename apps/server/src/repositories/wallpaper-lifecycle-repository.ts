import crypto from 'node:crypto';
import {
  TEMPORARY_WALLPAPER_DURATION_MS,
  type ConfirmTempWallpaperApplyInput,
  type ConfirmTempWallpaperRevertInput,
  type FriendSharedWallpaperResponse,
  type PublicDeviceSummary,
  type SharedWallpaperRecord,
  type SharedWallpaperSource,
  type TemporaryWallpaperRecord,
  type TemporaryWallpaperStatus,
} from '@pane/shared';
import type { PaneDatabase } from '../db/database.js';
import { toPublicDeviceSummary, type DeviceRow } from './device-repository.js';
import type { UserRow } from './user-repository.js';

function toPublicProfile(row: UserRow) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    statusText: row.status_text,
    avatarAssetId: row.avatar_asset_id,
    avatarUrl: row.avatar_asset_id ? `/api/assets/${row.avatar_asset_id}` : null,
  };
}

interface SharedWallpaperRow {
  user_id: string;
  asset_id: string;
  sharing_enabled: number;
  version: number;
  source_label: SharedWallpaperSource;
  created_at: string;
  updated_at: string;
}

interface TempWallpaperRow {
  id: string;
  pane_id: string;
  pane_seq: number;
  sender_user_id: string;
  recipient_user_id: string;
  device_id: string;
  grant_id: string | null;
  version: number;
  idempotency_key: string | null;
  status: TemporaryWallpaperStatus;
  original_asset_id: string | null;
  original_wallpaper_version: number;
  duration_ms: number;
  created_at: string;
  received_at: string | null;
  applied_at: string | null;
  revert_at: string | null;
  resolved_at: string | null;
  home_applied: number;
  lock_applied: number;
  apply_error: string | null;
  revert_home_ok: number;
  revert_lock_ok: number;
  revert_error: string | null;
  saved_to_gallery_at: string | null;
  updated_at: string;
}

function toSharedWallpaperRecord(row: SharedWallpaperRow): SharedWallpaperRecord {
  return {
    ownerUserId: row.user_id,
    assetId: row.asset_id,
    assetUrl: `/api/assets/${row.asset_id}`,
    sharingEnabled: row.sharing_enabled === 1,
    version: row.version,
    sourceLabel: row.source_label,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WallpaperLifecycleRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: PaneDatabase,
    now: () => number = () => Date.now(),
  ) {
    this.now = now;
  }

  public nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  public nowMs(): number {
    return this.now();
  }

  // --- Shared Original Wallpaper ---

  public getSharedWallpaper(userId: string): SharedWallpaperRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
      .get(userId) as SharedWallpaperRow | undefined;
    return row ? toSharedWallpaperRecord(row) : null;
  }

  /**
   * Resolves a user's latest active wallpaper asset for accepted-friend circular avatars:
   * - Respects explicit sharing opt-out (`user_shared_wallpapers.sharing_enabled = 0` -> null).
   * - Otherwise picks the most recently updated among:
   *   1) active applied temporary Pane wallpaper background
   *   2) user's shared original wallpaper (`user_shared_wallpapers`)
   *   3) user's personal solo canvas wallpaper (only if no explicit opt-out)
   */
  public resolveLatestActiveWallpaperAsset(
    userId: string,
  ): { assetId: string; sha256: string; updatedAt: string } | null {
    const sharedRow = this.db.sqlite
      .prepare(
        `SELECT usw.asset_id, usw.sharing_enabled, usw.updated_at, a.sha256
         FROM user_shared_wallpapers usw
         JOIN assets a ON a.id = usw.asset_id
         WHERE usw.user_id = ?
         LIMIT 1`,
      )
      .get(userId) as
      | {
          asset_id: string;
          sharing_enabled: number;
          updated_at: string;
          sha256: string;
        }
      | undefined;

    if (sharedRow && sharedRow.sharing_enabled !== 1) {
      return null;
    }

    const candidates: Array<{
      assetId: string;
      sha256: string;
      updatedAt: string;
      priority: number;
    }> = [];

    if (sharedRow) {
      candidates.push({
        assetId: sharedRow.asset_id,
        sha256: sharedRow.sha256,
        updatedAt: sharedRow.updated_at,
        priority: 3,
      });
    }

    const activeTemp = this.db.sqlite
      .prepare(
        `SELECT p.background_asset_id AS asset_id, a.sha256, COALESCE(tw.applied_at, tw.updated_at) AS updated_at
         FROM temporary_wallpapers tw
         JOIN panes p ON p.id = tw.pane_id
         JOIN assets a ON a.id = p.background_asset_id
         WHERE tw.recipient_user_id = ?
           AND tw.status = 'applied'
           AND p.background_asset_id IS NOT NULL
         ORDER BY COALESCE(tw.applied_at, tw.updated_at) DESC, tw.version DESC
         LIMIT 1`,
      )
      .get(userId) as
      | { asset_id: string; sha256: string; updated_at: string }
      | undefined;

    if (activeTemp) {
      candidates.push({
        assetId: activeTemp.asset_id,
        sha256: activeTemp.sha256,
        updatedAt: activeTemp.updated_at,
        priority: 2,
      });
    }

    if (!sharedRow) {
      const personalPane = this.db.sqlite
        .prepare(
          `SELECT p.background_asset_id AS asset_id, a.sha256, p.updated_at
           FROM panes p
           JOIN assets a ON a.id = p.background_asset_id
           WHERE p.owner_id = ?
             AND p.background_asset_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM pane_members pm
               WHERE pm.pane_id = p.id AND pm.user_id != ?
             )
           ORDER BY p.updated_at DESC
           LIMIT 1`,
        )
        .get(userId, userId) as
        | { asset_id: string; sha256: string; updated_at: string }
        | undefined;
      if (personalPane) {
        candidates.push({
          assetId: personalPane.asset_id,
          sha256: personalPane.sha256,
          updatedAt: personalPane.updated_at,
          priority: 1,
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const diff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      if (diff !== 0) return diff;
      return b.priority - a.priority;
    });
    const best = candidates[0]!;
    return {
      assetId: best.assetId,
      sha256: best.sha256,
      updatedAt: best.updatedAt,
    };
  }

  public findByIdempotencyKey(
    idempotencyKey: string,
    deviceId: string,
  ): TemporaryWallpaperRecord | null {
    const scopedIdem = `${idempotencyKey}:${deviceId}`;
    const row = this.db.sqlite
      .prepare('SELECT * FROM temporary_wallpapers WHERE idempotency_key = ?')
      .get(scopedIdem) as TempWallpaperRow | undefined;
    return row ? this.hydrateRecord(row) : null;
  }

  public upsertSharedWallpaper(
    userId: string,
    input: {
      assetId: string;
      sharingEnabled: boolean;
      sourceLabel: SharedWallpaperSource;
    },
  ): {
    record: SharedWallpaperRecord;
    previousAssetId: string | null;
    invalidatedTempIds: string[];
  } {
    const nowIso = this.nowIso();
    return this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
        .get(userId) as SharedWallpaperRow | undefined;

      const assetChanged = !existing || existing.asset_id !== input.assetId;
      let invalidatedTempIds: string[] = [];

      if (!existing) {
        this.db.sqlite
          .prepare(
            `INSERT INTO user_shared_wallpapers (
               user_id, asset_id, sharing_enabled, version, source_label, created_at, updated_at
             ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(
            userId,
            input.assetId,
            input.sharingEnabled ? 1 : 0,
            input.sourceLabel,
            nowIso,
            nowIso,
          );
      } else {
        const nextVersion = existing.version + 1;
        this.db.sqlite
          .prepare(
            `UPDATE user_shared_wallpapers
             SET asset_id = ?,
                 sharing_enabled = ?,
                 version = ?,
                 source_label = ?,
                 updated_at = ?
             WHERE user_id = ?`,
          )
          .run(
            input.assetId,
            input.sharingEnabled ? 1 : 0,
            nextVersion,
            input.sourceLabel,
            nowIso,
            userId,
          );
      }

      // Rule 5: When the user explicitly sets a new permanent original wallpaper,
      // invalidate any in-flight temporary wallpaper revert timers so an older original
      // can NEVER overwrite the user's newly chosen permanent wallpaper.
      if (assetChanged) {
        const activeRows = this.db.sqlite
          .prepare(
            `SELECT id FROM temporary_wallpapers
             WHERE recipient_user_id = ?
               AND status IN ('applied','expired_pending_revert','revert_failed')`,
          )
          .all(userId) as Array<{ id: string }>;
        invalidatedTempIds = activeRows.map((r) => r.id);
        if (invalidatedTempIds.length > 0) {
          this.db.sqlite
            .prepare(
              `UPDATE temporary_wallpapers
               SET status = 'superseded',
                   revert_at = NULL,
                   resolved_at = ?,
                   updated_at = ?
               WHERE recipient_user_id = ?
                 AND status IN ('applied','expired_pending_revert','revert_failed')`,
            )
            .run(nowIso, nowIso, userId);
        }
      }

      const saved = this.db.sqlite
        .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
        .get(userId) as unknown as SharedWallpaperRow;
      return {
        record: toSharedWallpaperRecord(saved),
        previousAssetId:
          existing && existing.asset_id !== input.assetId ? existing.asset_id : null,
        invalidatedTempIds,
      };
    });
  }

  public setSharingEnabled(
    userId: string,
    sharingEnabled: boolean,
  ): SharedWallpaperRecord | null {
    const existing = this.getSharedWallpaper(userId);
    if (!existing) return null;
    const nowIso = this.nowIso();
    this.db.sqlite
      .prepare(
        `UPDATE user_shared_wallpapers
         SET sharing_enabled = ?, updated_at = ?
         WHERE user_id = ?`,
      )
      .run(sharingEnabled ? 1 : 0, nowIso, userId);
    return this.getSharedWallpaper(userId);
  }

  public deleteSharedWallpaper(userId: string): { deleted: boolean; previousAssetId: string | null } {
    const existing = this.getSharedWallpaper(userId);
    if (!existing) return { deleted: false, previousAssetId: null };
    this.db.sqlite
      .prepare('DELETE FROM user_shared_wallpapers WHERE user_id = ?')
      .run(userId);
    return { deleted: true, previousAssetId: existing.assetId };
  }

  public isAssetSharedByFriend(assetId: string, requesterId: string): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT usw.user_id
         FROM user_shared_wallpapers usw
         JOIN friendships f
           ON ((f.requester_id = usw.user_id AND f.addressee_id = ?)
            OR (f.requester_id = ? AND f.addressee_id = usw.user_id))
          AND f.status = 'accepted'
         WHERE usw.asset_id = ?
           AND usw.sharing_enabled = 1
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = usw.user_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = usw.user_id)
           )
         LIMIT 1`,
      )
      .get(requesterId, requesterId, assetId, requesterId, requesterId);
    return Boolean(row);
  }

  public getFriendSharedWallpaper(
    requesterId: string,
    friendUserId: string,
  ): FriendSharedWallpaperResponse | null {
    // Verify accepted friendship + not blocked
    const accepted = this.db.sqlite
      .prepare(
        `SELECT 1 FROM friendships
         WHERE status = 'accepted'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = ? AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = ?)
           )
         LIMIT 1`,
      )
      .get(
        requesterId,
        friendUserId,
        friendUserId,
        requesterId,
        requesterId,
        friendUserId,
        friendUserId,
        requesterId,
      );
    if (!accepted) return null;

    const row = this.db.sqlite
      .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
      .get(friendUserId) as SharedWallpaperRow | undefined;
    if (!row || row.sharing_enabled !== 1) {
      return {
        ownerUserId: friendUserId,
        sharingEnabled: false,
        sharedWallpaper: null,
      };
    }
    return {
      ownerUserId: friendUserId,
      sharingEnabled: true,
      sharedWallpaper: toSharedWallpaperRecord(row),
    };
  }

  // --- 24h Temporary Wallpaper Lifecycle ---

  private hydrateRecord(row: TempWallpaperRow): TemporaryWallpaperRecord {
    const senderRow = this.db.sqlite
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(row.sender_user_id) as UserRow | undefined;
    const paneRow = this.db.sqlite
      .prepare('SELECT title FROM panes WHERE id = ?')
      .get(row.pane_id) as { title: string } | undefined;
    const deviceRow = this.db.sqlite
      .prepare('SELECT * FROM devices WHERE id = ?')
      .get(row.device_id) as DeviceRow | undefined;

    let remainingMs: number | null = null;
    if (
      (row.status === 'applied' || row.status === 'expired_pending_revert') &&
      row.revert_at
    ) {
      const revertEpoch = Date.parse(row.revert_at);
      if (Number.isFinite(revertEpoch)) {
        remainingMs = Math.max(0, revertEpoch - this.now());
      }
    }

    const sender = senderRow
      ? toPublicProfile(senderRow)
      : {
          id: row.sender_user_id,
          username: 'former_user',
          displayName: 'Pane User',
          bio: '',
          statusText: '',
          avatarAssetId: null,
          avatarUrl: null,
        };

    const device: PublicDeviceSummary | null = deviceRow
      ? toPublicDeviceSummary(deviceRow)
      : null;

    return {
      id: row.id,
      paneId: row.pane_id,
      paneTitle: paneRow?.title ?? 'Shared Pane',
      paneSeq: row.pane_seq,
      senderUserId: row.sender_user_id,
      recipientUserId: row.recipient_user_id,
      deviceId: row.device_id,
      grantId: row.grant_id,
      version: row.version,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      originalAssetId: row.original_asset_id,
      originalAssetUrl: row.original_asset_id ? `/api/assets/${row.original_asset_id}` : null,
      originalWallpaperVersion: row.original_wallpaper_version,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
      receivedAt: row.received_at,
      appliedAt: row.applied_at,
      revertAt: row.revert_at,
      resolvedAt: row.resolved_at,
      remainingMs,
      homeApplied: row.home_applied === 1,
      lockApplied: row.lock_applied === 1,
      applyError: row.apply_error,
      revertHomeOk: row.revert_home_ok === 1,
      revertLockOk: row.revert_lock_ok === 1,
      revertError: row.revert_error,
      savedToGalleryAt: row.saved_to_gallery_at,
      updatedAt: row.updated_at,
      sender,
      device,
    };
  }

  /**
   * Transitions any `applied` temporary wallpapers whose trusted server `revert_at` has passed
   * into `expired_pending_revert` so clients & background workers immediately know a revert is due.
   */
  public sweepDueExpirations(recipientUserId?: string): number {
    const nowIso = this.nowIso();
    const res = recipientUserId
      ? this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET status = 'expired_pending_revert', updated_at = ?
             WHERE recipient_user_id = ?
               AND status = 'applied'
               AND revert_at IS NOT NULL
               AND revert_at <= ?`,
          )
          .run(nowIso, recipientUserId, nowIso)
      : this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET status = 'expired_pending_revert', updated_at = ?
             WHERE status = 'applied'
               AND revert_at IS NOT NULL
               AND revert_at <= ?`,
          )
          .run(nowIso, nowIso);
    return Number(res.changes ?? 0);
  }

  public createPendingForSend(input: {
    paneId: string;
    paneSeq: number;
    senderUserId: string;
    recipientUserId: string;
    deviceId: string;
    grantId: string | null;
    idempotencyKey?: string | null;
    durationMs?: number;
  }): TemporaryWallpaperRecord {
    const nowIso = this.nowIso();
    const scopedIdem = input.idempotencyKey
      ? `${input.idempotencyKey}:${input.deviceId}`
      : null;

    return this.db.transaction(() => {
      if (scopedIdem) {
        const existing = this.db.sqlite
          .prepare('SELECT * FROM temporary_wallpapers WHERE idempotency_key = ?')
          .get(scopedIdem) as TempWallpaperRow | undefined;
        if (
          existing &&
          existing.sender_user_id === input.senderUserId &&
          existing.recipient_user_id === input.recipientUserId &&
          existing.device_id === input.deviceId
        ) {
          return this.hydrateRecord(existing);
        }
      }

      const maxRow = this.db.sqlite
        .prepare(
          'SELECT COALESCE(MAX(version), 0) AS max_ver FROM temporary_wallpapers WHERE device_id = ?',
        )
        .get(input.deviceId) as { max_ver: number } | undefined;
      const nextVersion = Number(maxRow?.max_ver ?? 0) + 1;

      const sharedOriginal = this.db.sqlite
        .prepare('SELECT asset_id, version FROM user_shared_wallpapers WHERE user_id = ?')
        .get(input.recipientUserId) as { asset_id: string; version: number } | undefined;

      // Rules 2, 3, 4: If a temporary wallpaper is ALREADY active on this device, ALWAYS preserve
      // the pre-temporary original baseline unless the recipient explicitly updated their permanent
      // original wallpaper to a strictly newer version.
      const existingActive = this.db.sqlite
        .prepare(
          `SELECT original_asset_id, original_wallpaper_version
           FROM temporary_wallpapers
           WHERE device_id = ?
             AND status IN ('applied','expired_pending_revert','revert_failed')
           ORDER BY version DESC
           LIMIT 1`,
        )
        .get(input.deviceId) as
        | { original_asset_id: string | null; original_wallpaper_version: number }
        | undefined;

      let baselineAssetId = sharedOriginal?.asset_id ?? null;
      let baselineVersion = sharedOriginal?.version ?? 0;
      if (existingActive && existingActive.original_asset_id) {
        if (!sharedOriginal || sharedOriginal.version <= existingActive.original_wallpaper_version) {
          baselineAssetId = existingActive.original_asset_id;
          baselineVersion = existingActive.original_wallpaper_version;
        }
      }

      // Supersede any older still-pending unapplied temporary wallpapers for this exact device+pane
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'superseded', resolved_at = ?, updated_at = ?
           WHERE device_id = ?
             AND pane_id = ?
             AND status = 'pending'`,
        )
        .run(nowIso, nowIso, input.deviceId, input.paneId);

      const id = crypto.randomUUID();
      const durationMs = input.durationMs ?? TEMPORARY_WALLPAPER_DURATION_MS;
      this.db.sqlite
        .prepare(
          `INSERT INTO temporary_wallpapers (
             id, pane_id, pane_seq, sender_user_id, recipient_user_id, device_id, grant_id,
             version, idempotency_key, status, original_asset_id, original_wallpaper_version,
             duration_ms, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.paneId,
          input.paneSeq,
          input.senderUserId,
          input.recipientUserId,
          input.deviceId,
          input.grantId,
          nextVersion,
          scopedIdem,
          baselineAssetId,
          baselineVersion,
          durationMs,
          nowIso,
          nowIso,
        );

      const created = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return this.hydrateRecord(created);
    });
  }

  public findById(id: string): TemporaryWallpaperRecord | null {
    this.sweepDueExpirations();
    const row = this.db.sqlite
      .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
      .get(id) as TempWallpaperRow | undefined;
    return row ? this.hydrateRecord(row) : null;
  }

  public findLatestPendingForDevicePane(
    deviceId: string,
    paneId: string,
  ): TemporaryWallpaperRecord | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT * FROM temporary_wallpapers
         WHERE device_id = ? AND pane_id = ? AND status = 'pending'
         ORDER BY version DESC
         LIMIT 1`,
      )
      .get(deviceId, paneId) as TempWallpaperRow | undefined;
    return row ? this.hydrateRecord(row) : null;
  }

  /**
   * Records durable receipt (`received_at`) when a recipient device receives a live
   * `device_surface_update` or fetches pending offline deliveries via `/pending-sync`.
   * Distinct from `confirmApply` (`applied_at`): the delivery remains `pending` until
   * OS wallpaper application is confirmed via `/sync-ack`.
   */
  public markPendingReceived(params: {
    deviceId: string;
    recipientUserId: string;
    paneId?: string;
    tempWallpaperId?: string | null;
  }): TemporaryWallpaperRecord[] {
    const nowIso = this.nowIso();
    return this.db.transaction(() => {
      let rows: TempWallpaperRow[];
      if (params.tempWallpaperId) {
        rows = this.db.sqlite
          .prepare(
            `SELECT * FROM temporary_wallpapers
             WHERE id = ?
               AND device_id = ?
               AND recipient_user_id = ?
               AND status = 'pending'
               AND received_at IS NULL`,
          )
          .all(
            params.tempWallpaperId,
            params.deviceId,
            params.recipientUserId,
          ) as unknown as TempWallpaperRow[];
      } else if (params.paneId) {
        rows = this.db.sqlite
          .prepare(
            `SELECT * FROM temporary_wallpapers
             WHERE device_id = ?
               AND recipient_user_id = ?
               AND pane_id = ?
               AND status = 'pending'
               AND received_at IS NULL`,
          )
          .all(
            params.deviceId,
            params.recipientUserId,
            params.paneId,
          ) as unknown as TempWallpaperRow[];
      } else {
        rows = this.db.sqlite
          .prepare(
            `SELECT * FROM temporary_wallpapers
             WHERE device_id = ?
               AND recipient_user_id = ?
               AND status = 'pending'
               AND received_at IS NULL`,
          )
          .all(params.deviceId, params.recipientUserId) as unknown as TempWallpaperRow[];
      }

      if (rows.length === 0) return [];
      const stmt = this.db.sqlite.prepare(
        `UPDATE temporary_wallpapers
         SET received_at = ?, updated_at = ?
         WHERE id = ? AND received_at IS NULL`,
      );
      const marked: TemporaryWallpaperRecord[] = [];
      for (const row of rows) {
        stmt.run(nowIso, nowIso, row.id);
        marked.push(
          this.hydrateRecord({
            ...row,
            received_at: nowIso,
            updated_at: nowIso,
          }),
        );
      }
      return marked;
    });
  }

  public listForRecipient(
    recipientUserId: string,
    opts?: { deviceId?: string; includeHistory?: boolean },
  ): TemporaryWallpaperRecord[] {
    this.sweepDueExpirations(recipientUserId);
    const activeStatuses = "('pending','applied','expired_pending_revert','revert_failed')";
    const whereStatus = opts?.includeHistory ? '' : `AND status IN ${activeStatuses}`;
    const rows = opts?.deviceId
      ? (this.db.sqlite
          .prepare(
            `SELECT * FROM temporary_wallpapers
             WHERE recipient_user_id = ? AND device_id = ? ${whereStatus}
             ORDER BY version DESC, updated_at DESC
             LIMIT 30`,
          )
          .all(recipientUserId, opts.deviceId) as unknown as TempWallpaperRow[])
      : (this.db.sqlite
          .prepare(
            `SELECT * FROM temporary_wallpapers
             WHERE recipient_user_id = ? ${whereStatus}
             ORDER BY updated_at DESC, version DESC
             LIMIT 30`,
          )
          .all(recipientUserId) as unknown as TempWallpaperRow[]);
    return rows.map((r) => this.hydrateRecord(r));
  }

  /**
   * Authoritative confirmation that the recipient device actually applied (or failed to apply)
   * the temporary wallpaper.
   *
   * - Only `recipient_user_id` may confirm.
   * - If `applied === false`, NO 24-hour timer starts (`applied_at` and `revert_at` remain null).
   * - If `applied === true`, server sets `applied_at = serverNow` and `revert_at = serverNow + 24h`,
   *   superseding older temporary wallpapers on the same device while refusing to downgrade a newer version.
   * - Idempotent: repeated confirmations for an already-applied record return the existing `revert_at`
   *   without resetting or stretching the 24-hour timer.
   */
  public confirmApply(
    id: string,
    actorUserId: string,
    input: ConfirmTempWallpaperApplyInput,
  ):
    | { ok: true; record: TemporaryWallpaperRecord; alreadyApplied: boolean }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as TempWallpaperRow | undefined;
      if (!row) {
        return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
      }
      if (row.recipient_user_id !== actorUserId) {
        return {
          ok: false,
          code: 403,
          error: 'Only the recipient device owner can confirm wallpaper application',
        };
      }

      if (
        row.status === 'declined' ||
        row.status === 'kept_permanent' ||
        row.status === 'reverted' ||
        row.status === 'superseded'
      ) {
        return {
          ok: false,
          code: 409,
          error: `Temporary wallpaper is already finalized (${row.status})`,
        };
      }

      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();

      if (!input.applied) {
        this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET apply_error = ?, received_at = COALESCE(received_at, ?), updated_at = ?
             WHERE id = ?`,
          )
          .run(input.errorMessage ?? 'Device failed to apply wallpaper', nowIso, nowIso, id);
        const updated = this.db.sqlite
          .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
          .get(id) as unknown as TempWallpaperRow;
        return { ok: true, record: this.hydrateRecord(updated), alreadyApplied: false };
      }

      // Idempotent duplicate confirmation: keep original server `applied_at` & `revert_at`
      if (row.status === 'applied' || row.status === 'expired_pending_revert') {
        return { ok: true, record: this.hydrateRecord(row), alreadyApplied: true };
      }

      // Version safety: never allow an older temporary wallpaper to overwrite a newer applied/permanent one
      const newerActive = this.db.sqlite
        .prepare(
          `SELECT id, version FROM temporary_wallpapers
           WHERE device_id = ?
             AND version > ?
             AND status IN ('applied','kept_permanent','expired_pending_revert')
           LIMIT 1`,
        )
        .get(row.device_id, row.version) as { id: string; version: number } | undefined;
      if (newerActive) {
        this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET status = 'superseded', resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, id);
        return {
          ok: false,
          code: 409,
          error: 'A newer wallpaper version is already active on this device',
        };
      }

      // Supersede older temporary wallpapers on the same device so their timers can never overwrite this one
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'superseded', resolved_at = ?, updated_at = ?
           WHERE device_id = ?
             AND id != ?
             AND version < ?
             AND status IN ('pending','applied','expired_pending_revert','revert_failed')`,
        )
        .run(nowIso, nowIso, row.device_id, id, row.version);

      const revertAtIso = new Date(nowMs + row.duration_ms).toISOString();
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'applied',
               received_at = COALESCE(received_at, ?),
               applied_at = ?,
               revert_at = ?,
               home_applied = ?,
               lock_applied = ?,
               apply_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nowIso,
          nowIso,
          revertAtIso,
          input.homeApplied ? 1 : 0,
          input.lockApplied ? 1 : 0,
          input.errorMessage ?? null,
          nowIso,
          id,
        );

      const updated = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return { ok: true, record: this.hydrateRecord(updated), alreadyApplied: false };
    });
  }

  public decline(
    id: string,
    actorUserId: string,
  ):
    | { ok: true; record: TemporaryWallpaperRecord }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as TempWallpaperRow | undefined;
      if (!row) return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
      if (row.recipient_user_id !== actorUserId) {
        return { ok: false, code: 403, error: 'Only the recipient can decline a temporary wallpaper' };
      }
      if (row.status === 'kept_permanent' || row.status === 'reverted') {
        return { ok: false, code: 409, error: `Cannot decline wallpaper in status ${row.status}` };
      }

      const nowIso = this.nowIso();
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'declined',
               applied_at = NULL,
               revert_at = NULL,
               resolved_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, id);

      // Clear pending device_sync_state so declining stops offline catch-up from auto-applying it
      this.db.sqlite
        .prepare(
          `UPDATE device_sync_state
           SET status = 'synced', updated_at = ?
           WHERE device_id = ? AND pane_id = ? AND status = 'pending'`,
        )
        .run(nowIso, row.device_id, row.pane_id);

      const updated = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return { ok: true, record: this.hydrateRecord(updated) };
    });
  }

  public keepPermanent(
    id: string,
    actorUserId: string,
    opts?: { permanentAssetId?: string | null },
  ):
    | {
        ok: true;
        record: TemporaryWallpaperRecord;
        promotedSharedWallpaper: SharedWallpaperRecord | null;
        previousAssetId: string | null;
      }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as TempWallpaperRow | undefined;
      if (!row) return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
      if (row.recipient_user_id !== actorUserId) {
        return {
          ok: false,
          code: 403,
          error: 'Only the recipient can choose to keep a wallpaper permanently',
        };
      }
      if (row.status === 'declined' || row.status === 'reverted') {
        return {
          ok: false,
          code: 409,
          error: `Cannot keep permanent wallpaper in status ${row.status}`,
        };
      }

      const nowIso = this.nowIso();
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'kept_permanent',
               revert_at = NULL,
               resolved_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, id);

      // Supersede any older entries on this device so no old revert job can overwrite permanent choice
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'superseded', revert_at = NULL, resolved_at = ?, updated_at = ?
           WHERE device_id = ?
             AND id != ?
             AND version < ?
             AND status IN ('pending','applied','expired_pending_revert','revert_failed')`,
        )
        .run(nowIso, nowIso, row.device_id, id, row.version);

      // Rule 6: Promote the kept image to become the recipient's NEW permanent original baseline
      // so future temporary sends revert to THIS kept wallpaper (not the old pre-keep original!).
      let promotedSharedWallpaper: SharedWallpaperRecord | null = null;
      let previousAssetId: string | null = null;
      const promotedAssetId = opts?.permanentAssetId?.trim() || null;

      if (promotedAssetId) {
        const existingShared = this.db.sqlite
          .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
          .get(actorUserId) as SharedWallpaperRow | undefined;

        if (!existingShared) {
          // Preserve privacy: do NOT auto-enable friend sharing if user hadn't enabled it before
          this.db.sqlite
            .prepare(
              `INSERT INTO user_shared_wallpapers (
                 user_id, asset_id, sharing_enabled, version, source_label, created_at, updated_at
               ) VALUES (?, ?, 0, 1, 'permanent_pane', ?, ?)`,
            )
            .run(actorUserId, promotedAssetId, nowIso, nowIso);
        } else {
          previousAssetId =
            existingShared.asset_id !== promotedAssetId ? existingShared.asset_id : null;
          this.db.sqlite
            .prepare(
              `UPDATE user_shared_wallpapers
               SET asset_id = ?,
                   version = ?,
                   source_label = 'permanent_pane',
                   updated_at = ?
               WHERE user_id = ?`,
            )
            .run(promotedAssetId, existingShared.version + 1, nowIso, actorUserId);
        }
        const savedShared = this.db.sqlite
          .prepare('SELECT * FROM user_shared_wallpapers WHERE user_id = ?')
          .get(actorUserId) as unknown as SharedWallpaperRow;
        promotedSharedWallpaper = toSharedWallpaperRecord(savedShared);
      }

      const updated = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return {
        ok: true,
        record: this.hydrateRecord(updated),
        promotedSharedWallpaper,
        previousAssetId,
      };
    });
  }

  /**
   * Transitions an active temporary wallpaper into `expired_pending_revert` immediately
   * when the recipient clicks "Restore Original Now".
   * Rule 8: NEVER marks `reverted` until the device confirms real OS restoration via `/confirm-reverted`!
   */
  public requestImmediateRevert(
    id: string,
    actorUserId: string,
  ):
    | { ok: true; record: TemporaryWallpaperRecord }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as TempWallpaperRow | undefined;
      if (!row) return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
      if (row.recipient_user_id !== actorUserId) {
        return {
          ok: false,
          code: 403,
          error: 'Only the recipient can restore their original wallpaper',
        };
      }
      if (row.status === 'kept_permanent' || row.status === 'reverted' || row.status === 'superseded' || row.status === 'declined') {
        return { ok: true, record: this.hydrateRecord(row) };
      }
      const nowIso = this.nowIso();
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'expired_pending_revert',
               revert_at = ?,
               revert_error = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, id);
      const updated = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return { ok: true, record: this.hydrateRecord(updated) };
    });
  }

  public confirmReverted(
    id: string,
    actorUserId: string,
    input: ConfirmTempWallpaperRevertInput,
  ):
    | {
        ok: true;
        record: TemporaryWallpaperRecord;
        staleIgnored: boolean;
        staleReason?: string;
      }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const row = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as TempWallpaperRow | undefined;
      if (!row) return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
      if (row.recipient_user_id !== actorUserId) {
        return {
          ok: false,
          code: 403,
          error: 'Only the recipient can confirm wallpaper revert',
        };
      }

      if (row.status === 'kept_permanent') {
        return {
          ok: true,
          record: this.hydrateRecord(row),
          staleIgnored: true,
          staleReason: 'Wallpaper was kept permanently by recipient',
        };
      }
      if (row.status === 'reverted' || row.status === 'superseded') {
        return {
          ok: true,
          record: this.hydrateRecord(row),
          staleIgnored: true,
          staleReason: `Already ${row.status}`,
        };
      }

      const nowIso = this.nowIso();

      // Guard #1: Never let an older temporary wallpaper revert overwrite a newer applied/permanent one
      const newerActive = this.db.sqlite
        .prepare(
          `SELECT id FROM temporary_wallpapers
           WHERE device_id = ?
             AND version > ?
             AND status IN ('applied','kept_permanent','expired_pending_revert')
           LIMIT 1`,
        )
        .get(row.device_id, row.version);
      if (newerActive) {
        this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET status = 'superseded', resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, id);
        const updated = this.db.sqlite
          .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
          .get(id) as unknown as TempWallpaperRow;
        return {
          ok: true,
          record: this.hydrateRecord(updated),
          staleIgnored: true,
          staleReason: 'Superseded by newer wallpaper version',
        };
      }

      // Guard #2: If recipient replaced their original wallpaper with a newer version while temp was active,
      // never revert back to the outdated original image!
      if (row.original_wallpaper_version > 0) {
        const currentShared = this.db.sqlite
          .prepare('SELECT version FROM user_shared_wallpapers WHERE user_id = ?')
          .get(actorUserId) as { version: number } | undefined;
        if (currentShared && currentShared.version > row.original_wallpaper_version) {
          this.db.sqlite
            .prepare(
              `UPDATE temporary_wallpapers
               SET status = 'superseded',
                   resolved_at = ?,
                   revert_error = 'Original wallpaper was replaced with a newer user selection',
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(nowIso, nowIso, id);
          const updated = this.db.sqlite
            .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
            .get(id) as unknown as TempWallpaperRow;
          return {
            ok: true,
            record: this.hydrateRecord(updated),
            staleIgnored: true,
            staleReason: 'User updated their original wallpaper; outdated baseline ignored',
          };
        }
      }

      if (!input.reverted) {
        this.db.sqlite
          .prepare(
            `UPDATE temporary_wallpapers
             SET status = 'revert_failed',
                 revert_home_ok = ?,
                 revert_lock_ok = ?,
                 revert_error = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.homeRestored ? 1 : 0,
            input.lockRestored ? 1 : 0,
            input.errorMessage ?? 'Device failed to restore original wallpaper',
            nowIso,
            id,
          );
        const updated = this.db.sqlite
          .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
          .get(id) as unknown as TempWallpaperRow;
        return { ok: true, record: this.hydrateRecord(updated), staleIgnored: false };
      }

      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'reverted',
               resolved_at = ?,
               revert_home_ok = ?,
               revert_lock_ok = ?,
               revert_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nowIso,
          input.homeRestored ? 1 : 0,
          input.lockRestored ? 1 : 0,
          input.errorMessage ?? null,
          nowIso,
          id,
        );
      const updated = this.db.sqlite
        .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
        .get(id) as unknown as TempWallpaperRow;
      return { ok: true, record: this.hydrateRecord(updated), staleIgnored: false };
    });
  }

  public markSavedToGallery(
    id: string,
    actorUserId: string,
  ):
    | { ok: true; record: TemporaryWallpaperRecord }
    | { ok: false; code: number; error: string } {
    const row = this.db.sqlite
      .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
      .get(id) as TempWallpaperRow | undefined;
    if (!row) return { ok: false, code: 404, error: 'Temporary wallpaper not found' };
    if (row.recipient_user_id !== actorUserId) {
      return { ok: false, code: 403, error: 'Only the recipient can mark a wallpaper as saved' };
    }
    const nowIso = this.nowIso();
    this.db.sqlite
      .prepare(
        `UPDATE temporary_wallpapers
         SET saved_to_gallery_at = COALESCE(saved_to_gallery_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(nowIso, nowIso, id);
    const updated = this.db.sqlite
      .prepare('SELECT * FROM temporary_wallpapers WHERE id = ?')
      .get(id) as unknown as TempWallpaperRow;
    return { ok: true, record: this.hydrateRecord(updated) };
  }

  public declinePendingFromSender(recipientUserId: string, senderUserId: string): number {
    const nowIso = this.nowIso();
    const res = this.db.sqlite
      .prepare(
        `UPDATE temporary_wallpapers
         SET status = 'declined', resolved_at = ?, updated_at = ?
         WHERE recipient_user_id = ? AND sender_user_id = ? AND status = 'pending'`,
      )
      .run(nowIso, nowIso, recipientUserId, senderUserId);
    return Number(res.changes ?? 0);
  }
}
