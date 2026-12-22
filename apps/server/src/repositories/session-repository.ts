import crypto from 'node:crypto';
import type { PaneDatabase } from '../db/database.js';

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  session_id: string | null;
  token_hash: string;
  device_name: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export class SessionRepository {
  constructor(private readonly db: PaneDatabase) {}

  public create(input: {
    userId: string;
    tokenHash: string;
    deviceName: string;
    expiresAt: string;
    sessionId?: string;
  }): RefreshTokenRow {
    const id = crypto.randomUUID();
    const sessionId = input.sessionId ?? id;
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO refresh_tokens (id, user_id, session_id, token_hash, device_name, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.userId,
        sessionId,
        input.tokenHash,
        input.deviceName,
        input.expiresAt,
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
    const now = new Date().toISOString();
    return this.db.sqlite
      .prepare(
        `SELECT * FROM refresh_tokens
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(userId, now) as unknown as RefreshTokenRow[];
  }

  public revokeById(id: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, id);
  }

  public revokeByTokenHash(tokenHash: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        'UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .run(now, tokenHash);
  }

  public revokeAllForUser(userId: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      )
      .run(now, userId);
  }

  public revokeSession(userId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = ?
         WHERE user_id = ? AND (session_id = ? OR id = ?) AND revoked_at IS NULL`,
      )
      .run(now, userId, sessionId, sessionId);
  }

  public hasActiveSession(userId: string, sessionId: string): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 FROM refresh_tokens
         WHERE user_id = ? AND (session_id = ? OR id = ?) AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(userId, sessionId, sessionId);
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
