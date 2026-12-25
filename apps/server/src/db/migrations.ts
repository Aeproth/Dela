import type { DatabaseSync } from 'node:sqlite';

interface Migration {
  id: string;
  sql: string;
  run?: (db: DatabaseSync) => void;
}

const MIGRATIONS: Migration[] = [
  {
    id: '001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        bio TEXT NOT NULL DEFAULT '',
        status_text TEXT NOT NULL DEFAULT '',
        avatar_asset_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('avatar','wallpaper','sticker','sticky_preview')),
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        storage_key TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_assets_owner ON assets(owner_id);

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_name TEXT NOT NULL DEFAULT 'Unknown Device',
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);

      CREATE TABLE IF NOT EXISTS friendships (
        id TEXT PRIMARY KEY,
        requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pair_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(requester_id != addressee_id)
      );

      CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships(requester_id);
      CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

      CREATE TABLE IF NOT EXISTS invite_codes (
        code TEXT PRIMARY KEY,
        creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        max_uses INTEGER NOT NULL DEFAULT 10,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blocks (
        blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (blocker_id, blocked_id),
        CHECK(blocker_id != blocked_id)
      );

      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reported_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK(target_type IN ('user','pane','sticky_note')),
        target_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS panes (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('blank','wallpaper')),
        wallpaper_target TEXT NOT NULL DEFAULT 'none' CHECK(wallpaper_target IN ('none','home','lock','desktop','both')),
        background_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        background_crop_json TEXT,
        aspect_ratio TEXT NOT NULL DEFAULT '9:16',
        current_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_panes_owner ON panes(owner_id);

      CREATE TABLE IF NOT EXISTS pane_members (
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('owner','editor','sticky_only','viewer')),
        can_change_wallpaper INTEGER NOT NULL DEFAULT 0,
        auto_apply_wallpaper INTEGER NOT NULL DEFAULT 0,
        wallpaper_target_override TEXT CHECK(wallpaper_target_override IN ('none','home','lock','desktop','both')),
        added_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (pane_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_pane_members_user ON pane_members(user_id);

      CREATE TABLE IF NOT EXISTS canvas_ops (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_op_id TEXT NOT NULL,
        op_type TEXT NOT NULL CHECK(op_type IN ('add_object','update_object','delete_object','restore_object','set_background','clear_canvas')),
        target_object_id TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(pane_id, actor_id, client_op_id)
      );

      CREATE INDEX IF NOT EXISTS idx_canvas_ops_pane_seq ON canvas_ops(pane_id, seq);

      CREATE TABLE IF NOT EXISTS sticky_notes (
        id TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pane_id TEXT REFERENCES panes(id) ON DELETE SET NULL,
        note_type TEXT NOT NULL CHECK(note_type IN ('text','drawing','emoji','mixed')),
        text_content TEXT NOT NULL DEFAULT '',
        drawing_ops_json TEXT,
        preview_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        color_theme TEXT NOT NULL DEFAULT 'cream',
        delivery_mode TEXT NOT NULL DEFAULT 'board' CHECK(delivery_mode IN ('board','widget','notification','lockscreen')),
        is_read INTEGER NOT NULL DEFAULT 0,
        read_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sticky_notes_recipient ON sticky_notes(recipient_id, created_at);
    `,
  },
  {
    id: '002_sticky_delivery_status',
    sql: `
      ALTER TABLE sticky_notes ADD COLUMN delivered_at TEXT;
    `,
  },
  {
    id: '003_devices_and_trust_grants',
    sql: `
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK(platform IN ('android','ios','windows','macos','linux','web')),
        os_version TEXT NOT NULL DEFAULT '',
        screen_width INTEGER,
        screen_height INTEGER,
        push_provider TEXT NOT NULL DEFAULT 'lan_ws' CHECK(push_provider IN ('lan_ws','fcm','apns','none')),
        push_token TEXT,
        supports_wallpaper INTEGER NOT NULL DEFAULT 0,
        supports_lock_wallpaper INTEGER NOT NULL DEFAULT 0,
        supports_home_widgets INTEGER NOT NULL DEFAULT 0,
        debounce_ms INTEGER NOT NULL DEFAULT 2500,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

      CREATE TABLE IF NOT EXISTS device_trust_grants (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        grantee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        requested_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('pending','active','paused','revoked')),
        allow_wallpaper INTEGER NOT NULL DEFAULT 1,
        wallpaper_target TEXT NOT NULL DEFAULT 'both' CHECK(wallpaper_target IN ('none','home','lock','desktop','both')),
        allow_home_stickies INTEGER NOT NULL DEFAULT 1,
        linked_pane_id TEXT REFERENCES panes(id) ON DELETE SET NULL,
        granted_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(device_id, grantee_user_id),
        CHECK(owner_user_id != grantee_user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_trust_grants_owner ON device_trust_grants(owner_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_trust_grants_grantee ON device_trust_grants(grantee_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_trust_grants_pane ON device_trust_grants(linked_pane_id, status);

      CREATE TABLE IF NOT EXISTS device_sync_state (
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
        last_applied_seq INTEGER NOT NULL DEFAULT 0,
        last_applied_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','synced','error')),
        last_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (device_id, pane_id)
      );
    `,
  },
  {
    id: '004_pane_canvas_assets',
    sql: `
      CREATE TABLE IF NOT EXISTS pane_assets (
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        added_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (pane_id, asset_id)
      );

      CREATE INDEX IF NOT EXISTS idx_pane_assets_asset ON pane_assets(asset_id);
    `,
  },
  {
    id: '005_token_revocation',
    sql: `
      ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE refresh_tokens ADD COLUMN session_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_session ON refresh_tokens(user_id, session_id);

      CREATE TABLE IF NOT EXISTS revoked_access_tokens (
        jti TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_revoked_access_tokens_exp ON revoked_access_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_revoked_access_tokens_user ON revoked_access_tokens(user_id);
    `,
  },
  {
    id: '006_terms_acceptance',
    sql: `
      ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;
      ALTER TABLE users ADD COLUMN terms_version TEXT;
    `,
  },
  {
    id: '007_pending_file_deletions',
    sql: `
      CREATE TABLE IF NOT EXISTS pending_file_deletions (
        storage_key TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '008_shared_wallpapers_and_temp_revert',
    sql: `
      CREATE TABLE IF NOT EXISTS user_shared_wallpapers (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        sharing_enabled INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        source_label TEXT NOT NULL DEFAULT 'imported' CHECK(source_label IN ('imported','personal_canvas','permanent_pane')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_shared_wallpapers_asset ON user_shared_wallpapers(asset_id);

      CREATE TABLE IF NOT EXISTS temporary_wallpapers (
        id TEXT PRIMARY KEY,
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
        pane_seq INTEGER NOT NULL,
        sender_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        grant_id TEXT REFERENCES device_trust_grants(id) ON DELETE SET NULL,
        version INTEGER NOT NULL,
        idempotency_key TEXT UNIQUE,
        status TEXT NOT NULL CHECK(status IN (
          'pending',
          'applied',
          'declined',
          'kept_permanent',
          'reverted',
          'superseded',
          'expired_pending_revert',
          'revert_failed'
        )),
        original_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        original_wallpaper_version INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 86400000,
        created_at TEXT NOT NULL,
        received_at TEXT,
        applied_at TEXT,
        revert_at TEXT,
        resolved_at TEXT,
        home_applied INTEGER NOT NULL DEFAULT 0,
        lock_applied INTEGER NOT NULL DEFAULT 0,
        apply_error TEXT,
        revert_home_ok INTEGER NOT NULL DEFAULT 0,
        revert_lock_ok INTEGER NOT NULL DEFAULT 0,
        revert_error TEXT,
        saved_to_gallery_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_temp_wall_recipient_status
        ON temporary_wallpapers(recipient_user_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_temp_wall_device_version
        ON temporary_wallpapers(device_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_temp_wall_revert_due
        ON temporary_wallpapers(status, revert_at);
    `,
  },
  {
    id: '009_friend_wallpaper_permissions',
    sql: `
      CREATE TABLE IF NOT EXISTS friend_wallpaper_permissions (
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        friend_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','revoked')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, friend_user_id),
        CHECK(owner_user_id != friend_user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_fwp_owner
        ON friend_wallpaper_permissions(owner_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_fwp_friend
        ON friend_wallpaper_permissions(friend_user_id, status);

      -- Convert any legacy 'pending' device trust grants for accepted, non-blocked friends to 'active'
      UPDATE device_trust_grants
      SET status = 'active',
          granted_at = COALESCE(granted_at, updated_at)
      WHERE status = 'pending'
        AND EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.status = 'accepted'
            AND (
              (f.requester_id = device_trust_grants.owner_user_id AND f.addressee_id = device_trust_grants.grantee_user_id)
              OR (f.requester_id = device_trust_grants.grantee_user_id AND f.addressee_id = device_trust_grants.owner_user_id)
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
          WHERE (b.blocker_id = device_trust_grants.owner_user_id AND b.blocked_id = device_trust_grants.grantee_user_id)
             OR (b.blocker_id = device_trust_grants.grantee_user_id AND b.blocked_id = device_trust_grants.owner_user_id)
        );

      -- Revoke any leftover pending grants for non-friends or blocked users
      UPDATE device_trust_grants
      SET status = 'revoked',
          revoked_at = COALESCE(revoked_at, updated_at)
      WHERE status = 'pending';

      -- Backfill durable mutual wallpaper permissions for existing accepted friendships
      INSERT OR IGNORE INTO friend_wallpaper_permissions (owner_user_id, friend_user_id, status, updated_at)
      SELECT
        f.requester_id,
        f.addressee_id,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.requester_id AND g.grantee_user_id = f.addressee_id
              AND g.status = 'active' AND d.revoked_at IS NULL
          ) THEN 'active'
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.requester_id AND g.grantee_user_id = f.addressee_id
              AND g.status = 'paused' AND d.revoked_at IS NULL
          ) THEN 'paused'
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.requester_id AND g.grantee_user_id = f.addressee_id
              AND g.status = 'revoked' AND d.revoked_at IS NULL
          ) THEN 'revoked'
          ELSE 'active'
        END,
        f.updated_at
      FROM friendships f
      WHERE f.status = 'accepted';

      INSERT OR IGNORE INTO friend_wallpaper_permissions (owner_user_id, friend_user_id, status, updated_at)
      SELECT
        f.addressee_id,
        f.requester_id,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.addressee_id AND g.grantee_user_id = f.requester_id
              AND g.status = 'active' AND d.revoked_at IS NULL
          ) THEN 'active'
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.addressee_id AND g.grantee_user_id = f.requester_id
              AND g.status = 'paused' AND d.revoked_at IS NULL
          ) THEN 'paused'
          WHEN EXISTS (
            SELECT 1 FROM device_trust_grants g
            JOIN devices d ON d.id = g.device_id
            WHERE g.owner_user_id = f.addressee_id AND g.grantee_user_id = f.requester_id
              AND g.status = 'revoked' AND d.revoked_at IS NULL
          ) THEN 'revoked'
          ELSE 'active'
        END,
        f.updated_at
      FROM friendships f
      WHERE f.status = 'accepted';
    `,
  },
  {
    id: '010_ios_widget_push_tokens',
    sql: `
      CREATE TABLE IF NOT EXISTS device_widget_push_tokens (
        device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
        push_token TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_device_widget_push_token
        ON device_widget_push_tokens(push_token);
    `,
  },
  {
    id: '011_audit_hardening',
    sql: `
      -- H-06: Track per-user invite code redemptions so an unfriended user cannot
      -- reuse a multi-use invite code to force-re-friend and regain wallpaper control.
      CREATE TABLE IF NOT EXISTS invite_code_redemptions (
        code TEXT NOT NULL REFERENCES invite_codes(code) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        redeemed_at TEXT NOT NULL,
        PRIMARY KEY (code, user_id)
      );

      -- C-03: Preserve active 24h temporary_wallpapers for surviving recipients when
      -- the sender deletes a Pane or deletes their account (ON DELETE SET NULL instead of CASCADE).
      CREATE TABLE IF NOT EXISTS temporary_wallpapers_v2 (
        id TEXT PRIMARY KEY,
        pane_id TEXT REFERENCES panes(id) ON DELETE SET NULL,
        pane_seq INTEGER NOT NULL,
        sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        grant_id TEXT REFERENCES device_trust_grants(id) ON DELETE SET NULL,
        version INTEGER NOT NULL,
        idempotency_key TEXT UNIQUE,
        status TEXT NOT NULL CHECK(status IN (
          'pending',
          'applied',
          'declined',
          'kept_permanent',
          'reverted',
          'superseded',
          'expired_pending_revert',
          'revert_failed'
        )),
        original_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        original_wallpaper_version INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 86400000,
        created_at TEXT NOT NULL,
        received_at TEXT,
        applied_at TEXT,
        revert_at TEXT,
        resolved_at TEXT,
        home_applied INTEGER NOT NULL DEFAULT 0,
        lock_applied INTEGER NOT NULL DEFAULT 0,
        apply_error TEXT,
        revert_home_ok INTEGER NOT NULL DEFAULT 0,
        revert_lock_ok INTEGER NOT NULL DEFAULT 0,
        revert_error TEXT,
        saved_to_gallery_at TEXT,
        updated_at TEXT NOT NULL
      );

      INSERT INTO temporary_wallpapers_v2
      SELECT id, pane_id, pane_seq, sender_user_id, recipient_user_id, device_id,
             grant_id, version, idempotency_key, status, original_asset_id,
             original_wallpaper_version, duration_ms, created_at, received_at,
             applied_at, revert_at, resolved_at, home_applied, lock_applied,
             apply_error, revert_home_ok, revert_lock_ok, revert_error,
             saved_to_gallery_at, updated_at
      FROM temporary_wallpapers;

      DROP TABLE temporary_wallpapers;
      ALTER TABLE temporary_wallpapers_v2 RENAME TO temporary_wallpapers;

      CREATE INDEX IF NOT EXISTS idx_temp_wallpapers_recipient
        ON temporary_wallpapers(recipient_user_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_temp_wallpapers_device_status
        ON temporary_wallpapers(device_id, status, version DESC);
      CREATE INDEX IF NOT EXISTS idx_temp_wallpapers_revert_due
        ON temporary_wallpapers(status, revert_at);
    `,
  },
  {
    id: '012_background_delivery_hardening',
    sql: '',
    run(db: DatabaseSync) {
      // Phase B Stage 1: Bind refresh tokens to device identity + strict single-branch lineage
      // and HKDF+AES-256-GCM lost-response recovery envelope (never plaintext).
      const cols = new Set(
        (
          db.prepare('PRAGMA table_info(refresh_tokens)').all() as Array<{ name: string }>
        ).map((c) => c.name),
      );
      const addCol = (name: string, def: string) => {
        if (!cols.has(name)) {
          db.exec(`ALTER TABLE refresh_tokens ADD COLUMN ${name} ${def};`);
        }
      };
      addCol('device_id', 'TEXT');
      addCol('replaced_by_token_id', 'TEXT');
      addCol('revocation_reason', 'TEXT');
      addCol('recovery_ciphertext', 'TEXT');
      addCol('recovery_expires_at', 'TEXT');
      addCol('recovery_attempts', 'INTEGER NOT NULL DEFAULT 0');
      addCol('used_at', 'TEXT');
      addCol('issued_access_jti', 'TEXT');

      // Ensure pre-existing sessions have at most one active refresh token before enforcing partial unique index
      db.exec(`
        UPDATE refresh_tokens
        SET revoked_at = COALESCE(revoked_at, created_at),
            revocation_reason = COALESCE(revocation_reason, 'superseded_migration')
        WHERE revoked_at IS NULL
          AND session_id IS NOT NULL
          AND id NOT IN (
            SELECT r2.id
            FROM refresh_tokens r2
            WHERE r2.session_id = refresh_tokens.session_id
              AND r2.revoked_at IS NULL
            ORDER BY r2.created_at DESC, r2.id DESC
            LIMIT 1
          );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_refresh_tokens_one_active_per_session
          ON refresh_tokens(session_id)
          WHERE revoked_at IS NULL AND session_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_refresh_tokens_access_jti
          ON refresh_tokens(issued_access_jti)
          WHERE issued_access_jti IS NOT NULL;
      `);
    },
  },
];

export function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedStmt = db.prepare('SELECT id FROM schema_migrations WHERE id = ?');
  const insertStmt = db.prepare(
    'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
  );

  for (const migration of MIGRATIONS) {
    const existing = appliedStmt.get(migration.id);
    if (existing) continue;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (migration.run) {
        migration.run(db);
      } else {
        db.exec(migration.sql);
      }
      insertStmt.run(migration.id, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
