import type {
  DevicePendingSyncItem,
  DevicePlatform,
  DeviceRecord,
  DeviceSyncAckInput,
  DeviceSyncStateRecord,
  DeviceSyncStatus,
  PublicDeviceSummary,
  PushProvider,
  RegisterDeviceInput,
  WallpaperTarget,
} from '@pane/shared';
import type { PaneDatabase } from '../db/database.js';

export interface DeviceRow {
  id: string;
  user_id: string;
  device_name: string;
  platform: DevicePlatform;
  os_version: string;
  screen_width: number | null;
  screen_height: number | null;
  push_provider: PushProvider;
  push_token: string | null;
  supports_wallpaper: number;
  supports_lock_wallpaper: number;
  supports_home_widgets: number;
  debounce_ms: number;
  last_seen_at: string;
  created_at: string;
  revoked_at: string | null;
}

interface SyncStateRow {
  device_id: string;
  pane_id: string;
  last_applied_seq: number;
  last_applied_at: string | null;
  status: DeviceSyncStatus;
  last_error: string | null;
  updated_at: string;
}

interface PendingSyncJoinedRow {
  grant_id: string;
  pane_id: string;
  pane_title: string;
  grantee_user_id: string;
  grantee_display_name: string;
  current_seq: number;
  last_applied_seq: number | null;
  sync_status: DeviceSyncStatus;
  sync_updated_at: string;
  allow_wallpaper: number;
  wallpaper_target: WallpaperTarget;
  allow_home_stickies: number;
  debounce_ms: number;
}

export function toPublicDeviceSummary(row: DeviceRow): PublicDeviceSummary {
  return {
    id: row.id,
    deviceName: row.device_name,
    platform: row.platform,
    screenWidth: row.screen_width,
    screenHeight: row.screen_height,
    supportsWallpaper: row.supports_wallpaper === 1,
    supportsLockWallpaper: row.supports_lock_wallpaper === 1,
    supportsHomeWidgets: row.supports_home_widgets === 1,
    debounceMs: row.debounce_ms,
    lastSeenAt: row.last_seen_at,
  };
}

