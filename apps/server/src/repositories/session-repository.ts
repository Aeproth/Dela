import crypto from 'node:crypto';
import type { DelaDatabase } from '../db/database.js';

export type RefreshRevocationReason =
  | 'rotated'
  | 'logout'
  | 'reuse_detected'
  | 'expired'
  | 'account_deleted';

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  session_id: string | null;
  token_hash: string;
  device_name: string;
  device_id: string | null;
  expires_at: string;
  revoked_at: string | null;
  revocation_reason: string | null;
  replaced_by_token_id: string | null;
  recovery_ciphertext: string | null;
  recovery_expires_at: string | null;
  recovery_attempts: number;
  used_at: string | null;
  issued_access_jti: string | null;
  created_at: string;
}

export class SessionRepository {
  private readonly now: () => number;

  constructor(private readonly db: DelaDatabase, now?: () => number) {
    this.now = now ?? (() => Date.now());
  }

  public create(input: {
    id?: string;
    userId: string;
    tokenHash: string;
    deviceName: string;
    deviceId?: string | null;
    expiresAt: string;
    sessionId?: string;
    issuedAccessJti?: string | null;
  }): RefreshTokenRow {
    const id = input.id ?? crypto.randomUUID();
    const sessionId = input.sessionId ?? id;
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO refresh_tokens (
           id, user_id, session_id, token_hash, device_name, device_id,
           expires_at, revoked_at, revocation_reason, replaced_by_token_id,
           recovery_ciphertext, recovery_expires_at, recovery_attempts,
           used_at, issued_access_jti, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        sessionId,
        input.tokenHash,
        input.deviceName,
        input.deviceId ?? null,
        input.expiresAt,
        input.issuedAccessJti ?? null,
        now,
      );

    return this.findById(id)!;
  }

