import crypto from 'node:crypto';
import type { UserProfile } from '@dela/shared';
import type { DelaDatabase } from '../db/database.js';

export interface UserRow {
  id: string;
  username: string;
  email: string;
  password_hash: string;
  display_name: string;
  bio: string;
  status_text: string;
  avatar_asset_id: string | null;
  token_version: number;
  terms_accepted_at: string | null;
  terms_version: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeletedAccountCleanupInfo {
  deleted: boolean;
  storageKeys: string[];
  preservedSharedAssetIds: string[];
  revokedGrants: Array<{
    grantId: string;
    deviceId: string;
    ownerUserId: string;
    granteeUserId: string;
  }>;
  sharedDelaIds: string[];
  ownedDelaCollaborators: Array<{ delaId: string; userId: string }>;
  friendIds: string[];
}

export function toUserProfile(row: UserRow): UserProfile {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    displayName: row.display_name,
    bio: row.bio,
    statusText: row.status_text,
    avatarAssetId: row.avatar_asset_id,
    avatarUrl: row.avatar_asset_id ? `/api/assets/${row.avatar_asset_id}` : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class UserRepository {
  constructor(private readonly db: DelaDatabase) {}

  public findById(id: string): UserRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id) as UserRow | undefined;
    return row ?? null;
  }