export function toDeviceRecord(row: DeviceRow): DeviceRecord {
  return {
    ...toPublicDeviceSummary(row),
    userId: row.user_id,
    osVersion: row.os_version,
    pushProvider: row.push_provider,
    hasPushToken: Boolean(row.push_token),
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

export function toDeviceSyncStateRecord(row: SyncStateRow): DeviceSyncStateRecord {
  return {
    deviceId: row.device_id,
    paneId: row.pane_id,
    lastAppliedSeq: row.last_applied_seq,
    lastAppliedAt: row.last_applied_at,
    status: row.status,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export class DeviceRepository {
  constructor(private readonly db: PaneDatabase) {}

  public findRawById(deviceId: string): DeviceRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM devices WHERE id = ?')
      .get(deviceId) as DeviceRow | undefined;
    return row ?? null;
  }

  public findActiveRawById(deviceId: string): DeviceRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL')
      .get(deviceId) as DeviceRow | undefined;
    return row ?? null;
  }

  public upsertDevice(
    userId: string,
    input: RegisterDeviceInput,
  ):
    | { ok: true; device: DeviceRecord }
    | { ok: false; code: number; error: string } {
    return this.db.transaction(() => {
      const existing = this.findRawById(input.id);
      if (existing && existing.user_id !== userId) {
        return {
          ok: false as const,
          code: 403,
          error: 'This device ID is already bound to another account',
        };
      }
      if (existing && existing.revoked_at !== null) {
        return {
          ok: false as const,
          code: 403,
          error: 'This device was removed. Re-authenticate with a fresh device ID.',
        };
      }

      const now = new Date().toISOString();
      const pushToken =
        input.pushToken === undefined
          ? (existing?.push_token ?? null)
          : input.pushToken;
      const effectivePushProvider: PushProvider =
        pushToken &&
        input.pushProvider === 'lan_ws' &&
        (existing?.push_provider === 'fcm' || existing?.push_provider === 'apns')
          ? existing.push_provider
          : input.pushProvider;

      if (pushToken) {
        // Prevent cross-account/cross-device push leaks if an FCM/APNs token moves to a new device row
        this.db.sqlite
          .prepare(
            `UPDATE devices
             SET push_token = NULL,
                 push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
             WHERE push_token = ? AND id != ?`,
          )
          .run(pushToken, input.id);
      }

      if (!existing) {
        this.db.sqlite
          .prepare(
            `INSERT INTO devices (
               id, user_id, device_name, platform, os_version,
               screen_width, screen_height, push_provider, push_token,
               supports_wallpaper, supports_lock_wallpaper, supports_home_widgets,
               debounce_ms, last_seen_at, created_at, revoked_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            input.id,
            userId,
            input.deviceName,
            input.platform,
            input.osVersion,
            input.screenWidth ?? null,
            input.screenHeight ?? null,
            effectivePushProvider,
            pushToken,
            input.supportsWallpaper ? 1 : 0,
            input.supportsLockWallpaper ? 1 : 0,
            input.supportsHomeWidgets ? 1 : 0,
            input.debounceMs,
            now,
            now,
          );
      } else {
        this.db.sqlite
          .prepare(
            `UPDATE devices
             SET device_name = ?,
                 platform = ?,
                 os_version = ?,
                 screen_width = ?,
                 screen_height = ?,
                 push_provider = ?,
                 push_token = ?,
                 supports_wallpaper = ?,
                 supports_lock_wallpaper = ?,
                 supports_home_widgets = ?,
                 debounce_ms = ?,
                 last_seen_at = ?,
                 revoked_at = NULL
             WHERE id = ? AND user_id = ?`,
          )
          .run(
            input.deviceName,
            input.platform,
            input.osVersion,
            input.screenWidth ?? existing.screen_width,
            input.screenHeight ?? existing.screen_height,
            effectivePushProvider,
            pushToken,
            input.supportsWallpaper ? 1 : 0,
            input.supportsLockWallpaper ? 1 : 0,
            input.supportsHomeWidgets ? 1 : 0,
            input.debounceMs,
            now,
            input.id,
            userId,
          );
      }

      const saved = this.findRawById(input.id)!;
      return { ok: true as const, device: toDeviceRecord(saved) };
    });
  }

  public updatePushToken(
    deviceId: string,
    ownerUserId: string,
    pushProvider: PushProvider,
    pushToken: string | null,
  ):
    | { ok: true; device: DeviceRecord }
    | { ok: false; code: number; error: string } {
    const existing = this.findActiveRawById(deviceId);
    if (!existing || existing.user_id !== ownerUserId) {
      return { ok: false, code: 404, error: 'Device not found' };
    }

    const now = new Date().toISOString();
    const effectiveProvider: PushProvider = pushToken
      ? pushProvider
      : pushProvider === 'fcm' || pushProvider === 'apns'
        ? 'lan_ws'
        : pushProvider;

    this.db.sqlite.exec('BEGIN IMMEDIATE');
    try {
      if (pushToken) {
        this.db.sqlite
          .prepare(
            `UPDATE devices
             SET push_token = NULL,
                 push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
             WHERE push_token = ? AND id != ?`,
          )
          .run(pushToken, deviceId);
      }

      this.db.sqlite
        .prepare(
          `UPDATE devices
           SET push_provider = ?, push_token = ?, last_seen_at = ?
           WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
        )
        .run(effectiveProvider, pushToken, now, deviceId, ownerUserId);

      this.db.sqlite.exec('COMMIT');
    } catch (err) {
      this.db.sqlite.exec('ROLLBACK');
      throw err;
    }

    const updated = this.findRawById(deviceId)!;
    return { ok: true, device: toDeviceRecord(updated) };
  }

  public upsertWidgetPushToken(
    deviceId: string,
    ownerUserId: string,
    widgetPushToken: string | null,
  ): { ok: true } | { ok: false; code: number; error: string } {
    const existing = this.findActiveRawById(deviceId);
    if (!existing || existing.user_id !== ownerUserId) {
      return { ok: false, code: 404, error: 'Device not found' };
    }

    const cleaned = widgetPushToken?.trim() || null;
    const now = new Date().toISOString();

    this.db.sqlite.exec('BEGIN IMMEDIATE');
    try {
      if (!cleaned) {
        this.db.sqlite
          .prepare('DELETE FROM device_widget_push_tokens WHERE device_id = ?')
          .run(deviceId);
      } else {
        // Prevent cross-device/cross-account widget push leaks on reinstall/account switch
        this.db.sqlite
          .prepare(
            'DELETE FROM device_widget_push_tokens WHERE push_token = ? AND device_id != ?',
          )
          .run(cleaned, deviceId);
        this.db.sqlite
          .prepare(
            `INSERT INTO device_widget_push_tokens (device_id, push_token, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(device_id) DO UPDATE SET push_token = excluded.push_token, updated_at = excluded.updated_at`,
          )
          .run(deviceId, cleaned, now);
      }
      this.db.sqlite.exec('COMMIT');
    } catch (err) {
      this.db.sqlite.exec('ROLLBACK');
      throw err;
    }
    return { ok: true };
  }

  public getWidgetPushToken(deviceId: string): string | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT w.push_token
         FROM device_widget_push_tokens w
         JOIN devices d ON d.id = w.device_id
         WHERE w.device_id = ? AND d.revoked_at IS NULL`,
      )
      .get(deviceId) as { push_token: string } | undefined;
    return row?.push_token ?? null;
  }

  public clearWidgetPushToken(deviceId: string, expectedToken?: string | null): boolean {
    if (expectedToken && expectedToken.trim().length > 0) {
      const res = this.db.sqlite
        .prepare('DELETE FROM device_widget_push_tokens WHERE device_id = ? AND push_token = ?')
        .run(deviceId, expectedToken);
      return Number(res.changes ?? 0) > 0;
    }
    const res = this.db.sqlite
      .prepare('DELETE FROM device_widget_push_tokens WHERE device_id = ?')
      .run(deviceId);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * Clears a device's push token. When `expectedToken` is provided (e.g. from an asynchronous
   * FCM UNREGISTERED error), uses `AND push_token = ?` so a stale UNREGISTERED callback can
   * NEVER wipe a newer rotated FCM token that the device already uploaded.
   */
  public clearPushToken(deviceId: string, expectedToken?: string | null): boolean {
    if (expectedToken && expectedToken.trim().length > 0) {
      const res = this.db.sqlite
        .prepare(
          `UPDATE devices
           SET push_token = NULL,
               push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
           WHERE id = ? AND push_token = ?`,
        )
        .run(deviceId, expectedToken);
      return Number(res.changes ?? 0) > 0;
    }
    const res = this.db.sqlite
      .prepare(
        `UPDATE devices
         SET push_token = NULL,
             push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
         WHERE id = ?`,
      )
      .run(deviceId);
    return Number(res.changes ?? 0) > 0;
  }

  public clearPushTokensForUser(userId: string): number {
    this.db.sqlite
      .prepare(
        `DELETE FROM device_widget_push_tokens
         WHERE device_id IN (SELECT id FROM devices WHERE user_id = ?)`,
      )
      .run(userId);
    const res = this.db.sqlite
      .prepare(
        `UPDATE devices
         SET push_token = NULL,
             push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
         WHERE user_id = ? AND (push_token IS NOT NULL OR push_provider IN ('fcm', 'apns'))`,
      )
      .run(userId);
    return Number(res.changes ?? 0);
  }

  public listForUser(userId: string): DeviceRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC`,
      )
      .all(userId) as unknown as DeviceRow[];
    return rows.map(toDeviceRecord);
  }

  public listPublicForUser(userId: string): PublicDeviceSummary[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC`,
      )
      .all(userId) as unknown as DeviceRow[];
    return rows.map(toPublicDeviceSummary);
  }

  public listActiveFcmDevicesForUser(userId: string): DeviceRow[] {
    return this.db.sqlite
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND push_provider = 'fcm'
           AND push_token IS NOT NULL
           AND length(trim(push_token)) >= 8
         ORDER BY last_seen_at DESC`,
      )
      .all(userId) as unknown as DeviceRow[];
  }

  public touchLastSeen(deviceId: string, userId: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE devices SET last_seen_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(now, deviceId, userId);
  }

  public revokeDevice(
    deviceId: string,
    ownerUserId: string,
  ): {
    ok: boolean;
    revokedGrants: Array<{ id: string; granteeUserId: string }>;
  } {
    const existing = this.findActiveRawById(deviceId);
    if (!existing || existing.user_id !== ownerUserId) {
      return { ok: false, revokedGrants: [] };
    }

    const now = new Date().toISOString();
    const affectedGrants = this.db.sqlite
      .prepare(
        `SELECT id, grantee_user_id FROM device_trust_grants
         WHERE device_id = ? AND status != 'revoked'`,
      )
      .all(deviceId) as unknown as Array<{ id: string; grantee_user_id: string }>;

    this.db.sqlite.exec('BEGIN IMMEDIATE');
    try {
      this.db.sqlite
        .prepare(
          `UPDATE devices
           SET revoked_at = ?,
               push_token = NULL,
               push_provider = CASE WHEN push_provider IN ('fcm', 'apns') THEN 'lan_ws' ELSE push_provider END
           WHERE id = ? AND user_id = ?`,
        )
        .run(now, deviceId, ownerUserId);

      this.db.sqlite
        .prepare('DELETE FROM device_widget_push_tokens WHERE device_id = ?')
        .run(deviceId);

      this.db.sqlite
        .prepare(
          `UPDATE device_trust_grants
           SET status = 'revoked', revoked_at = ?, updated_at = ?
           WHERE device_id = ? AND status != 'revoked'`,
        )
        .run(now, now, deviceId);

      // M-03: Supersede/decline any non-final temporary wallpapers targeting the revoked device
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET status = 'superseded',
               revert_at = NULL,
               resolved_at = ?,
               updated_at = ?
           WHERE device_id = ?
             AND status IN ('pending','applied','expired_pending_revert','revert_failed')`,
        )
        .run(now, now, deviceId);

      this.db.sqlite.exec('COMMIT');
    } catch (err) {
      this.db.sqlite.exec('ROLLBACK');
      throw err;
    }

    return {
      ok: true,
      revokedGrants: affectedGrants.map((g) => ({
        id: g.id,
        granteeUserId: g.grantee_user_id,
      })),
    };
  }

  public markPendingSync(deviceId: string, paneId: string): string {
    const existing = this.db.sqlite
      .prepare(
        'SELECT last_applied_seq, last_applied_at, updated_at FROM device_sync_state WHERE device_id = ? AND pane_id = ?',
      )
      .get(deviceId, paneId) as
      | { last_applied_seq: number; last_applied_at: string | null; updated_at: string }
      | undefined;

    let nowMs = Date.now();
    if (existing?.updated_at) {
      const prevMs = Date.parse(existing.updated_at);
      if (Number.isFinite(prevMs) && nowMs <= prevMs) {
        nowMs = prevMs + 1;
      }
    }
    const now = new Date(nowMs).toISOString();

    if (!existing) {
      this.db.sqlite
        .prepare(
          `INSERT INTO device_sync_state (
             device_id, pane_id, last_applied_seq, last_applied_at, status, last_error, updated_at
           ) VALUES (?, ?, 0, NULL, 'pending', NULL, ?)`,
        )
        .run(deviceId, paneId, now);
    } else {
      this.db.sqlite
        .prepare(
          `UPDATE device_sync_state
           SET status = 'pending', updated_at = ?
           WHERE device_id = ? AND pane_id = ?`,
        )
        .run(now, deviceId, paneId);
    }
    return now;
  }

  public upsertSyncAck(
    deviceId: string,
    ownerUserId: string,
    input: DeviceSyncAckInput,
  ):
    | { ok: true; syncState: DeviceSyncStateRecord }
    | { ok: false; code: number; error: string } {
    const device = this.findActiveRawById(deviceId);
    if (!device || device.user_id !== ownerUserId) {
      return { ok: false, code: 404, error: 'Device not found' };
    }

    const now = new Date().toISOString();
    const existing = this.db.sqlite
      .prepare(
        'SELECT * FROM device_sync_state WHERE device_id = ? AND pane_id = ?',
      )
      .get(deviceId, input.paneId) as SyncStateRow | undefined;

    // Stage 3: When a device holds back a temporary wallpaper because no original backup is
    // saved yet (`missing_original`), keep `device_sync_state.status = 'pending'` so the
    // delivery is NEVER stranded out of `/pending-sync` and applies right after original setup.
    const normalizedInputStatus: DeviceSyncStatus =
      input.status === 'superseded'
        ? 'synced'
        : input.status === 'missing_original'
          ? 'pending'
          : input.status;
    // Never advance `last_applied_seq` on failed (`error`) or held (`missing_original`) acks.
    const nextSeq =
      input.status === 'synced' || input.status === 'superseded'
        ? Math.max(existing?.last_applied_seq ?? 0, input.appliedSeq)
        : (existing?.last_applied_seq ?? 0);
    const appliedAt =
      normalizedInputStatus === 'synced' ? now : (existing?.last_applied_at ?? null);
    const errMsg =
      input.status === 'missing_original'
        ? (input.errorMessage ?? 'Waiting for original wallpaper backup on device')
        : normalizedInputStatus === 'error'
          ? (input.errorMessage ?? 'Sync error')
          : null;

    // Race-safe ack (H-03): if a newer Send Pane marked 'pending' while this device was still
    // rendering an older syncMarker, keep status='pending' and preserve the newer updated_at marker
    // even for stale 'error' acks so an older failure can never drop a newer queued Pane!
    const newerPendingArrived =
      (normalizedInputStatus === 'synced' || normalizedInputStatus === 'error') &&
      Boolean(input.syncMarker) &&
      existing?.status === 'pending' &&
      Boolean(existing.updated_at) &&
      existing.updated_at !== input.syncMarker;
    const effectiveStatus: DeviceSyncStatus = newerPendingArrived
      ? 'pending'
      : normalizedInputStatus;
    const effectiveUpdatedAt =
      newerPendingArrived || (input.status === 'missing_original' && existing?.updated_at)
        ? existing!.updated_at
        : now;

    if (!existing) {
      this.db.sqlite
        .prepare(
          `INSERT INTO device_sync_state (
             device_id, pane_id, last_applied_seq, last_applied_at, status, last_error, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(deviceId, input.paneId, nextSeq, appliedAt, effectiveStatus, errMsg, effectiveUpdatedAt);
    } else {
      this.db.sqlite
        .prepare(
          `UPDATE device_sync_state
           SET last_applied_seq = ?,
               last_applied_at = ?,
               status = ?,
               last_error = ?,
               updated_at = ?
           WHERE device_id = ? AND pane_id = ?`,
        )
        .run(nextSeq, appliedAt, effectiveStatus, errMsg, effectiveUpdatedAt, deviceId, input.paneId);
    }

    this.touchLastSeen(deviceId, ownerUserId);

    const row = this.db.sqlite
      .prepare(
        'SELECT * FROM device_sync_state WHERE device_id = ? AND pane_id = ?',
      )
      .get(deviceId, input.paneId) as unknown as SyncStateRow;

    return { ok: true, syncState: toDeviceSyncStateRecord(row) };
  }

  public getSyncState(
    deviceId: string,
    paneId: string,
  ): DeviceSyncStateRecord | null {
    const row = this.db.sqlite
      .prepare(
        'SELECT * FROM device_sync_state WHERE device_id = ? AND pane_id = ?',
      )
      .get(deviceId, paneId) as SyncStateRow | undefined;
    return row ? toDeviceSyncStateRecord(row) : null;
  }

  public clearPendingSyncForPair(ownerUserId: string, granteeUserId: string): number {
    const now = new Date().toISOString();
    const res = this.db.sqlite
      .prepare(
        `UPDATE device_sync_state
         SET status = 'synced', updated_at = ?
         WHERE status = 'pending'
           AND device_id IN (SELECT id FROM devices WHERE user_id = ?)
           AND (
             pane_id IN (
               SELECT linked_pane_id FROM device_trust_grants
               WHERE owner_user_id = ? AND grantee_user_id = ? AND linked_pane_id IS NOT NULL
             )
             OR pane_id IN (
               SELECT pane_id FROM temporary_wallpapers
               WHERE recipient_user_id = ? AND sender_user_id = ? AND status IN ('pending','declined')
             )
           )`,
      )
      .run(now, ownerUserId, ownerUserId, granteeUserId, ownerUserId, granteeUserId);
    return Number(res.changes ?? 0);
  }

  public clearPendingSyncForDeviceGrant(
    deviceId: string,
    ownerUserId: string,
    granteeUserId: string,
    linkedPaneId?: string | null,
  ): number {
    const now = new Date().toISOString();
    const res = this.db.sqlite
      .prepare(
        `UPDATE device_sync_state
         SET status = 'synced', updated_at = ?
         WHERE device_id = ?
           AND status = 'pending'
           AND (
             (? IS NOT NULL AND pane_id = ?)
             OR pane_id IN (
               SELECT pane_id FROM temporary_wallpapers
               WHERE device_id = ? AND recipient_user_id = ? AND sender_user_id = ?
                 AND status IN ('pending','declined')
             )
           )`,
      )
      .run(
        now,
        deviceId,
        linkedPaneId ?? null,
        linkedPaneId ?? null,
        deviceId,
        ownerUserId,
        granteeUserId,
      );
    return Number(res.changes ?? 0);
  }

  /**
   * Returns coalesced pending surface updates explicitly sent via Send Pane
   * for an online or offline-recovering device.
   * Drawing/editing alone NEVER marks device_sync_state as 'pending'.
   * Strictly enforces active grant + accepted non-blocked friendship + active pair sharing permission.
   */
  public listPendingSyncForDevice(
    deviceId: string,
    ownerUserId: string,
    nowMs: number = Date.now(),
  ): { ok: true; pending: DevicePendingSyncItem[] } | { ok: false; code: number; error: string } {
    const device = this.findActiveRawById(deviceId);
    if (!device || device.user_id !== ownerUserId) {
      return { ok: false, code: 404, error: 'Device not found' };
    }

    this.touchLastSeen(deviceId, ownerUserId);

    const rows = this.db.sqlite
      .prepare(
        `SELECT g.id AS grant_id,
                p.id AS pane_id,
                p.title AS pane_title,
                g.grantee_user_id,
                u.display_name AS grantee_display_name,
                p.current_seq,
                s.last_applied_seq,
                s.status AS sync_status,
                s.updated_at AS sync_updated_at,
                g.allow_wallpaper,
                g.wallpaper_target,
                g.allow_home_stickies,
                d.debounce_ms
         FROM device_trust_grants g
         JOIN devices d ON d.id = g.device_id
         JOIN panes p ON p.id = g.linked_pane_id
         JOIN users u ON u.id = g.grantee_user_id
         JOIN pane_members pm_grantee
           ON pm_grantee.pane_id = g.linked_pane_id
          AND pm_grantee.user_id = g.grantee_user_id
          AND (pm_grantee.role = 'owner' OR (pm_grantee.role = 'editor' AND pm_grantee.can_change_wallpaper = 1))
         JOIN pane_members pm_owner
           ON pm_owner.pane_id = g.linked_pane_id
          AND pm_owner.user_id = g.owner_user_id
         JOIN friendships f
           ON f.status = 'accepted'
          AND (
            (f.requester_id = g.owner_user_id AND f.addressee_id = g.grantee_user_id)
            OR (f.requester_id = g.grantee_user_id AND f.addressee_id = g.owner_user_id)
          )
         LEFT JOIN friend_wallpaper_permissions fwp
           ON fwp.owner_user_id = g.owner_user_id
          AND fwp.friend_user_id = g.grantee_user_id
         JOIN device_sync_state s
           ON s.device_id = g.device_id AND s.pane_id = g.linked_pane_id
         LEFT JOIN (
           SELECT device_id, pane_id, MAX(version) AS max_pending_version
           FROM temporary_wallpapers
           WHERE status = 'pending'
           GROUP BY device_id, pane_id
         ) twm
           ON twm.device_id = g.device_id AND twm.pane_id = g.linked_pane_id
         WHERE g.device_id = ?
           AND g.owner_user_id = ?
           AND g.status = 'active'
           AND (g.allow_wallpaper = 1 OR g.allow_home_stickies = 1)
           AND COALESCE(fwp.status, 'active') = 'active'
           AND d.revoked_at IS NULL
           AND s.status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = g.owner_user_id AND b.blocked_id = g.grantee_user_id)
                OR (b.blocker_id = g.grantee_user_id AND b.blocked_id = g.owner_user_id)
           )
         ORDER BY COALESCE(twm.max_pending_version, 0) DESC, s.updated_at DESC`,
      )
      .all(deviceId, ownerUserId) as unknown as PendingSyncJoinedRow[];

    const MAX_PENDING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
    const nowIso = new Date(nowMs).toISOString();
    const out: DevicePendingSyncItem[] = [];

    for (const r of rows) {
      const latestPending =
        r.allow_wallpaper === 1
          ? (this.db.sqlite
              .prepare(
                `SELECT id, version, original_asset_id, original_wallpaper_version, duration_ms, created_at, revert_at
                 FROM temporary_wallpapers
                 WHERE device_id = ? AND pane_id = ? AND status = 'pending'
                 ORDER BY version DESC
                 LIMIT 1`,
              )
              .get(deviceId, r.pane_id) as
              | {
                  id: string;
                  version: number;
                  original_asset_id: string | null;
                  original_wallpaper_version: number;
                  duration_ms: number;
                  created_at: string;
                  revert_at: string | null;
                }
              | undefined)
          : undefined;

      if (latestPending) {
        const createdMs = Date.parse(latestPending.created_at);
        if (Number.isFinite(createdMs) && nowMs - createdMs >= MAX_PENDING_AGE_MS) {
          // D-03: Pending delivery expired before recipient fetched it — supersede and never apply
          this.db.sqlite
            .prepare(
              `UPDATE temporary_wallpapers
               SET status = 'superseded',
                   apply_error = COALESCE(apply_error, 'Delivery expired before application'),
                   resolved_at = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(nowIso, nowIso, latestPending.id);
          this.db.sqlite
            .prepare(
              `UPDATE device_sync_state
               SET status = 'synced', updated_at = ?
               WHERE device_id = ? AND pane_id = ? AND status = 'pending'`,
            )
            .run(nowIso, deviceId, r.pane_id);
          continue;
        }
      } else {
        // D-03: Guard against phantom permanent apply when latest temporary_wallpapers row for
        // this send was ALREADY finalized (declined, expired, reverted, superseded, kept_permanent).
        const latestFinalized = this.db.sqlite
          .prepare(
            `SELECT id, status, pane_seq, updated_at
             FROM temporary_wallpapers
             WHERE device_id = ? AND pane_id = ?
             ORDER BY version DESC
             LIMIT 1`,
          )
          .get(deviceId, r.pane_id) as
          | { id: string; status: string; pane_seq: number; updated_at: string }
          | undefined;
        if (
          latestFinalized &&
          latestFinalized.status !== 'pending' &&
          latestFinalized.pane_seq >= r.current_seq &&
          Date.parse(latestFinalized.updated_at) >= Date.parse(r.sync_updated_at)
        ) {
          this.db.sqlite
            .prepare(
              `UPDATE device_sync_state
               SET status = 'synced', updated_at = ?
               WHERE device_id = ? AND pane_id = ? AND status = 'pending'`,
            )
            .run(nowIso, deviceId, r.pane_id);
          continue;
        }
      }

      const deliveryExpiresAt = latestPending
        ? latestPending.revert_at ??
          (Number.isFinite(Date.parse(latestPending.created_at))
            ? new Date(Date.parse(latestPending.created_at) + MAX_PENDING_AGE_MS).toISOString()
            : null)
        : null;

      out.push({
        grantId: r.grant_id,
        paneId: r.pane_id,
        paneTitle: r.pane_title,
        granteeUserId: r.grantee_user_id,
        granteeDisplayName: r.grantee_display_name,
        currentSeq: r.current_seq,
        lastAppliedSeq: r.last_applied_seq ?? 0,
        allowWallpaper: r.allow_wallpaper === 1,
        wallpaperTarget: r.wallpaper_target,
        allowHomeStickies: r.allow_home_stickies === 1,
        debounceMs: r.debounce_ms,
        forceApply: r.sync_status === 'pending',
        pendingUpdatedAt: r.sync_updated_at,
        deliveryId: latestPending?.id ?? `${r.pane_id}:${r.current_seq}:${r.sync_updated_at}`,
        tempWallpaperId: latestPending?.id ?? null,
        tempWallpaperVersion: latestPending?.version ?? null,
        originalAssetId: latestPending?.original_asset_id ?? null,
        originalWallpaperVersion: latestPending?.original_wallpaper_version ?? null,
        durationMs: latestPending?.duration_ms ?? null,
        expiresAt: deliveryExpiresAt,
      });
    }

    return { ok: true, pending: out };
  }
}