  public findById(id: string): RefreshTokenRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM refresh_tokens WHERE id = ?')
      .get(id) as RefreshTokenRow | undefined;
    return row ?? null;
  }

  public findByTokenHash(tokenHash: string): RefreshTokenRow | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?')
      .get(tokenHash) as RefreshTokenRow | undefined;
    return row ?? null;
  }

  public listActiveByUser(userId: string): RefreshTokenRow[] {
    const now = new Date(this.now()).toISOString();
    return this.db.sqlite
      .prepare(
        `SELECT * FROM refresh_tokens
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(userId, now) as unknown as RefreshTokenRow[];
  }

  /**
   * Atomically marks an active refresh token as rotated inside an active `BEGIN IMMEDIATE`
   * transaction. Returns `true` ONLY when `changes === 1`, preventing double-rotation TOCTOU races.
   */
  public markRotatedStrict(input: {
    oldTokenId: string;
    sessionId: string;
    deviceId?: string | null;
    newTokenId: string;
    recoveryCiphertext: string | null;
    recoveryExpiresAt: string | null;
  }): boolean {
    const now = new Date(this.now()).toISOString();
    // Scrub any older recovery envelopes in this session so only the immediate parent can ever recover
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET recovery_ciphertext = NULL, recovery_expires_at = NULL
         WHERE session_id = ? AND id != ? AND recovery_ciphertext IS NOT NULL`,
      )
      .run(input.sessionId, input.oldTokenId);

    const res = this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = ?,
             revocation_reason = 'rotated',
             session_id = COALESCE(session_id, ?),
             device_id = COALESCE(device_id, ?),
             replaced_by_token_id = ?,
             used_at = COALESCE(used_at, ?),
             recovery_ciphertext = ?,
             recovery_expires_at = ?,
             recovery_attempts = 0
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(
        now,
        input.sessionId,
        input.deviceId ?? null,
        input.newTokenId,
        now,
        input.recoveryCiphertext,
        input.recoveryExpiresAt,
        input.oldTokenId,
      );
    return Number(res.changes ?? 0) === 1;
  }

  public recordRecoveryUse(input: {
    oldTokenId: string;
    successorTokenId: string;
    nextAccessJti: string;
    scrubAfterAttempt: boolean;
  }): number {
    if (input.scrubAfterAttempt) {
      this.db.sqlite
        .prepare(
          `UPDATE refresh_tokens
           SET recovery_attempts = recovery_attempts + 1,
               recovery_ciphertext = NULL,
               recovery_expires_at = NULL
           WHERE id = ?`,
        )
        .run(input.oldTokenId);
    } else {
      this.db.sqlite
        .prepare(
          `UPDATE refresh_tokens
           SET recovery_attempts = recovery_attempts + 1
           WHERE id = ?`,
        )
        .run(input.oldTokenId);
    }

    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET issued_access_jti = ?
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(input.nextAccessJti, input.successorTokenId);

    const updated = this.findById(input.oldTokenId);
    return updated?.recovery_attempts ?? 1;
  }

  /**
   * Called when an access token minted alongside a rotated refresh token is presented on any
   * authenticated API request: proves the client received the rotated response, marks the
   * successor token as consumed (`used_at`), and permanently scrubs its parent's recovery envelope.
   */
  public markAccessJtiUsed(jti: string): void {
    const row = this.db.sqlite
      .prepare(
        `SELECT id, used_at FROM refresh_tokens
         WHERE issued_access_jti = ?
         LIMIT 1`,
      )
      .get(jti) as { id: string; used_at: string | null } | undefined;
    if (!row) return;
    if (row.used_at !== null) return;
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET used_at = COALESCE(used_at, ?)
         WHERE id = ? AND used_at IS NULL`,
      )
      .run(now, row.id);
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET recovery_ciphertext = NULL, recovery_expires_at = NULL
         WHERE replaced_by_token_id = ? AND recovery_ciphertext IS NOT NULL`,
      )
      .run(row.id);
  }

  public revokeById(id: string, reason: RefreshRevocationReason = 'logout'): void {
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?),
             revocation_reason = COALESCE(revocation_reason, ?),
             recovery_ciphertext = NULL,
             recovery_expires_at = NULL
         WHERE id = ?`,
      )
      .run(now, reason, id);
  }

  public revokeByTokenHash(tokenHash: string, reason: RefreshRevocationReason = 'logout'): void {
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?),
             revocation_reason = COALESCE(revocation_reason, ?),
             recovery_ciphertext = NULL,
             recovery_expires_at = NULL
         WHERE token_hash = ?`,
      )
      .run(now, reason, tokenHash);
  }

  public revokeAllForUser(userId: string, reason: RefreshRevocationReason = 'logout'): void {
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?),
             revocation_reason = COALESCE(revocation_reason, ?),
             recovery_ciphertext = NULL,
             recovery_expires_at = NULL
         WHERE user_id = ?`,
      )
      .run(now, reason, userId);
  }

  public revokeSession(
    userId: string,
    sessionId: string,
    reason: RefreshRevocationReason = 'logout',
  ): void {
    const now = new Date(this.now()).toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?),
             revocation_reason = COALESCE(revocation_reason, ?),
             recovery_ciphertext = NULL,
             recovery_expires_at = NULL
         WHERE user_id = ? AND (session_id = ? OR id = ?)`,
      )
      .run(now, reason, userId, sessionId, sessionId);
  }

  public findDeviceIdForSession(userId: string, sessionId: string): string | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT device_id FROM refresh_tokens
         WHERE user_id = ?
           AND (session_id = ? OR id = ?)
           AND device_id IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(userId, sessionId, sessionId) as { device_id: string } | undefined;
    return row?.device_id ?? null;
  }

  /**
   * Atomically synchronizes an authenticated session's active refresh token `device_id`
   * when that session is currently unbound (`device_id IS NULL`) OR points to a device row
   * owned by another user / already revoked (e.g., after an account switch + 403 rotation).
   * Never rebinds a session that is already bound to a different active device owned by the same user.
   */
  public bindSessionDeviceIfUnboundOrForeign(
    userId: string,
    sessionId: string,
    newDeviceId: string,
  ): boolean {
    return this.db.transaction(() => {
      const activeRows = this.db.sqlite
        .prepare(
          `SELECT id, device_id FROM refresh_tokens
           WHERE user_id = ?
             AND (session_id = ? OR id = ?)
             AND revoked_at IS NULL`,
        )
        .all(userId, sessionId, sessionId) as Array<{ id: string; device_id: string | null }>;

      let updated = false;
      for (const row of activeRows) {
        if (row.device_id === newDeviceId) continue;
        let canBind = row.device_id === null;
        if (!canBind && row.device_id !== null) {
          const boundDev = this.db.sqlite
            .prepare('SELECT user_id, revoked_at FROM devices WHERE id = ?')
            .get(row.device_id) as { user_id: string; revoked_at: string | null } | undefined;
          if (boundDev && (boundDev.user_id !== userId || boundDev.revoked_at !== null)) {
            canBind = true;
          }
        }
        if (canBind) {
          const res = this.db.sqlite
            .prepare(
              `UPDATE refresh_tokens
               SET device_id = ?
               WHERE id = ? AND revoked_at IS NULL`,
            )
            .run(newDeviceId, row.id);
          if (Number(res.changes ?? 0) === 1) {
            updated = true;
          }
        }
      }

      if (updated) {
        // Scrub any stale recovery envelope sealed for a previous/different deviceId in this session
        this.db.sqlite
          .prepare(
            `UPDATE refresh_tokens
             SET recovery_ciphertext = NULL, recovery_expires_at = NULL
             WHERE user_id = ?
               AND (session_id = ? OR id = ?)
               AND recovery_ciphertext IS NOT NULL`,
          )
          .run(userId, sessionId, sessionId);
      }

      return updated;
    });
  }

  /**
   * Returns true if another active non-expired session (other than `excludeSessionId`)
   * is currently bound to `(userId, deviceId)`. Prevents delayed offline logout retries
   * for an old session from wiping push tokens or sockets of a newer login on the same device.
   */
  public hasOtherActiveSessionForDevice(
    userId: string,
    deviceId: string,
    excludeSessionId: string | null,
  ): boolean {
    const now = new Date(this.now()).toISOString();
    const row = excludeSessionId
      ? this.db.sqlite
          .prepare(
            `SELECT 1 FROM refresh_tokens
             WHERE user_id = ?
               AND device_id = ?
               AND revoked_at IS NULL
               AND expires_at > ?
               AND COALESCE(session_id, id) != ?
             LIMIT 1`,
          )
          .get(userId, deviceId, now, excludeSessionId)
      : this.db.sqlite
          .prepare(
            `SELECT 1 FROM refresh_tokens
             WHERE user_id = ?
               AND device_id = ?
               AND revoked_at IS NULL
               AND expires_at > ?
             LIMIT 1`,
          )
          .get(userId, deviceId, now);
    return Boolean(row);
  }

  public revokeByDeviceId(
    userId: string,
    deviceId: string,
    reason: RefreshRevocationReason = 'logout',
  ): number {
    const now = new Date(this.now()).toISOString();
    const res = this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?),
             revocation_reason = COALESCE(revocation_reason, ?),
             recovery_ciphertext = NULL,
             recovery_expires_at = NULL
         WHERE user_id = ? AND device_id = ? AND (revoked_at IS NULL OR recovery_ciphertext IS NOT NULL)`,
      )
      .run(now, reason, userId, deviceId);
    return Number(res.changes ?? 0);
  }

  public hasActiveSession(userId: string, sessionId: string): boolean {
    const now = new Date(this.now()).toISOString();
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 FROM refresh_tokens
         WHERE user_id = ?
           AND (session_id = ? OR id = ?)
           AND revoked_at IS NULL
           AND expires_at > ?
         LIMIT 1`,
      )
      .get(userId, sessionId, sessionId, now);
    return Boolean(row);
  }

  public revokeAccessToken(
    jti: string,
    userId: string,
    expiresAtEpochSec: number,
  ): void {
    const nowSec = Math.floor(Date.now() / 1000);
    this.db.sqlite
      .prepare(
        `INSERT OR REPLACE INTO revoked_access_tokens (jti, user_id, expires_at)
         VALUES (?, ?, ?)`,
      )
      .run(jti, userId, expiresAtEpochSec);

    this.db.sqlite
      .prepare('DELETE FROM revoked_access_tokens WHERE expires_at <= ?')
      .run(nowSec);
  }

  public isAccessTokenRevoked(jti: string): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 FROM revoked_access_tokens
         WHERE jti = ? AND expires_at > ?
         LIMIT 1`,
      )
      .get(jti, nowSec);
    return Boolean(row);
  }

  public pruneExpiredRevokedAccessTokens(): number {
    const nowSec = Math.floor(Date.now() / 1000);
    const result = this.db.sqlite
      .prepare('DELETE FROM revoked_access_tokens WHERE expires_at <= ?')
      .run(nowSec);
    return Number(result.changes ?? 0);
  }
}