  public findByEmail(email: string): UserRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE')
      .get(email) as UserRow | undefined;
    return row ?? null;
  }

  public findByUsername(username: string): UserRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
      .get(username) as UserRow | undefined;
    return row ?? null;
  }

  public findByIdentifier(identifier: string): UserRow | null {
    const trimmed = identifier.trim();
    if (trimmed.includes('@')) {
      return this.findByEmail(trimmed);
    }
    return this.findByUsername(trimmed);
  }

  public create(input: {
    username: string;
    email: string;
    passwordHash: string;
    displayName: string;
    termsAcceptedAt?: string | null;
    termsVersion?: string | null;
  }): UserRow {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO users (
           id, username, email, password_hash, display_name, bio, status_text,
           avatar_asset_id, terms_accepted_at, terms_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, '', '', NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.username,
        input.email,
        input.passwordHash,
        input.displayName,
        input.termsAcceptedAt ?? null,
        input.termsVersion ?? null,
        now,
        now,
      );

    return this.findById(id)!;
  }

  public updateProfile(
    userId: string,
    patch: {
      displayName?: string;
      username?: string;
      bio?: string;
      statusText?: string;
      avatarAssetId?: string | null;
    },
  ): UserRow | null {
    const existing = this.findById(userId);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextDisplayName = patch.displayName ?? existing.display_name;
    const nextUsername = patch.username ?? existing.username;
    const nextBio = patch.bio ?? existing.bio;
    const nextStatus = patch.statusText ?? existing.status_text;
    const nextAvatar =
      patch.avatarAssetId !== undefined
        ? patch.avatarAssetId
        : existing.avatar_asset_id;

    this.db.sqlite
      .prepare(
        `UPDATE users
         SET display_name = ?, username = ?, bio = ?, status_text = ?, avatar_asset_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextDisplayName,
        nextUsername,
        nextBio,
        nextStatus,
        nextAvatar,
        now,
        userId,
      );

    return this.findById(userId);
  }

  public updatePasswordHash(userId: string, passwordHash: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, now, userId);
  }

  /**
   * Permanently deletes a user account and ALL personal data inside a single atomic
   * SQLite transaction (F-09 / GDPR Art. 17 + DEL 8 shared-asset safety):
   *
   * - Never deletes assets (or physical files under `uploads/`) that are still actively
   *   referenced by surviving Delas owned by other users; instead transfers ownership of
   *   those shared Dela assets to the surviving Dela owner while erasing the deleted
   *   user's identity from all tables.
   * - Always erases the deleted user's private avatars, owned Delas, Sticky Notes, and
   *   all unreferenced assets, recording their storage keys in `pending_file_deletions`
   *   within the SAME atomic transaction so DB and filesystem stay consistent even across crashes.
   */
  public deleteAccount(userId: string): DeletedAccountCleanupInfo {
    return this.db.transaction(() => {
      const existing = this.findById(userId);
      if (!existing) {
        return {
          deleted: false,
          storageKeys: [],
          preservedSharedAssetIds: [],
          revokedGrants: [],
          sharedDelaIds: [],
          ownedDelaCollaborators: [],
          friendIds: [],
        };
      }

      const now = new Date().toISOString();

      // 1. Collect non-revoked trust grants involving this user (for friend WS/FCM revocation)
      const grantRows = this.db.sqlite
        .prepare(
          `SELECT id, device_id, owner_user_id, grantee_user_id
           FROM device_trust_grants
           WHERE status != 'revoked'
             AND (owner_user_id = ? OR grantee_user_id = ?)`,
        )
        .all(userId, userId) as unknown as Array<{
        id: string;
        device_id: string;
        owner_user_id: string;
        grantee_user_id: string;
      }>;

      // 1b. Collect all friends/requesters so online peers immediately remove this user from their UI
      const friendPeerRows = this.db.sqlite
        .prepare(
          `SELECT CASE WHEN requester_id = ? THEN addressee_id ELSE requester_id END AS peer_id
           FROM friendships
           WHERE requester_id = ? OR addressee_id = ?`,
        )
        .all(userId, userId, userId) as unknown as Array<{ peer_id: string }>;

      // 2. Collect shared delas this user participates in (not owned) and collaborators on delas this user owns
      const sharedDelaRows = this.db.sqlite
        .prepare(
          `SELECT pm.dela_id
           FROM dela_members pm
           JOIN delas p ON p.id = pm.dela_id
           WHERE pm.user_id = ? AND p.owner_id != ?`,
        )
        .all(userId, userId) as unknown as Array<{ dela_id: string }>;

      const ownedCollabRows = this.db.sqlite
        .prepare(
          `SELECT pm.dela_id, pm.user_id
           FROM dela_members pm
           JOIN delas p ON p.id = pm.dela_id
           WHERE p.owner_id = ? AND pm.user_id != ?`,
        )
        .all(userId, userId) as unknown as Array<{ dela_id: string; user_id: string }>;

      // 3. Delete delas owned by this user first (cascades their dela_members, canvas_ops, dela_assets, device_sync_state)
      this.db.sqlite.prepare('DELETE FROM delas WHERE owner_id = ?').run(userId);

      // 4. Reassign `dela_members.added_by`, `dela_assets.added_by`, and `canvas_ops.actor_id`
      //    on surviving delas owned by OTHER users so surviving collaborators keep intact delas
      //    while erasing all identity links to the deleted user.
      this.db.sqlite
        .prepare(
          `UPDATE dela_members
           SET added_by = (SELECT p.owner_id FROM delas p WHERE p.id = dela_members.dela_id)
           WHERE added_by = ?`,
        )
        .run(userId);
      this.db.sqlite
        .prepare(
          `UPDATE dela_assets
           SET added_by = (SELECT p.owner_id FROM delas p WHERE p.id = dela_assets.dela_id)
           WHERE added_by = ?`,
        )
        .run(userId);
      this.db.sqlite
        .prepare(
          `UPDATE canvas_ops
           SET actor_id = (SELECT p.owner_id FROM delas p WHERE p.id = canvas_ops.dela_id),
               client_op_id = client_op_id || ':del:' || op_id
           WHERE actor_id = ?`,
        )
        .run(userId);

      // 5. Explicitly purge personal social, messaging, device, and session rows
      this.db.sqlite
        .prepare('DELETE FROM sticky_notes WHERE sender_id = ? OR recipient_id = ?')
        .run(userId, userId);
      this.db.sqlite
        .prepare('DELETE FROM reports WHERE reporter_id = ? OR reported_user_id = ?')
        .run(userId, userId);
      this.db.sqlite
        .prepare('DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?')
        .run(userId, userId);
      this.db.sqlite
        .prepare('DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?')
        .run(userId, userId);
      this.db.sqlite
        .prepare('DELETE FROM invite_codes WHERE creator_id = ?')
        .run(userId);
      this.db.sqlite
        .prepare(
          `DELETE FROM device_trust_grants
           WHERE owner_user_id = ? OR grantee_user_id = ? OR requested_by_user_id = ?`,
        )
        .run(userId, userId, userId);
      this.db.sqlite.prepare('DELETE FROM devices WHERE user_id = ?').run(userId);
      this.db.sqlite
        .prepare('DELETE FROM refresh_tokens WHERE user_id = ?')
        .run(userId);
      this.db.sqlite
        .prepare('DELETE FROM revoked_access_tokens WHERE user_id = ?')
        .run(userId);
      this.db.sqlite
        .prepare('DELETE FROM dela_members WHERE user_id = ?')
        .run(userId);
      this.db.sqlite
        .prepare('DELETE FROM user_shared_wallpapers WHERE user_id = ?')
        .run(userId);
      // C-03: Delete all temporary wallpapers belonging to this user as recipient AND unapplied
      // pending rows they sent, while anonymizing (`sender_user_id = NULL`) any active 24h
      // temporary wallpapers still displayed on surviving recipients' devices so their auto-revert
      // continues working seamlessly without retaining deleted user PII.
      // Clear pending device_sync_state rows created by this deleted sender on surviving multi-member delas
      const pendingSentDelas = this.db.sqlite
        .prepare(
          `SELECT DISTINCT device_id, dela_id
           FROM temporary_wallpapers
           WHERE sender_user_id = ? AND status = 'pending' AND dela_id IS NOT NULL`,
        )
        .all(userId) as unknown as Array<{ device_id: string; dela_id: string }>;
      for (const row of pendingSentDelas) {
        this.db.sqlite
          .prepare(
            `UPDATE device_sync_state
             SET status = 'synced', updated_at = ?
             WHERE device_id = ? AND dela_id = ? AND status = 'pending'`,
          )
          .run(now, row.device_id, row.dela_id);
      }

      this.db.sqlite
        .prepare(
          `DELETE FROM temporary_wallpapers
           WHERE recipient_user_id = ?
              OR (sender_user_id = ? AND status = 'pending')`,
        )
        .run(userId, userId);
      this.db.sqlite
        .prepare(
          `UPDATE temporary_wallpapers
           SET sender_user_id = NULL
           WHERE sender_user_id = ?`,
        )
        .run(userId);

      // 6. Inspect all assets owned by this user AFTER personal delas & sticky notes are removed.
      //    - Private avatars are ALWAYS deleted.
      //    - Non-avatar assets still actively referenced by a surviving Dela owned by another user
      //      have ownership transferred to that surviving Dela's owner so their content never breaks.
      //    - All unreferenced assets are deleted and their storage_keys are written atomically to
      //      `pending_file_deletions` for crash-safe physical cleanup.
      const ownedAssets = this.db.sqlite
        .prepare('SELECT id, kind, storage_key FROM assets WHERE owner_id = ?')
        .all(userId) as unknown as Array<{
        id: string;
        kind: string;
        storage_key: string;
      }>;

      const preservedSharedAssetIds: string[] = [];
      const storageKeys: string[] = [];

      for (const asset of ownedAssets) {
        if (asset.kind !== 'avatar') {
          const survivingBgOwner = this.db.sqlite
            .prepare(
              `SELECT owner_id FROM delas
               WHERE background_asset_id = ? AND owner_id != ?
               LIMIT 1`,
            )
            .get(asset.id, userId) as { owner_id: string } | undefined;

          const survivingLinkedOwner = survivingBgOwner
            ? null
            : (this.db.sqlite
                .prepare(
                  `SELECT p.owner_id
                   FROM dela_assets pa
                   JOIN delas p ON p.id = pa.dela_id
                   WHERE pa.asset_id = ? AND p.owner_id != ?
                   LIMIT 1`,
                )
                .get(asset.id, userId) as { owner_id: string } | undefined);

          const survivingOpOwner =
            survivingBgOwner || survivingLinkedOwner
              ? null
              : (this.db.sqlite
                  .prepare(
                    `SELECT p.owner_id
                     FROM canvas_ops co
                     JOIN delas p ON p.id = co.dela_id
                     WHERE p.owner_id != ? AND co.payload_json LIKE ?
                     LIMIT 1`,
                  )
                  .get(userId, `%${asset.id}%`) as { owner_id: string } | undefined);

          const survivingOwnerId =
            survivingBgOwner?.owner_id ??
            survivingLinkedOwner?.owner_id ??
            survivingOpOwner?.owner_id ??
            (this.db.sqlite
              .prepare(
                `SELECT user_id AS owner_id FROM user_shared_wallpapers
                 WHERE asset_id = ? AND user_id != ?
                 LIMIT 1`,
              )
              .get(asset.id, userId) as { owner_id: string } | undefined)?.owner_id ??
            (this.db.sqlite
              .prepare(
                `SELECT recipient_user_id AS owner_id FROM temporary_wallpapers
                 WHERE original_asset_id = ? AND recipient_user_id != ?
                   AND status IN ('pending','applied','expired_pending_revert','revert_failed')
                 LIMIT 1`,
              )
              .get(asset.id, userId) as { owner_id: string } | undefined)?.owner_id ??
            null;

          if (survivingOwnerId) {
            this.db.sqlite
              .prepare('UPDATE assets SET owner_id = ? WHERE id = ?')
              .run(survivingOwnerId, asset.id);
            preservedSharedAssetIds.push(asset.id);
            continue;
          }
        }

        // Safe to delete: not referenced by any surviving user's dela or sticky note
        this.db.sqlite.prepare('DELETE FROM assets WHERE id = ?').run(asset.id);

        const stillReferencedKey = this.db.sqlite
          .prepare('SELECT 1 FROM assets WHERE storage_key = ? LIMIT 1')
          .get(asset.storage_key);
        if (!stillReferencedKey) {
          this.db.sqlite
            .prepare(
              `INSERT OR IGNORE INTO pending_file_deletions (storage_key, created_at)
               VALUES (?, ?)`,
            )
            .run(asset.storage_key, now);
          storageKeys.push(asset.storage_key);
        }
      }

      this.db.sqlite.prepare('DELETE FROM users WHERE id = ?').run(userId);

      return {
        deleted: true,
        storageKeys,
        preservedSharedAssetIds,
        revokedGrants: grantRows.map((r) => ({
          grantId: r.id,
          deviceId: r.device_id,
          ownerUserId: r.owner_user_id,
          granteeUserId: r.grantee_user_id,
        })),
        sharedDelaIds: sharedDelaRows.map((r) => r.dela_id),
        ownedDelaCollaborators: ownedCollabRows.map((r) => ({
          delaId: r.dela_id,
          userId: r.user_id,
        })),
        friendIds: Array.from(new Set(friendPeerRows.map((r) => r.peer_id))),
      };
    });
  }

  public incrementTokenVersion(userId: string): number {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE users
         SET token_version = token_version + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, userId);

    const row = this.db.sqlite
      .prepare('SELECT token_version FROM users WHERE id = ?')
      .get(userId) as { token_version: number } | undefined;

    return row?.token_version ?? 1;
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
}
