import crypto from 'node:crypto';
import type {
  BackgroundCrop,
  CanvasAspectRatio,
  PaneKind,
  PaneMemberInfo,
  PaneRole,
  PaneSummary,
  WallpaperTarget,
} from '@pane/shared';
import type { PaneDatabase } from '../db/database.js';
import { toPublicUserProfile } from './friend-repository.js';

export interface PaneWithMemberRow {
  id: string;
  owner_id: string;
  title: string;
  kind: PaneKind;
  wallpaper_target: WallpaperTarget;
  background_asset_id: string | null;
  background_crop_json: string | null;
  aspect_ratio: CanvasAspectRatio;
  current_seq: number;
  created_at: string;
  updated_at: string;
  member_role: PaneRole;
  member_can_change_wallpaper: number;
  member_auto_apply_wallpaper: number;
  member_wallpaper_target_override: WallpaperTarget | null;
  member_count: number;
}

interface JoinedMemberRow {
  pane_id: string;
  user_id: string;
  role: PaneRole;
  can_change_wallpaper: number;
  auto_apply_wallpaper: number;
  wallpaper_target_override: WallpaperTarget | null;
  added_by: string;
  created_at: string;
  username: string;
  display_name: string;
  bio: string;
  status_text: string;
  avatar_asset_id: string | null;
}

function parseCrop(raw: string | null): BackgroundCrop | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BackgroundCrop;
  } catch {
    return null;
  }
}

