import crypto from 'node:crypto';
import type {
  CreateDirectTrustGrantInput,
  DevicePlatform,
  DeviceSyncStatus,
  DeviceTrustGrantRecord,
  FriendWallpaperPermissionStatus,
  PushProvider,
  TrustGrantStatus,
  UpdateTrustGrantInput,
  WallpaperTarget,
} from '@dela/shared';
import type { DelaDatabase } from '../db/database.js';
import {
  toDeviceSyncStateRecord,
  toPublicDeviceSummary,
  type DeviceRow,
} from './device-repository.js';

interface JoinedGrantRow {
  id: string;
  owner_user_id: string;
  device_id: string;
  grantee_user_id: string;
  requested_by_user_id: string;
  status: TrustGrantStatus;
  allow_wallpaper: number;
  wallpaper_target: WallpaperTarget;
  allow_home_stickies: number;
  linked_dela_id: string | null;
  granted_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;

  owner_username: string;
  owner_display_name: string;
  owner_bio: string;
  owner_status_text: string;
  owner_avatar_asset_id: string | null;

  grantee_username: string;
  grantee_display_name: string;
  grantee_bio: string;
  grantee_status_text: string;
  grantee_avatar_asset_id: string | null;

  device_name: string;
  device_platform: DevicePlatform;
  device_os_version: string;
  device_screen_width: number | null;
  device_screen_height: number | null;
  device_push_provider: PushProvider;
  device_push_token: string | null;
  device_supports_wallpaper: number;
  device_supports_lock_wallpaper: number;
  device_supports_home_widgets: number;
  device_debounce_ms: number;
  device_last_seen_at: string;
  device_created_at: string;
  device_revoked_at: string | null;

  sync_last_applied_seq: number | null;
  sync_last_applied_at: string | null;
  sync_status: DeviceSyncStatus | null;
  sync_last_error: string | null;
  sync_updated_at: string | null;
}

export interface ActiveDelaGrantTarget {
  grantId: string;
  ownerUserId: string;
  granteeUserId: string;
  delaId: string;
  allowWallpaper: boolean;
  wallpaperTarget: WallpaperTarget;
  allowHomeStickies: boolean;
  device: DeviceRow;
}

const SELECT_GRANT_JOIN = `
  SELECT g.*,
         ou.username AS owner_username,
         ou.display_name AS owner_display_name,
         ou.bio AS owner_bio,
         ou.status_text AS owner_status_text,
         ou.avatar_asset_id AS owner_avatar_asset_id,
         gu.username AS grantee_username,
         gu.display_name AS grantee_display_name,
         gu.bio AS grantee_bio,
         gu.status_text AS grantee_status_text,
         gu.avatar_asset_id AS grantee_avatar_asset_id,
         d.device_name AS device_name,
         d.platform AS device_platform,
         d.os_version AS device_os_version,
         d.screen_width AS device_screen_width,
         d.screen_height AS device_screen_height,
         d.push_provider AS device_push_provider,
         d.push_token AS device_push_token,
         d.supports_wallpaper AS device_supports_wallpaper,
         d.supports_lock_wallpaper AS device_supports_lock_wallpaper,
         d.supports_home_widgets AS device_supports_home_widgets,
         d.debounce_ms AS device_debounce_ms,
         d.last_seen_at AS device_last_seen_at,
         d.created_at AS device_created_at,
         d.revoked_at AS device_revoked_at,
         s.last_applied_seq AS sync_last_applied_seq,
         s.last_applied_at AS sync_last_applied_at,
         s.status AS sync_status,
         s.last_error AS sync_last_error,
         s.updated_at AS sync_updated_at
  FROM device_trust_grants g
  JOIN users ou ON ou.id = g.owner_user_id
  JOIN users gu ON gu.id = g.grantee_user_id
  JOIN devices d ON d.id = g.device_id
  LEFT JOIN device_sync_state s
    ON s.device_id = g.device_id AND s.dela_id = g.linked_dela_id
`;

