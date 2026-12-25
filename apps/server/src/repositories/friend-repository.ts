import crypto from 'node:crypto';
import type {
  BlockedUserRecord,
  CreateReportInput,
  FriendRecord,
  FriendRequestRecord,
  FriendsOverview,
  FriendWallpaperPermissionStatus,
  InviteCodeInfo,
  PublicUserProfile,
  RelationshipStatus,
  UserSearchResult,
} from '@pane/shared';
import type { PaneDatabase } from '../db/database.js';

interface PublicUserRow {
  id: string;
  username: string;
  display_name: string;
  bio: string;
  status_text: string;
  avatar_asset_id: string | null;
}

interface FriendshipRow {
  id: string;
  requester_id: string;
  addressee_id: string;
  pair_key: string;
  status: 'pending' | 'accepted' | 'declined';
  created_at: string;
  updated_at: string;
}

interface InviteRow {
  code: string;
  creator_id: string;
  max_uses: number;
  uses_count: number;
  expires_at: string;
  created_at: string;
}

function makePairKey(userA: string, userB: string): string {
  return userA < userB ? `${userA}:${userB}` : `${userB}:${userA}`;
}

export function toPublicUserProfile(row: PublicUserRow): PublicUserProfile {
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

export class FriendRepository {
  private readonly now: () => number;

  constructor(private readonly db: PaneDatabase, now?: () => number) {
    this.now = now ?? (() => Date.now());
  }

  public isBlockedBetween(userA: string, userB: string): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 FROM blocks
         WHERE (blocker_id = ? AND blocked_id = ?)
            OR (blocker_id = ? AND blocked_id = ?)
         LIMIT 1`,
      )
      .get(userA, userB, userB, userA);
    return Boolean(row);
  }

  public areFriends(userA: string, userB: string): boolean {
    if (userA === userB) return false;
    if (this.isBlockedBetween(userA, userB)) return false;
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 FROM friendships
         WHERE pair_key = ? AND status = 'accepted'
         LIMIT 1`,
      )
      .get(makePairKey(userA, userB));
    return Boolean(row);
  }

  public searchUsers(query: string, requesterId: string): UserSearchResult[] {
    const trimmed = query.trim().replace(/^@/, '').slice(0, 64);
    if (trimmed.length < 2) return [];
    // Escape SQLite LIKE wildcards so '%' or '_' cannot enumerate arbitrary users (F-12)
    const escaped = trimmed.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const like = `%${escaped}%`;

    const rows = this.db.sqlite
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id
         FROM users u
         WHERE u.id != ?
           AND (
             u.username LIKE ? ESCAPE '\\' COLLATE NOCASE
             OR u.display_name LIKE ? ESCAPE '\\' COLLATE NOCASE
           )
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
                OR (b.blocker_id = u.id AND b.blocked_id = ?)
           )
         ORDER BY
           CASE WHEN u.username = ? COLLATE NOCASE THEN 0 ELSE 1 END,
           u.username ASC
         LIMIT 20`,
      )
      .all(
        requesterId,
        like,
        like,
        requesterId,
        requesterId,
        trimmed,
      ) as unknown as PublicUserRow[];

    const relStmt = this.db.sqlite.prepare(
      'SELECT * FROM friendships WHERE pair_key = ? LIMIT 1',
    );

    return rows.map((row) => {
      const f = relStmt.get(makePairKey(requesterId, row.id)) as unknown as
        | FriendshipRow
        | undefined;
      let relationship: RelationshipStatus = 'none';
      let friendshipId: string | null = null;
      if (f) {
        if (f.status === 'accepted') {
          relationship = 'friends';
          friendshipId = f.id;
        } else if (f.status === 'pending') {
          relationship =
            f.requester_id === requesterId
              ? 'outgoing_request'
              : 'incoming_request';
          friendshipId = f.id;
        }
      }
      return {
        ...toPublicUserProfile(row),
        relationship,
        friendshipId,
      };
    });
  }

  public sendRequest(
    requesterId: string,
    targetUserId: string,
  ):
    | { ok: true; status: 'pending' | 'accepted'; friendshipId: string }
    | { ok: false; code: number; error: string } {
    if (requesterId === targetUserId) {
      return { ok: false, code: 400, error: 'You cannot add yourself as a friend' };
    }

    const target = this.db.sqlite
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(targetUserId);
    if (!target) {
      return { ok: false, code: 404, error: 'User not found' };
    }

    if (this.isBlockedBetween(requesterId, targetUserId)) {
      return { ok: false, code: 403, error: 'Unable to send friend request to this user' };
    }

    const pairKey = makePairKey(requesterId, targetUserId);
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare('SELECT * FROM friendships WHERE pair_key = ? LIMIT 1')
        .get(pairKey) as unknown as FriendshipRow | undefined;

      if (existing) {
        if (existing.status === 'accepted') {
          return { ok: false, code: 409, error: 'You are already friends' };
        }
        if (existing.status === 'pending') {
          // If the other person already requested us, auto-accept!
          if (existing.addressee_id === requesterId) {
            this.db.sqlite
              .prepare(
                `UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?`,
              )
              .run(now, existing.id);
            return { ok: true, status: 'accepted', friendshipId: existing.id };
          }
          return { ok: false, code: 409, error: 'Friend request already sent' };
        }
        // Previously declined -> allow re-requesting cleanly
        this.db.sqlite
          .prepare(
            `UPDATE friendships
             SET requester_id = ?, addressee_id = ?, status = 'pending', updated_at = ?
             WHERE id = ?`,
          )
          .run(requesterId, targetUserId, now, existing.id);
        return { ok: true, status: 'pending', friendshipId: existing.id };
      }

      const id = crypto.randomUUID();
      this.db.sqlite
        .prepare(
          `INSERT INTO friendships (id, requester_id, addressee_id, pair_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(id, requesterId, targetUserId, pairKey, now, now);

      return { ok: true, status: 'pending', friendshipId: id };
    });
  }

  public respondToRequest(
    requestId: string,
    userId: string,
    action: 'accept' | 'decline',
  ):
    | { ok: true; requesterId: string; status: 'accepted' | 'declined' }
    | { ok: false; code: number; error: string } {
    const existing = this.db.sqlite
      .prepare('SELECT * FROM friendships WHERE id = ? LIMIT 1')
      .get(requestId) as unknown as FriendshipRow | undefined;

    if (!existing || existing.status !== 'pending') {
      return { ok: false, code: 404, error: 'Friend request not found' };
    }
    if (existing.addressee_id !== userId) {
      return { ok: false, code: 403, error: 'Only the recipient can respond to this request' };
    }
    if (this.isBlockedBetween(existing.requester_id, existing.addressee_id)) {
      return { ok: false, code: 403, error: 'Cannot respond to request from a blocked user' };
    }

    const nextStatus = action === 'accept' ? 'accepted' : 'declined';
    this.db.sqlite
      .prepare('UPDATE friendships SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, new Date().toISOString(), requestId);

    return { ok: true, requesterId: existing.requester_id, status: nextStatus };
  }

  public cancelRequest(
    requestId: string,
    userId: string,
  ):
    | { ok: true; addresseeId: string }
    | { ok: false; code: number; error: string } {
    const existing = this.db.sqlite
      .prepare('SELECT * FROM friendships WHERE id = ? LIMIT 1')
      .get(requestId) as unknown as FriendshipRow | undefined;

    if (!existing || existing.status !== 'pending') {
      return { ok: false, code: 404, error: 'Pending friend request not found' };
    }
    if (existing.requester_id !== userId) {
      return { ok: false, code: 403, error: 'Only the sender can cancel this request' };
    }

    this.db.sqlite.prepare('DELETE FROM friendships WHERE id = ?').run(requestId);
    return { ok: true, addresseeId: existing.addressee_id };
  }

  /**
   * Removes an accepted friendship AND revokes shared pane memberships
   * between the two users so removed friends cannot keep editing each other's screens.
   */
  public removeFriend(
    userId: string,
    friendUserId: string,
  ): { removed: boolean; revokedPaneIdsForFriend: string[]; revokedPaneIdsForUser: string[] } {
    const pairKey = makePairKey(userId, friendUserId);

    return this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare(
          `SELECT id FROM friendships WHERE pair_key = ? AND status = 'accepted' LIMIT 1`,
        )
        .get(pairKey) as { id: string } | undefined;

      if (!existing) {
        return {
          removed: false,
          revokedPaneIdsForFriend: [],
          revokedPaneIdsForUser: [],
        };
      }

      this.db.sqlite.prepare('DELETE FROM friendships WHERE id = ?').run(existing.id);

      const friendPanes = this.db.sqlite
        .prepare(
          `SELECT pm.pane_id FROM pane_members pm
           JOIN panes p ON p.id = pm.pane_id
           WHERE p.owner_id = ? AND pm.user_id = ?`,
        )
        .all(userId, friendUserId) as unknown as Array<{ pane_id: string }>;

      const userPanes = this.db.sqlite
        .prepare(
          `SELECT pm.pane_id FROM pane_members pm
           JOIN panes p ON p.id = pm.pane_id
           WHERE p.owner_id = ? AND pm.user_id = ?`,
        )
        .all(friendUserId, userId) as unknown as Array<{ pane_id: string }>;

      this.db.sqlite
        .prepare(
          `DELETE FROM pane_members
           WHERE user_id = ? AND pane_id IN (SELECT id FROM panes WHERE owner_id = ?)`,
        )
        .run(friendUserId, userId);

      this.db.sqlite
        .prepare(
          `DELETE FROM pane_members
           WHERE user_id = ? AND pane_id IN (SELECT id FROM panes WHERE owner_id = ?)`,
        )
        .run(userId, friendUserId);

      return {
        removed: true,
        revokedPaneIdsForFriend: friendPanes.map((r) => r.pane_id),
        revokedPaneIdsForUser: userPanes.map((r) => r.pane_id),
      };
    });
  }

  public blockUser(
    blockerId: string,
    blockedId: string,
  ):
    | {
        ok: true;
        revokedPaneIdsForBlocked: string[];
        revokedPaneIdsForBlocker: string[];
      }
    | { ok: false; code: number; error: string } {
    if (blockerId === blockedId) {
      return { ok: false, code: 400, error: 'You cannot block yourself' };
    }
    const target = this.db.sqlite
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(blockedId);
    if (!target) {
      return { ok: false, code: 404, error: 'User not found' };
    }

    const pairKey = makePairKey(blockerId, blockedId);
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      this.db.sqlite
        .prepare(
          `INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(blockerId, blockedId, now);

      this.db.sqlite
        .prepare('DELETE FROM friendships WHERE pair_key = ?')
        .run(pairKey);

      const blockedPanes = this.db.sqlite
        .prepare(
          `SELECT pm.pane_id FROM pane_members pm
           JOIN panes p ON p.id = pm.pane_id
           WHERE p.owner_id = ? AND pm.user_id = ?`,
        )
        .all(blockerId, blockedId) as unknown as Array<{ pane_id: string }>;

      const blockerPanes = this.db.sqlite
        .prepare(
          `SELECT pm.pane_id FROM pane_members pm
           JOIN panes p ON p.id = pm.pane_id
           WHERE p.owner_id = ? AND pm.user_id = ?`,
        )
        .all(blockedId, blockerId) as unknown as Array<{ pane_id: string }>;

      this.db.sqlite
        .prepare(
          `DELETE FROM pane_members
           WHERE user_id = ? AND pane_id IN (SELECT id FROM panes WHERE owner_id = ?)`,
        )
        .run(blockedId, blockerId);

      this.db.sqlite
        .prepare(
          `DELETE FROM pane_members
           WHERE user_id = ? AND pane_id IN (SELECT id FROM panes WHERE owner_id = ?)`,
        )
        .run(blockerId, blockedId);

      // Purge any undelivered offline-queued sticky notes between the two users in both directions
      this.db.sqlite
        .prepare(
          `DELETE FROM sticky_notes
           WHERE delivered_at IS NULL
             AND (
               (sender_id = ? AND recipient_id = ?)
               OR (sender_id = ? AND recipient_id = ?)
             )`,
        )
        .run(blockerId, blockedId, blockedId, blockerId);

      return {
        ok: true,
        revokedPaneIdsForBlocked: blockedPanes.map((r) => r.pane_id),
        revokedPaneIdsForBlocker: blockerPanes.map((r) => r.pane_id),
      };
    });
  }

  public unblockUser(blockerId: string, blockedId: string): void {
    this.db.sqlite
      .prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?')
      .run(blockerId, blockedId);
  }

  public userExists(userId: string): boolean {
    const row = this.db.sqlite
      .prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1')
      .get(userId);
    return Boolean(row);
  }

  public createReport(
    reporterId: string,
    input: CreateReportInput,
  ): { id: string; createdAt: string } {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO reports (id, reporter_id, reported_user_id, target_type, target_id, reason, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        reporterId,
        input.reportedUserId,
        input.targetType,
        input.targetId,
        input.reason,
        input.details,
        now,
      );
    return { id, createdAt: now };
  }

  public createInviteCode(
    creatorId: string,
    maxUses: number,
    expiresInHours: number,
  ): InviteCodeInfo {
    // 48 bits of CSPRNG entropy (12 hex chars) resists offline/online invite brute-forcing
    const code = `PANE-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + expiresInHours * 3600 * 1000,
    ).toISOString();
    const createdAt = now.toISOString();

    this.db.sqlite
      .prepare(
        `INSERT INTO invite_codes (code, creator_id, max_uses, uses_count, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
      .run(code, creatorId, maxUses, expiresAt, createdAt);

    return { code, maxUses, usesCount: 0, expiresAt, createdAt };
  }

  public redeemInviteCode(
    code: string,
    redeemerId: string,
  ):
    | { ok: true; creatorId: string; friendshipId: string }
    | { ok: false; code: number; error: string } {
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      const invite = this.db.sqlite
        .prepare('SELECT * FROM invite_codes WHERE code = ? COLLATE NOCASE LIMIT 1')
        .get(code) as unknown as InviteRow | undefined;

      if (!invite) {
        return { ok: false, code: 404, error: 'Invite code not found' };
      }
      if (invite.creator_id === redeemerId) {
        return { ok: false, code: 400, error: 'You cannot redeem your own invite code' };
      }
      if (Date.parse(invite.expires_at) <= this.now()) {
        return { ok: false, code: 410, error: 'Invite code has expired' };
      }
      if (invite.uses_count >= invite.max_uses) {
        return { ok: false, code: 410, error: 'Invite code has reached its use limit' };
      }
      if (this.isBlockedBetween(invite.creator_id, redeemerId)) {
        return { ok: false, code: 403, error: 'Cannot redeem invite from this user' };
      }

      // H-06: Prevent a previously unfriended user from reusing the same multi-use invite code
      const alreadyRedeemed = this.db.sqlite
        .prepare(
          'SELECT 1 FROM invite_code_redemptions WHERE code = ? AND user_id = ? LIMIT 1',
        )
        .get(invite.code, redeemerId);
      if (alreadyRedeemed) {
        return {
          ok: false,
          code: 409,
          error: 'You have already redeemed this invite code',
        };
      }

      const pairKey = makePairKey(invite.creator_id, redeemerId);
      const existing = this.db.sqlite
        .prepare('SELECT * FROM friendships WHERE pair_key = ? LIMIT 1')
        .get(pairKey) as unknown as FriendshipRow | undefined;

      let friendshipId: string;
      if (existing) {
        friendshipId = existing.id;
        if (existing.status === 'accepted') {
          return { ok: false, code: 409, error: 'You are already friends with this user' };
        }
        this.db.sqlite
          .prepare(`UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?`)
          .run(now, existing.id);
      } else {
        friendshipId = crypto.randomUUID();
        this.db.sqlite
          .prepare(
            `INSERT INTO friendships (id, requester_id, addressee_id, pair_key, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'accepted', ?, ?)`,
          )
          .run(friendshipId, invite.creator_id, redeemerId, pairKey, now, now);
      }

      this.db.sqlite
        .prepare('UPDATE invite_codes SET uses_count = uses_count + 1 WHERE code = ?')
        .run(invite.code);
      this.db.sqlite
        .prepare(
          'INSERT OR IGNORE INTO invite_code_redemptions (code, user_id, redeemed_at) VALUES (?, ?, ?)',
        )
        .run(invite.code, redeemerId, now);

      return { ok: true, creatorId: invite.creator_id, friendshipId };
    });
  }

  public getOverview(userId: string): FriendsOverview {
    const friendRows = this.db.sqlite
      .prepare(
        `SELECT
           f.id AS friendship_id,
           f.updated_at AS since,
           u.id, u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id,
           COALESCE(fwp_mine.status, 'active') AS my_wallpaper_permission,
           COALESCE(fwp_theirs.status, 'active') AS friend_wallpaper_permission
         FROM friendships f
         JOIN users u ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
         LEFT JOIN friend_wallpaper_permissions fwp_mine
           ON fwp_mine.owner_user_id = ? AND fwp_mine.friend_user_id = u.id
         LEFT JOIN friend_wallpaper_permissions fwp_theirs
           ON fwp_theirs.owner_user_id = u.id AND fwp_theirs.friend_user_id = ?
         WHERE (f.requester_id = ? OR f.addressee_id = ?)
           AND f.status = 'accepted'
         ORDER BY u.display_name ASC`,
      )
      .all(userId, userId, userId, userId, userId) as unknown as Array<
      PublicUserRow & {
        friendship_id: string;
        since: string;
        my_wallpaper_permission: FriendWallpaperPermissionStatus;
        friend_wallpaper_permission: FriendWallpaperPermissionStatus;
      }
    >;

    const incomingRows = this.db.sqlite
      .prepare(
        `SELECT
           f.id AS request_id, f.requester_id, f.addressee_id, f.status, f.created_at AS req_created_at,
           u.id, u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id
         FROM friendships f
         JOIN users u ON u.id = f.requester_id
         WHERE f.addressee_id = ? AND f.status = 'pending'
         ORDER BY f.created_at DESC`,
      )
      .all(userId) as unknown as Array<
      PublicUserRow & {
        request_id: string;
        requester_id: string;
        addressee_id: string;
        status: 'pending';
        req_created_at: string;
      }
    >;

    const outgoingRows = this.db.sqlite
      .prepare(
        `SELECT
           f.id AS request_id, f.requester_id, f.addressee_id, f.status, f.created_at AS req_created_at,
           u.id, u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id
         FROM friendships f
         JOIN users u ON u.id = f.addressee_id
         WHERE f.requester_id = ? AND f.status = 'pending'
         ORDER BY f.created_at DESC`,
      )
      .all(userId) as unknown as Array<
      PublicUserRow & {
        request_id: string;
        requester_id: string;
        addressee_id: string;
        status: 'pending';
        req_created_at: string;
      }
    >;

    const blockedRows = this.db.sqlite
      .prepare(
        `SELECT
           b.created_at AS blocked_at,
           u.id, u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id
         FROM blocks b
         JOIN users u ON u.id = b.blocked_id
         WHERE b.blocker_id = ?
         ORDER BY b.created_at DESC`,
      )
      .all(userId) as unknown as Array<PublicUserRow & { blocked_at: string }>;

    const sharedWallStmt = this.db.sqlite.prepare(
      `SELECT usw.asset_id, usw.sharing_enabled, usw.updated_at, a.sha256
       FROM user_shared_wallpapers usw
       JOIN assets a ON a.id = usw.asset_id
       WHERE usw.user_id = ?
       LIMIT 1`,
    );
    // Restrict friend-visible active temporary wallpaper metadata strictly to Panes where the
    // requesting friend is a member (exact parity with WallpaperLifecycleRepository.resolveLatestActiveWallpaperAsset)
    // so third-party private temporary photos and private solo canvases NEVER leak across unrelated friends.
    const activeTempForRequesterStmt = this.db.sqlite.prepare(
      `SELECT p.background_asset_id AS asset_id, a.sha256, COALESCE(tw.applied_at, tw.updated_at) AS updated_at
       FROM temporary_wallpapers tw
       JOIN panes p ON p.id = tw.pane_id
       JOIN assets a ON a.id = p.background_asset_id
       WHERE tw.recipient_user_id = ?
         AND tw.status = 'applied'
         AND (tw.revert_at IS NULL OR tw.revert_at > ?)
         AND p.background_asset_id IS NOT NULL
         AND (
           a.owner_id = ?
           OR EXISTS (
             SELECT 1 FROM pane_members pm
             WHERE pm.pane_id = tw.pane_id AND pm.user_id = ?
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM blocks b
           WHERE (b.blocker_id = a.owner_id AND b.blocked_id = ?)
              OR (b.blocker_id = ? AND b.blocked_id = a.owner_id)
         )
       ORDER BY COALESCE(tw.applied_at, tw.updated_at) DESC, tw.version DESC
       LIMIT 1`,
    );

    const friends: FriendRecord[] = friendRows.map((r) => {
      let wallpaperThumbUrl: string | null = null;
      let wallpaperUpdatedAt: string | null = null;

      const sharedRow = sharedWallStmt.get(r.id) as
        | {
            asset_id: string;
            sharing_enabled: number;
            updated_at: string;
            sha256: string;
          }
        | undefined;

      if (!sharedRow || sharedRow.sharing_enabled === 1) {
        const candidates: Array<{ sha256: string; updatedAt: string; priority: number }> = [];
        if (sharedRow) {
          candidates.push({
            sha256: sharedRow.sha256,
            updatedAt: sharedRow.updated_at,
            priority: 3,
          });
        }
        const tempRow = activeTempForRequesterStmt.get(
          r.id,
          new Date(this.now()).toISOString(),
          r.id,
          userId,
          userId,
          userId,
        ) as
          | { asset_id: string; sha256: string; updated_at: string }
          | undefined;
        if (tempRow) {
          candidates.push({
            sha256: tempRow.sha256,
            updatedAt: tempRow.updated_at,
            priority: 2,
          });
        }
        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            const diff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
            if (diff !== 0) return diff;
            return b.priority - a.priority;
          });
          const best = candidates[0]!;
          wallpaperThumbUrl = `/api/friends/${r.id}/wallpaper-thumbnail?v=${best.sha256.slice(0, 12)}`;
          wallpaperUpdatedAt = best.updatedAt;
        }
      }

      return {
        friendshipId: r.friendship_id,
        since: r.since,
        user: toPublicUserProfile(r),
        wallpaperThumbUrl,
        wallpaperUpdatedAt,
        myWallpaperPermission: r.my_wallpaper_permission,
        friendWallpaperPermission: r.friend_wallpaper_permission,
      };
    });

    const incomingRequests: FriendRequestRecord[] = incomingRows.map((r) => ({
      id: r.request_id,
      requesterId: r.requester_id,
      addresseeId: r.addressee_id,
      status: r.status,
      createdAt: r.req_created_at,
      user: toPublicUserProfile(r),
    }));

    const outgoingRequests: FriendRequestRecord[] = outgoingRows.map((r) => ({
      id: r.request_id,
      requesterId: r.requester_id,
      addresseeId: r.addressee_id,
      status: r.status,
      createdAt: r.req_created_at,
      user: toPublicUserProfile(r),
    }));

    const blocked: BlockedUserRecord[] = blockedRows.map((r) => ({
      blockedAt: r.blocked_at,
      user: toPublicUserProfile(r),
    }));

    return { friends, incomingRequests, outgoingRequests, blocked };
  }
}