export function toPaneSummary(row: PaneWithMemberRow): PaneSummary {
  return {
    id: row.id,
    ownerId: row.owner_id,
    title: row.title,
    kind: row.kind,
    wallpaperTarget: row.wallpaper_target,
    backgroundAssetId: row.background_asset_id,
    backgroundUrl: row.background_asset_id
      ? `/api/assets/${row.background_asset_id}`
      : null,
    backgroundCrop: parseCrop(row.background_crop_json),
    aspectRatio: row.aspect_ratio,
    currentSeq: row.current_seq,
    role: row.member_role,
    canChangeWallpaper:
      row.member_role === 'owner' || row.member_can_change_wallpaper === 1,
    autoApplyWallpaper: row.member_auto_apply_wallpaper === 1,
    wallpaperTargetOverride: row.member_wallpaper_target_override,
    memberCount: row.member_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PaneRepository {
  constructor(private readonly db: PaneDatabase) {}

  public create(input: {
    ownerId: string;
    title: string;
    kind: PaneKind;
    wallpaperTarget: WallpaperTarget;
    aspectRatio: CanvasAspectRatio;
    backgroundAssetId: string | null;
    backgroundCrop: BackgroundCrop | null;
  }): PaneWithMemberRow {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const cropJson = input.backgroundCrop
      ? JSON.stringify(input.backgroundCrop)
      : null;

    return this.db.transaction(() => {
      this.db.sqlite
        .prepare(
          `INSERT INTO panes (
             id, owner_id, title, kind, wallpaper_target,
             background_asset_id, background_crop_json, aspect_ratio,
             current_seq, created_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          input.ownerId,
          input.title,
          input.kind,
          input.wallpaperTarget,
          input.backgroundAssetId,
          cropJson,
          input.aspectRatio,
          now,
          now,
        );

      this.db.sqlite
        .prepare(
          `INSERT INTO pane_members (
             pane_id, user_id, role, can_change_wallpaper,
             auto_apply_wallpaper, wallpaper_target_override, added_by, created_at
           )
           VALUES (?, ?, 'owner', 1, 0, NULL, ?, ?)`,
        )
        .run(id, input.ownerId, input.ownerId, now);

      return this.findByIdForUser(id, input.ownerId)!;
    });
  }

  public listForUser(userId: string): PaneWithMemberRow[] {
    return this.db.sqlite
      .prepare(
        `SELECT
           p.*,
           pm.role AS member_role,
           pm.can_change_wallpaper AS member_can_change_wallpaper,
           pm.auto_apply_wallpaper AS member_auto_apply_wallpaper,
           pm.wallpaper_target_override AS member_wallpaper_target_override,
           (SELECT COUNT(*) FROM pane_members pm2 WHERE pm2.pane_id = p.id) AS member_count
         FROM panes p
         JOIN pane_members pm ON pm.pane_id = p.id
         WHERE pm.user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = p.owner_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = p.owner_id)
           )
         ORDER BY p.updated_at DESC`,
      )
      .all(userId, userId, userId) as unknown as PaneWithMemberRow[];
  }

  public findByIdForUser(
    paneId: string,
    userId: string,
  ): PaneWithMemberRow | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT
           p.*,
           pm.role AS member_role,
           pm.can_change_wallpaper AS member_can_change_wallpaper,
           pm.auto_apply_wallpaper AS member_auto_apply_wallpaper,
           pm.wallpaper_target_override AS member_wallpaper_target_override,
           (SELECT COUNT(*) FROM pane_members pm2 WHERE pm2.pane_id = p.id) AS member_count
         FROM panes p
         JOIN pane_members pm ON pm.pane_id = p.id
         WHERE p.id = ? AND pm.user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = p.owner_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = p.owner_id)
           )
         LIMIT 1`,
      )
      .get(paneId, userId, userId, userId) as unknown as PaneWithMemberRow | undefined;
    return row ?? null;
  }

  public update(
    paneId: string,
    userId: string,
    patch: {
      title?: string;
      kind?: PaneKind;
      wallpaperTarget?: WallpaperTarget;
      aspectRatio?: CanvasAspectRatio;
      backgroundAssetId?: string | null;
      backgroundCrop?: BackgroundCrop | null;
    },
  ): PaneWithMemberRow | null {
    const existing = this.findByIdForUser(paneId, userId);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextTitle = patch.title ?? existing.title;
    const nextBgAsset =
      patch.backgroundAssetId !== undefined
        ? patch.backgroundAssetId
        : existing.background_asset_id;
    const nextKind =
      patch.kind ?? (nextBgAsset ? 'wallpaper' : existing.kind);
    const nextTarget = patch.wallpaperTarget ?? existing.wallpaper_target;
    const nextAspect = patch.aspectRatio ?? existing.aspect_ratio;
    const nextCropJson =
      patch.backgroundCrop !== undefined
        ? patch.backgroundCrop
          ? JSON.stringify(patch.backgroundCrop)
          : null
        : existing.background_crop_json;

    this.db.sqlite
      .prepare(
        `UPDATE panes
         SET title = ?, kind = ?, wallpaper_target = ?, aspect_ratio = ?,
             background_asset_id = ?, background_crop_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextKind,
        nextTarget,
        nextAspect,
        nextBgAsset,
        nextCropJson,
        now,
        paneId,
      );

    return this.findByIdForUser(paneId, userId);
  }

  public delete(paneId: string): void {
    this.db.sqlite.prepare('DELETE FROM panes WHERE id = ?').run(paneId);
  }

  /**
   * Returns the user's own personal solo canvas (1-member Pane), creating it idempotently if absent.
   */
  public findOrCreatePersonalPane(userId: string): PaneWithMemberRow {
    const existing = this.db.sqlite
      .prepare(
        `SELECT
           p.*,
           pm.role AS member_role,
           pm.can_change_wallpaper AS member_can_change_wallpaper,
           pm.auto_apply_wallpaper AS member_auto_apply_wallpaper,
           pm.wallpaper_target_override AS member_wallpaper_target_override,
           (SELECT COUNT(*) FROM pane_members pm2 WHERE pm2.pane_id = p.id) AS member_count
         FROM panes p
         JOIN pane_members pm ON pm.pane_id = p.id
         WHERE p.owner_id = ?
           AND pm.user_id = ?
           AND (SELECT COUNT(*) FROM pane_members pm3 WHERE pm3.pane_id = p.id) = 1
         ORDER BY CASE WHEN p.title = 'My Pane' THEN 0 ELSE 1 END,
                  p.updated_at DESC
         LIMIT 1`,
      )
      .get(userId, userId) as unknown as PaneWithMemberRow | undefined;

    if (existing) return existing;

    return this.create({
      ownerId: userId,
      title: 'My Pane',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      aspectRatio: '9:16',
      backgroundAssetId: null,
      backgroundCrop: null,
    });
  }

  /**
   * Returns the shared 1:1 canvas between `userId` and accepted friend `friendUserId`,
   * creating it idempotently with both users as editors (canChangeWallpaper = true) if absent.
   */
  public findOrCreateDirectFriendPane(
    userId: string,
    friendUserId: string,
    friendDisplayName: string,
  ): PaneWithMemberRow {
    const existing = this.db.sqlite
      .prepare(
        `SELECT
           p.*,
           pm.role AS member_role,
           pm.can_change_wallpaper AS member_can_change_wallpaper,
           pm.auto_apply_wallpaper AS member_auto_apply_wallpaper,
           pm.wallpaper_target_override AS member_wallpaper_target_override,
           2 AS member_count
         FROM panes p
         JOIN pane_members pm ON pm.pane_id = p.id AND pm.user_id = ?
         JOIN pane_members pm_friend ON pm_friend.pane_id = p.id AND pm_friend.user_id = ?
         WHERE (SELECT COUNT(*) FROM pane_members pm3 WHERE pm3.pane_id = p.id) = 2
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = p.owner_id AND b.blocked_id = ?)
                OR (b.blocker_id = ? AND b.blocked_id = p.owner_id)
           )
         ORDER BY p.updated_at DESC
         LIMIT 1`,
      )
      .get(userId, friendUserId, userId, userId) as unknown as PaneWithMemberRow | undefined;

    if (existing) {
      return existing;
    }

    const created = this.create({
      ownerId: userId,
      title: friendDisplayName.slice(0, 64) || 'Shared Pane',
      kind: 'wallpaper',
      wallpaperTarget: 'both',
      aspectRatio: '9:16',
      backgroundAssetId: null,
      backgroundCrop: null,
    });

    this.addOrUpdateMember(created.id, friendUserId, 'editor', true, userId);
    return this.findByIdForUser(created.id, userId)!;
  }

  /**
   * Returns true if `ownerUserId` owns any Pane where `memberUserId` is currently restricted
   * (i.e. downgraded to viewer, sticky_only, or editor without wallpaper permission).
   */
  public hasOwnerRestrictedMember(
    ownerUserId: string,
    memberUserId: string,
  ): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT 1
         FROM panes p
         JOIN pane_members pm
           ON pm.pane_id = p.id
          AND pm.user_id = ?
         WHERE p.owner_id = ?
           AND NOT (pm.role = 'editor' AND pm.can_change_wallpaper = 1)
         LIMIT 1`,
      )
      .get(memberUserId, ownerUserId);
    return Boolean(row);
  }

  // --- Phase 3: Pane Sharing & Member Permissions ---

  public listMembers(paneId: string): PaneMemberInfo[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT
           pm.pane_id, pm.user_id, pm.role, pm.can_change_wallpaper,
           pm.auto_apply_wallpaper, pm.wallpaper_target_override,
           pm.added_by, pm.created_at,
           u.username, u.display_name, u.bio, u.status_text, u.avatar_asset_id
         FROM pane_members pm
         JOIN users u ON u.id = pm.user_id
         WHERE pm.pane_id = ?
         ORDER BY CASE pm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 WHEN 'sticky_only' THEN 2 ELSE 3 END,
                  u.display_name ASC`,
      )
      .all(paneId) as unknown as JoinedMemberRow[];

    return rows.map((r) => ({
      paneId: r.pane_id,
      userId: r.user_id,
      role: r.role,
      canChangeWallpaper: r.role === 'owner' || r.can_change_wallpaper === 1,
      autoApplyWallpaper: r.auto_apply_wallpaper === 1,
      wallpaperTargetOverride: r.wallpaper_target_override,
      addedBy: r.added_by,
      createdAt: r.created_at,
      user: toPublicUserProfile({
        id: r.user_id,
        username: r.username,
        display_name: r.display_name,
        bio: r.bio,
        status_text: r.status_text,
        avatar_asset_id: r.avatar_asset_id,
      }),
    }));
  }

  public addOrUpdateMember(
    paneId: string,
    targetUserId: string,
    role: Exclude<PaneRole, 'owner'>,
    canChangeWallpaper: boolean,
    addedBy: string,
  ): PaneMemberInfo | null {
    const now = new Date().toISOString();
    const canWallInt = role === 'editor' && canChangeWallpaper ? 1 : 0;

    const existing = this.db.sqlite
      .prepare('SELECT role FROM pane_members WHERE pane_id = ? AND user_id = ?')
      .get(paneId, targetUserId) as { role: PaneRole } | undefined;

    if (existing?.role === 'owner') {
      return null;
    }

    if (existing) {
      this.db.sqlite
        .prepare(
          `UPDATE pane_members
           SET role = ?, can_change_wallpaper = ?
           WHERE pane_id = ? AND user_id = ?`,
        )
        .run(role, canWallInt, paneId, targetUserId);
    } else {
      this.db.sqlite
        .prepare(
          `INSERT INTO pane_members (
             pane_id, user_id, role, can_change_wallpaper,
             auto_apply_wallpaper, wallpaper_target_override, added_by, created_at
           )
           VALUES (?, ?, ?, ?, 0, NULL, ?, ?)`,
        )
        .run(paneId, targetUserId, role, canWallInt, addedBy, now);
    }

    return this.listMembers(paneId).find((m) => m.userId === targetUserId) ?? null;
  }

  public removeMember(paneId: string, targetUserId: string): boolean {
    const existing = this.db.sqlite
      .prepare('SELECT role FROM pane_members WHERE pane_id = ? AND user_id = ?')
      .get(paneId, targetUserId) as { role: PaneRole } | undefined;

    if (!existing || existing.role === 'owner') {
      return false;
    }

    this.db.sqlite
      .prepare('DELETE FROM pane_members WHERE pane_id = ? AND user_id = ?')
      .run(paneId, targetUserId);
    return true;
  }

  public updateMemberPreferences(
    paneId: string,
    userId: string,
    patch: {
      autoApplyWallpaper?: boolean;
      wallpaperTargetOverride?: WallpaperTarget | null;
    },
  ): PaneWithMemberRow | null {
    const existing = this.findByIdForUser(paneId, userId);
    if (!existing) return null;

    const nextAuto =
      patch.autoApplyWallpaper !== undefined
        ? patch.autoApplyWallpaper
          ? 1
          : 0
        : existing.member_auto_apply_wallpaper;
    const nextOverride =
      patch.wallpaperTargetOverride !== undefined
        ? patch.wallpaperTargetOverride
        : existing.member_wallpaper_target_override;

    this.db.sqlite
      .prepare(
        `UPDATE pane_members
         SET auto_apply_wallpaper = ?, wallpaper_target_override = ?
         WHERE pane_id = ? AND user_id = ?`,
      )
      .run(nextAuto, nextOverride, paneId, userId);

    return this.findByIdForUser(paneId, userId);
  }
}