function toGrantRecord(r: JoinedGrantRow): DeviceTrustGrantRecord {
  const deviceRow: DeviceRow = {
    id: r.device_id,
    user_id: r.owner_user_id,
    device_name: r.device_name,
    platform: r.device_platform,
    os_version: r.device_os_version,
    screen_width: r.device_screen_width,
    screen_height: r.device_screen_height,
    push_provider: r.device_push_provider,
    push_token: r.device_push_token,
    supports_wallpaper: r.device_supports_wallpaper,
    supports_lock_wallpaper: r.device_supports_lock_wallpaper,
    supports_home_widgets: r.device_supports_home_widgets,
    debounce_ms: r.device_debounce_ms,
    last_seen_at: r.device_last_seen_at,
    created_at: r.device_created_at,
    revoked_at: r.device_revoked_at,
  };

  return {
    id: r.id,
    ownerUserId: r.owner_user_id,
    deviceId: r.device_id,
    granteeUserId: r.grantee_user_id,
    requestedByUserId: r.requested_by_user_id,
    status: r.status,
    allowWallpaper: r.allow_wallpaper === 1,
    wallpaperTarget: r.wallpaper_target,
    allowHomeStickies: r.allow_home_stickies === 1,
    linkedDelaId: r.linked_dela_id,
    grantedAt: r.granted_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    owner: {
      id: r.owner_user_id,
      username: r.owner_username,
      displayName: r.owner_display_name,
      bio: r.owner_bio,
      statusText: r.owner_status_text,
      avatarAssetId: r.owner_avatar_asset_id,
      avatarUrl: r.owner_avatar_asset_id ? `/api/assets/${r.owner_avatar_asset_id}` : null,
    },
    grantee: {
      id: r.grantee_user_id,
      username: r.grantee_username,
      displayName: r.grantee_display_name,
      bio: r.grantee_bio,
      statusText: r.grantee_status_text,
      avatarAssetId: r.grantee_avatar_asset_id,
      avatarUrl: r.grantee_avatar_asset_id ? `/api/assets/${r.grantee_avatar_asset_id}` : null,
    },
    device: toPublicDeviceSummary(deviceRow),
    syncState:
      r.linked_dela_id && r.sync_status && r.sync_updated_at
        ? toDeviceSyncStateRecord({
            device_id: r.device_id,
            dela_id: r.linked_dela_id,
            last_applied_seq: r.sync_last_applied_seq ?? 0,
            last_applied_at: r.sync_last_applied_at,
            status: r.sync_status,
            last_error: r.sync_last_error,
            updated_at: r.sync_updated_at,
          })
        : null,
  };
}

export class TrustGrantRepository {
  constructor(private readonly db: DelaDatabase) {}

  public findById(grantId: string): DeviceTrustGrantRecord | null {
    const row = this.db.sqlite
      .prepare(`${SELECT_GRANT_JOIN} WHERE g.id = ?`)
      .get(grantId) as JoinedGrantRow | undefined;
    return row ? toGrantRecord(row) : null;
  }

  public listForOwner(ownerUserId: string): DeviceTrustGrantRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `${SELECT_GRANT_JOIN}
         WHERE g.owner_user_id = ? AND g.status IN ('active', 'paused') AND d.revoked_at IS NULL
         ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END,
                  g.updated_at DESC`,
      )
      .all(ownerUserId) as unknown as JoinedGrantRow[];
    return rows.map(toGrantRecord);
  }

  public listForGrantee(granteeUserId: string): DeviceTrustGrantRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `${SELECT_GRANT_JOIN}
         WHERE g.grantee_user_id = ? AND g.status IN ('active', 'paused') AND d.revoked_at IS NULL
         ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END,
                  g.updated_at DESC`,
      )
      .all(granteeUserId) as unknown as JoinedGrantRow[];
    return rows.map(toGrantRecord);
  }

  /**
   * Returns the durable pair-level wallpaper-sharing permission granted by `ownerUserId`
   * to `friendUserId`. Defaults to `'active'` for accepted friends when no explicit pause
   * or revocation has been recorded.
   */
  public getPairPermissionStatus(
    ownerUserId: string,
    friendUserId: string,
  ): FriendWallpaperPermissionStatus {
    const row = this.db.sqlite
      .prepare(
        `SELECT status FROM friend_wallpaper_permissions
         WHERE owner_user_id = ? AND friend_user_id = ?
         LIMIT 1`,
      )
      .get(ownerUserId, friendUserId) as
      | { status: FriendWallpaperPermissionStatus }
      | undefined;
    return row?.status ?? 'active';
  }

  private upsertPairPermission(
    ownerUserId: string,
    friendUserId: string,
    status: FriendWallpaperPermissionStatus,
    now: string,
  ): void {
    this.db.sqlite
      .prepare(
        `INSERT INTO friend_wallpaper_permissions (owner_user_id, friend_user_id, status, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_user_id, friend_user_id)
         DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(ownerUserId, friendUserId, status, now);
  }

  /**
   * Synchronizes the pair-level permission table after an individual device grant changes.
   * Ensures new devices registered later inherit the owner's intent cleanly.
   */
  private syncPairPermissionFromDeviceGrants(
    ownerUserId: string,
    granteeUserId: string,
    fallbackStatus: FriendWallpaperPermissionStatus,
    now: string,
  ): void {
    const rows = this.db.sqlite
      .prepare(
        `SELECT g.status
         FROM device_trust_grants g
         JOIN devices d ON d.id = g.device_id
         WHERE g.owner_user_id = ? AND g.grantee_user_id = ? AND d.revoked_at IS NULL`,
      )
      .all(ownerUserId, granteeUserId) as unknown as Array<{ status: TrustGrantStatus }>;

    if (rows.length === 0) {
      this.upsertPairPermission(ownerUserId, granteeUserId, fallbackStatus, now);
      return;
    }
    if (rows.some((r) => r.status === 'active')) {
      this.upsertPairPermission(ownerUserId, granteeUserId, 'active', now);
    } else if (rows.some((r) => r.status === 'paused')) {
      this.upsertPairPermission(ownerUserId, granteeUserId, 'paused', now);
    } else {
      this.upsertPairPermission(ownerUserId, granteeUserId, 'revoked', now);
    }
  }

  /**
   * Single-step mutual approval: accepting a friend request (or redeeming an invite)
   * automatically grants mutual wallpaper & home sticky sharing permissions in BOTH directions
   * across all active devices of both users. Persists across app/device restarts and offline periods.
   */
  public grantMutualAccessForFriends(
    userA: string,
    userB: string,
  ): DeviceTrustGrantRecord[] {
    if (userA === userB) return [];
    const now = new Date().toISOString();
    const touchedIds: string[] = [];

    this.db.transaction(() => {
      const pairs: Array<[string, string]> = [
        [userA, userB],
        [userB, userA],
      ];
      for (const [ownerId, friendId] of pairs) {
        this.upsertPairPermission(ownerId, friendId, 'active', now);
        const activeDevices = this.db.sqlite
          .prepare(
            `SELECT id, platform FROM devices
             WHERE user_id = ? AND revoked_at IS NULL`,
          )
          .all(ownerId) as unknown as Array<{ id: string; platform: DevicePlatform }>;

        for (const dev of activeDevices) {
          const defaultTarget: WallpaperTarget =
            dev.platform === 'windows' ||
            dev.platform === 'macos' ||
            dev.platform === 'linux'
              ? 'desktop'
              : 'both';
          const existing = this.db.sqlite
            .prepare(
              'SELECT id FROM device_trust_grants WHERE device_id = ? AND grantee_user_id = ?',
            )
            .get(dev.id, friendId) as { id: string } | undefined;

          if (existing) {
            this.db.sqlite
              .prepare(
                `UPDATE device_trust_grants
                 SET status = 'active',
                     allow_wallpaper = 1,
                     allow_home_stickies = 1,
                     granted_at = COALESCE(granted_at, ?),
                     revoked_at = NULL,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, now, existing.id);
            touchedIds.push(existing.id);
          } else {
            const id = crypto.randomUUID();
            this.db.sqlite
              .prepare(
                `INSERT INTO device_trust_grants (
                   id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
                   status, allow_wallpaper, wallpaper_target, allow_home_stickies,
                   linked_dela_id, granted_at, revoked_at, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, 'active', 1, ?, 1, NULL, ?, NULL, ?, ?)`,
              )
              .run(id, ownerId, dev.id, friendId, ownerId, defaultTarget, now, now, now);
            touchedIds.push(id);
          }
        }
      }
    });

    return touchedIds
      .map((id) => this.findById(id))
      .filter((g): g is DeviceTrustGrantRecord => g !== null);
  }

  /**
   * Automatically provisions active wallpaper-sharing grants on a newly registered (or
   * re-registered) device for every accepted, non-blocked friend whose durable pair permission
   * is `'active'`. Strictly respects `'paused'` and `'revoked'` pair or per-device choices.
   */
  public provisionFriendGrantsForDevice(
    ownerUserId: string,
    deviceId: string,
    onlyFriendUserId?: string,
  ): DeviceTrustGrantRecord[] {
    const dev = this.db.sqlite
      .prepare(
        `SELECT id, platform FROM devices
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .get(deviceId, ownerUserId) as { id: string; platform: DevicePlatform } | undefined;
    if (!dev) return [];

    const now = new Date().toISOString();
    const defaultTarget: WallpaperTarget =
      dev.platform === 'windows' ||
      dev.platform === 'macos' ||
      dev.platform === 'linux'
        ? 'desktop'
        : 'both';

    const friendRows = onlyFriendUserId
      ? (this.db.sqlite
          .prepare(
            `SELECT CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END AS friend_id,
                    COALESCE(fwp.status, 'active') AS pair_status
             FROM friendships f
             LEFT JOIN friend_wallpaper_permissions fwp
               ON fwp.owner_user_id = ?
              AND fwp.friend_user_id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
             WHERE f.status = 'accepted'
               AND ((f.requester_id = ? AND f.addressee_id = ?) OR (f.requester_id = ? AND f.addressee_id = ?))
               AND NOT EXISTS (
                 SELECT 1 FROM blocks b
                 WHERE (b.blocker_id = ? AND b.blocked_id = ?)
                    OR (b.blocker_id = ? AND b.blocked_id = ?)
               )`,
          )
          .all(
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            onlyFriendUserId,
            onlyFriendUserId,
            ownerUserId,
            ownerUserId,
            onlyFriendUserId,
            onlyFriendUserId,
            ownerUserId,
          ) as unknown as Array<{
          friend_id: string;
          pair_status: FriendWallpaperPermissionStatus;
        }>)
      : (this.db.sqlite
          .prepare(
            `SELECT CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END AS friend_id,
                    COALESCE(fwp.status, 'active') AS pair_status
             FROM friendships f
             LEFT JOIN friend_wallpaper_permissions fwp
               ON fwp.owner_user_id = ?
              AND fwp.friend_user_id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
             WHERE f.status = 'accepted'
               AND (f.requester_id = ? OR f.addressee_id = ?)
               AND NOT EXISTS (
                 SELECT 1 FROM blocks b
                 WHERE (b.blocker_id = ? AND b.blocked_id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END)
                    OR (b.blocker_id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END AND b.blocked_id = ?)
               )`,
          )
          .all(
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
            ownerUserId,
          ) as unknown as Array<{
          friend_id: string;
          pair_status: FriendWallpaperPermissionStatus;
        }>);

    const createdIds: string[] = [];
    this.db.transaction(() => {
      for (const row of friendRows) {
        if (row.pair_status !== 'active') continue;
        const existing = this.db.sqlite
          .prepare(
            'SELECT id FROM device_trust_grants WHERE device_id = ? AND grantee_user_id = ?',
          )
          .get(deviceId, row.friend_id) as { id: string } | undefined;
        if (existing) continue;

        const id = crypto.randomUUID();
        this.db.sqlite
          .prepare(
            `INSERT INTO device_trust_grants (
               id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
               status, allow_wallpaper, wallpaper_target, allow_home_stickies,
               linked_dela_id, granted_at, revoked_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'active', 1, ?, 1, NULL, ?, NULL, ?, ?)`,
          )
          .run(id, ownerUserId, deviceId, row.friend_id, ownerUserId, defaultTarget, now, now, now);
        this.upsertPairPermission(ownerUserId, row.friend_id, 'active', now);
        createdIds.push(id);
      }
    });

    return createdIds
      .map((id) => this.findById(id))
      .filter((g): g is DeviceTrustGrantRecord => g !== null);
  }

  /**
   * Authoritatively updates a user's wallpaper-sharing permission for an accepted friend
   * (`'active' | 'paused' | 'revoked'`) across ALL of the owner's active devices.
   * Keeps the friendship intact (distinct from removing a friend).
   */
  public setFriendWallpaperPermission(
    ownerUserId: string,
    friendUserId: string,
    status: FriendWallpaperPermissionStatus,
  ): {
    status: FriendWallpaperPermissionStatus;
    updatedGrants: DeviceTrustGrantRecord[];
    revokedGrants: Array<{
      grantId: string;
      deviceId: string;
      ownerUserId: string;
      granteeUserId: string;
    }>;
  } {
    const now = new Date().toISOString();
    const updatedGrantIds: string[] = [];
    const revokedGrants: Array<{
      grantId: string;
      deviceId: string;
      ownerUserId: string;
      granteeUserId: string;
    }> = [];

    this.db.transaction(() => {
      this.upsertPairPermission(ownerUserId, friendUserId, status, now);

      const activeDevices = this.db.sqlite
        .prepare(
          `SELECT id, platform FROM devices
           WHERE user_id = ? AND revoked_at IS NULL`,
        )
        .all(ownerUserId) as unknown as Array<{ id: string; platform: DevicePlatform }>;

      if (status === 'active') {
        for (const dev of activeDevices) {
          const defaultTarget: WallpaperTarget =
            dev.platform === 'windows' ||
            dev.platform === 'macos' ||
            dev.platform === 'linux'
              ? 'desktop'
              : 'both';
          const existing = this.db.sqlite
            .prepare(
              'SELECT id FROM device_trust_grants WHERE device_id = ? AND grantee_user_id = ?',
            )
            .get(dev.id, friendUserId) as { id: string } | undefined;

          if (existing) {
            this.db.sqlite
              .prepare(
                `UPDATE device_trust_grants
                 SET status = 'active',
                     allow_wallpaper = 1,
                     allow_home_stickies = 1,
                     granted_at = COALESCE(granted_at, ?),
                     revoked_at = NULL,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, now, existing.id);
            updatedGrantIds.push(existing.id);
          } else {
            const id = crypto.randomUUID();
            this.db.sqlite
              .prepare(
                `INSERT INTO device_trust_grants (
                   id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
                   status, allow_wallpaper, wallpaper_target, allow_home_stickies,
                   linked_dela_id, granted_at, revoked_at, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, 'active', 1, ?, 1, NULL, ?, NULL, ?, ?)`,
              )
              .run(id, ownerUserId, dev.id, friendUserId, ownerUserId, defaultTarget, now, now, now);
            updatedGrantIds.push(id);
          }
        }
      } else if (status === 'paused') {
        for (const dev of activeDevices) {
          const defaultTarget: WallpaperTarget =
            dev.platform === 'windows' ||
            dev.platform === 'macos' ||
            dev.platform === 'linux'
              ? 'desktop'
              : 'both';
          const existing = this.db.sqlite
            .prepare(
              'SELECT id FROM device_trust_grants WHERE device_id = ? AND grantee_user_id = ?',
            )
            .get(dev.id, friendUserId) as { id: string } | undefined;

          if (existing) {
            this.db.sqlite
              .prepare(
                `UPDATE device_trust_grants
                 SET status = 'paused',
                     revoked_at = NULL,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, existing.id);
            updatedGrantIds.push(existing.id);
          } else {
            const id = crypto.randomUUID();
            this.db.sqlite
              .prepare(
                `INSERT INTO device_trust_grants (
                   id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
                   status, allow_wallpaper, wallpaper_target, allow_home_stickies,
                   linked_dela_id, granted_at, revoked_at, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, 'paused', 1, ?, 1, NULL, ?, NULL, ?, ?)`,
              )
              .run(id, ownerUserId, dev.id, friendUserId, ownerUserId, defaultTarget, now, now, now);
            updatedGrantIds.push(id);
          }
        }
      } else {
        // status === 'revoked'
        const rows = this.db.sqlite
          .prepare(
            `SELECT id, device_id
             FROM device_trust_grants
             WHERE owner_user_id = ? AND grantee_user_id = ? AND status != 'revoked'`,
          )
          .all(ownerUserId, friendUserId) as unknown as Array<{
          id: string;
          device_id: string;
        }>;
        this.db.sqlite
          .prepare(
            `UPDATE device_trust_grants
             SET status = 'revoked', revoked_at = ?, updated_at = ?
             WHERE owner_user_id = ? AND grantee_user_id = ? AND status != 'revoked'`,
          )
          .run(now, now, ownerUserId, friendUserId);
        for (const r of rows) {
          revokedGrants.push({
            grantId: r.id,
            deviceId: r.device_id,
            ownerUserId,
            granteeUserId: friendUserId,
          });
        }
      }
    });

    return {
      status,
      updatedGrants: updatedGrantIds
        .map((id) => this.findById(id))
        .filter((g): g is DeviceTrustGrantRecord => g !== null),
      revokedGrants,
    };
  }

  /**
   * User B directly grants or re-enables persistent wallpaper/sticky authorization to
   * accepted friend User A on User B's specific device. Persists until paused or revoked.
   */
  public createDirectGrant(
    ownerUserId: string,
    input: CreateDirectTrustGrantInput,
  ): DeviceTrustGrantRecord {
    const now = new Date().toISOString();
    const existing = this.db.sqlite
      .prepare(
        'SELECT id FROM device_trust_grants WHERE device_id = ? AND grantee_user_id = ?',
      )
      .get(input.deviceId, input.granteeUserId) as { id: string } | undefined;

    this.upsertPairPermission(ownerUserId, input.granteeUserId, 'active', now);

    if (existing) {
      this.db.sqlite
        .prepare(
          `UPDATE device_trust_grants
           SET status = 'active',
               requested_by_user_id = ?,
               allow_wallpaper = ?,
               wallpaper_target = ?,
               allow_home_stickies = ?,
               linked_dela_id = ?,
               granted_at = ?,
               revoked_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          ownerUserId,
          input.allowWallpaper ? 1 : 0,
          input.wallpaperTarget,
          input.allowHomeStickies ? 1 : 0,
          input.linkedDelaId ?? null,
          now,
          now,
          existing.id,
        );
      return this.findById(existing.id)!;
    }

    const id = crypto.randomUUID();
    this.db.sqlite
      .prepare(
        `INSERT INTO device_trust_grants (
           id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
           status, allow_wallpaper, wallpaper_target, allow_home_stickies,
           linked_dela_id, granted_at, revoked_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        ownerUserId,
        input.deviceId,
        input.granteeUserId,
        ownerUserId,
        input.allowWallpaper ? 1 : 0,
        input.wallpaperTarget,
        input.allowHomeStickies ? 1 : 0,
        input.linkedDelaId ?? null,
        now,
        now,
        now,
      );

    return this.findById(id)!;
  }

  public updateGrant(
    grantId: string,
    ownerUserId: string,
    input: UpdateTrustGrantInput,
  ):
    | { ok: true; grant: DeviceTrustGrantRecord }
    | { ok: false; code: number; error: string } {
    const current = this.findById(grantId);
    if (!current) {
      return { ok: false, code: 404, error: 'Trust grant not found' };
    }
    if (current.ownerUserId !== ownerUserId) {
      return {
        ok: false,
        code: 403,
        error: 'Only the device owner can modify this authorization',
      };
    }
    if (current.status === 'revoked') {
      return {
        ok: false,
        code: 409,
        error: 'Re-enable wallpaper sharing or create a new grant instead',
      };
    }

    const allowWallpaper = input.allowWallpaper ?? current.allowWallpaper;
    const allowHomeStickies = input.allowHomeStickies ?? current.allowHomeStickies;
    if (!allowWallpaper && !allowHomeStickies) {
      return {
        ok: false,
        code: 400,
        error: 'Keep at least one permission enabled, or revoke the grant',
      };
    }

    const nextStatus = input.status ?? current.status;
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE device_trust_grants
         SET status = ?,
             allow_wallpaper = ?,
             wallpaper_target = ?,
             allow_home_stickies = ?,
             linked_dela_id = ?,
             updated_at = ?
         WHERE id = ? AND owner_user_id = ?`,
      )
      .run(
        nextStatus,
        allowWallpaper ? 1 : 0,
        input.wallpaperTarget ?? current.wallpaperTarget,
        allowHomeStickies ? 1 : 0,
        input.linkedDelaId === undefined ? current.linkedDelaId : input.linkedDelaId,
        now,
        grantId,
        ownerUserId,
      );

    this.syncPairPermissionFromDeviceGrants(
      ownerUserId,
      current.granteeUserId,
      nextStatus === 'paused' ? 'paused' : 'active',
      now,
    );

    return { ok: true, grant: this.findById(grantId)! };
  }

  public revokeGrant(
    grantId: string,
    actorUserId: string,
  ):
    | {
        ok: true;
        grant: DeviceTrustGrantRecord;
      }
    | { ok: false; code: number; error: string } {
    const current = this.findById(grantId);
    if (!current) {
      return { ok: false, code: 404, error: 'Trust grant not found' };
    }
    if (
      current.ownerUserId !== actorUserId &&
      current.granteeUserId !== actorUserId
    ) {
      return {
        ok: false,
        code: 403,
        error: 'You are not allowed to revoke this authorization',
      };
    }

    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE device_trust_grants
         SET status = 'revoked', revoked_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, grantId);

    this.syncPairPermissionFromDeviceGrants(
      current.ownerUserId,
      current.granteeUserId,
      'revoked',
      now,
    );

    return { ok: true, grant: this.findById(grantId)! };
  }

  /**
   * Automatically revokes all device trust grants AND removes durable pair permissions
   * in BOTH directions when two users unfriend or block each other.
   */
  public revokeAllBetweenUsers(
    userA: string,
    userB: string,
  ): Array<{
    grantId: string;
    deviceId: string;
    ownerUserId: string;
    granteeUserId: string;
  }> {
    const rows = this.db.sqlite
      .prepare(
        `SELECT id, device_id, owner_user_id, grantee_user_id
         FROM device_trust_grants
         WHERE status != 'revoked'
           AND (
             (owner_user_id = ? AND grantee_user_id = ?)
             OR (owner_user_id = ? AND grantee_user_id = ?)
           )`,
      )
      .all(userA, userB, userB, userA) as unknown as Array<{
      id: string;
      device_id: string;
      owner_user_id: string;
      grantee_user_id: string;
    }>;

    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `DELETE FROM friend_wallpaper_permissions
         WHERE (owner_user_id = ? AND friend_user_id = ?)
            OR (owner_user_id = ? AND friend_user_id = ?)`,
      )
      .run(userA, userB, userB, userA);

    if (rows.length === 0) return [];

    this.db.sqlite
      .prepare(
        `UPDATE device_trust_grants
         SET status = 'revoked', revoked_at = ?, updated_at = ?
         WHERE status != 'revoked'
           AND (
             (owner_user_id = ? AND grantee_user_id = ?)
             OR (owner_user_id = ? AND grantee_user_id = ?)
           )`,
      )
      .run(now, now, userA, userB, userB, userA);

    return rows.map((r) => ({
      grantId: r.id,
      deviceId: r.device_id,
      ownerUserId: r.owner_user_id,
      granteeUserId: r.grantee_user_id,
    }));
  }

  /**
   * Binds a trust grant to `delaId` ONLY if it is currently unbound (`linked_dela_id IS NULL`).
   * An already-bound grant MUST NEVER be silently moved to a different Dela by a sender;
   * only the device owner can explicitly change `linked_dela_id` via `PATCH /api/trust-grants/:id`.
   */
  public bindGrantToDelaIfUnbound(grantId: string, delaId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db.sqlite
      .prepare(
        `UPDATE device_trust_grants
         SET linked_dela_id = ?, updated_at = ?
         WHERE id = ? AND linked_dela_id IS NULL`,
      )
      .run(delaId, now, grantId);
    return Number(res.changes ?? 0) > 0;
  }

  public findActiveGrantsForPair(
    ownerUserId: string,
    granteeUserId: string,
  ): DeviceTrustGrantRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `${SELECT_GRANT_JOIN}
         WHERE g.owner_user_id = ?
           AND g.grantee_user_id = ?
           AND g.status = 'active'
           AND d.revoked_at IS NULL
         ORDER BY g.updated_at DESC`,
      )
      .all(ownerUserId, granteeUserId) as unknown as JoinedGrantRow[];
    return rows.map(toGrantRecord);
  }

  public findExistingGrantForDeviceAndGrantee(
    deviceId: string,
    granteeUserId: string,
  ): DeviceTrustGrantRecord | null {
    const row = this.db.sqlite
      .prepare(
        `${SELECT_GRANT_JOIN}
         WHERE g.device_id = ? AND g.grantee_user_id = ?
         LIMIT 1`,
      )
      .get(deviceId, granteeUserId) as JoinedGrantRow | undefined;
    return row ? toGrantRecord(row) : null;
  }

  /**
   * Finds all active, non-revoked trusted device targets owned by `recipientUserId`
   * where `actorUserId` holds persistent one-time authorization for `params.delaId`
   * (and users remain accepted friends, unblocked).
   *
   * F-07 Security invariants:
   * - Actor (`grantee_user_id`) MUST be owner or wallpaper-capable editor on `params.delaId`.
   * - Recipient (`owner_user_id`) MUST also be a member of `params.delaId`.
   * - If the grant is already linked to a Dela (`g.linked_dela_id IS NOT NULL`), it ONLY matches
   *   that exact Dela — it can NEVER be silently rebound to a newly created Dela B.
   * - If the grant is still unbound (`g.linked_dela_id IS NULL`), it is rejected if the recipient
   *   has downgraded `actorUserId` to a non-wallpaper/viewer role on any Dela owned by the recipient.
   */
  public findActiveTargetsForManualSend(params: {
    delaId: string;
    actorUserId: string;
    recipientUserId: string;
  }): ActiveDelaGrantTarget[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT g.id AS grant_id,
                g.owner_user_id,
                g.grantee_user_id,
                g.linked_dela_id,
                g.allow_wallpaper,
                g.wallpaper_target,
                g.allow_home_stickies,
                d.*
         FROM device_trust_grants g
         JOIN devices d ON d.id = g.device_id
         JOIN dela_members pm_actor
           ON pm_actor.dela_id = ?
          AND pm_actor.user_id = g.grantee_user_id
          AND (pm_actor.role = 'owner' OR (pm_actor.role = 'editor' AND pm_actor.can_change_wallpaper = 1))
         JOIN dela_members pm_owner
           ON pm_owner.dela_id = ?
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
         LEFT JOIN blocks b
           ON (b.blocker_id = g.owner_user_id AND b.blocked_id = g.grantee_user_id)
           OR (b.blocker_id = g.grantee_user_id AND b.blocked_id = g.owner_user_id)
         WHERE g.owner_user_id = ?
           AND g.grantee_user_id = ?
           AND g.status = 'active'
           AND g.allow_wallpaper = 1
           AND COALESCE(fwp.status, 'active') = 'active'
           AND d.revoked_at IS NULL
           AND b.blocker_id IS NULL
           AND (
             g.linked_dela_id = ?
             OR (
               g.linked_dela_id IS NULL
               AND NOT EXISTS (
                 SELECT 1
                 FROM delas p_res
                 JOIN dela_members pm_res
                   ON pm_res.dela_id = p_res.id
                  AND pm_res.user_id = g.grantee_user_id
                 WHERE p_res.owner_id = g.owner_user_id
                   AND NOT (pm_res.role = 'editor' AND pm_res.can_change_wallpaper = 1)
               )
             )
           )`,
      )
      .all(
        params.delaId,
        params.delaId,
        params.recipientUserId,
        params.actorUserId,
        params.delaId,
      ) as unknown as Array<
      DeviceRow & {
        grant_id: string;
        owner_user_id: string;
        grantee_user_id: string;
        linked_dela_id: string | null;
        allow_wallpaper: number;
        wallpaper_target: WallpaperTarget;
        allow_home_stickies: number;
      }
    >;

    return rows.map((r) => ({
      grantId: r.grant_id,
      ownerUserId: r.owner_user_id,
      granteeUserId: r.grantee_user_id,
      delaId: params.delaId,
      allowWallpaper: r.allow_wallpaper === 1,
      wallpaperTarget: r.wallpaper_target,
      allowHomeStickies: r.allow_home_stickies === 1,
      device: {
        id: r.id,
        user_id: r.user_id,
        device_name: r.device_name,
        platform: r.platform,
        os_version: r.os_version,
        screen_width: r.screen_width,
        screen_height: r.screen_height,
        push_provider: r.push_provider,
        push_token: r.push_token,
        supports_wallpaper: r.supports_wallpaper,
        supports_lock_wallpaper: r.supports_lock_wallpaper,
        supports_home_widgets: r.supports_home_widgets,
        debounce_ms: r.debounce_ms,
        last_seen_at: r.last_seen_at,
        created_at: r.created_at,
        revoked_at: r.revoked_at,
      },
    }));
  }

  /**
   * Finds all active, non-revoked trusted device targets linked to `delaId`
   * where `actorUserId` has explicit persistent authorization from the device owner,
   * and both users remain accepted friends (no active block).
   */
  public findActiveTargetsForDelaEdit(
    delaId: string,
    actorUserId: string,
  ): ActiveDelaGrantTarget[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT g.id AS grant_id,
                g.owner_user_id,
                g.grantee_user_id,
                g.linked_dela_id,
                g.allow_wallpaper,
                g.wallpaper_target,
                g.allow_home_stickies,
                d.*
         FROM device_trust_grants g
         JOIN devices d ON d.id = g.device_id
         JOIN dela_members pm
           ON pm.dela_id = g.linked_dela_id
          AND pm.user_id = g.grantee_user_id
          AND (pm.role = 'owner' OR (pm.role = 'editor' AND pm.can_change_wallpaper = 1))
         JOIN dela_members pm_owner
           ON pm_owner.dela_id = g.linked_dela_id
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
         LEFT JOIN blocks b
           ON (b.blocker_id = g.owner_user_id AND b.blocked_id = g.grantee_user_id)
           OR (b.blocker_id = g.grantee_user_id AND b.blocked_id = g.owner_user_id)
         WHERE g.linked_dela_id = ?
           AND g.grantee_user_id = ?
           AND g.status = 'active'
           AND COALESCE(fwp.status, 'active') = 'active'
           AND d.revoked_at IS NULL
           AND b.blocker_id IS NULL`,
      )
      .all(delaId, actorUserId) as unknown as Array<
      DeviceRow & {
        grant_id: string;
        owner_user_id: string;
        grantee_user_id: string;
        linked_dela_id: string;
        allow_wallpaper: number;
        wallpaper_target: WallpaperTarget;
        allow_home_stickies: number;
      }
    >;

    return rows.map((r) => ({
      grantId: r.grant_id,
      ownerUserId: r.owner_user_id,
      granteeUserId: r.grantee_user_id,
      delaId: r.linked_dela_id,
      allowWallpaper: r.allow_wallpaper === 1,
      wallpaperTarget: r.wallpaper_target,
      allowHomeStickies: r.allow_home_stickies === 1,
      device: {
        id: r.id,
        user_id: r.user_id,
        device_name: r.device_name,
        platform: r.platform,
        os_version: r.os_version,
        screen_width: r.screen_width,
        screen_height: r.screen_height,
        push_provider: r.push_provider,
        push_token: r.push_token,
        supports_wallpaper: r.supports_wallpaper,
        supports_lock_wallpaper: r.supports_lock_wallpaper,
        supports_home_widgets: r.supports_home_widgets,
        debounce_ms: r.debounce_ms,
        last_seen_at: r.last_seen_at,
        created_at: r.created_at,
        revoked_at: r.revoked_at,
      },
    }));
  }
}
