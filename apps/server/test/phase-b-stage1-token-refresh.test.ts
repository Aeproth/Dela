import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthResponse, SessionInfo } from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import type { AuthSecurityEvent } from '../src/routes/auth.js';

describe('Phase B Stage 1 — Transactional Token Rotation & Cryptographic Lost-Response Recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupTestServer() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-stage1-auth-'));
    let nowMs = Date.now();
    const securityEvents: AuthSecurityEvent[] = [];
    const server: BuiltPaneServer = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'pane.db'),
        uploadsDir: path.join(tmpDir, 'uploads'),
        authRateLimitMax: 200,
      },
      {
        now: () => nowMs,
        onAuthSecurityEvent: (ev) => securityEvents.push(ev),
      },
    );
    cleanups.push(async () => {
      await server.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const registerUser = async (username: string, deviceId?: string): Promise<AuthResponse> => {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username,
          email: `${username}@pane.test`,
          password: 'strongpassword123',
          displayName: username,
          deviceName: 'OnePlus 9',
          ...(deviceId ? { deviceId } : {}),
          acceptTerms: true,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json() as AuthResponse;
    };

    return {
      server,
      securityEvents,
      advanceMs: (ms: number) => {
        nowMs += ms;
      },
      registerUser,
    };
  }

  it('recovers lost response within 20s returning exact same active successor with zero parallel rows and zero plaintext on disk', async () => {
    const { server, securityEvents, advanceMs, registerUser } = await setupTestServer();
    const deviceId = 'dev-and-oneplus9-recovery-01';
    const reg = await registerUser('stage1_recover', deviceId);
    const t1 = reg.tokens.refreshToken;

    // 1. Rotate T1 -> T2 (simulating client losing network response before persisting T2)
    const r1 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: t1, deviceId },
    });
    expect(r1.statusCode).toBe(200);
    const body1 = r1.json() as AuthResponse;
    const t2 = body1.tokens.refreshToken;
    expect(t2).not.toBe(t1);

    // Inspect SQLite directly: ciphertext MUST NOT contain plaintext T2, and exactly 1 active row per session
    const rowsAfterRotate = server.db.sqlite
      .prepare('SELECT id, revoked_at, revocation_reason, replaced_by_token_id, recovery_ciphertext, recovery_expires_at, used_at FROM refresh_tokens ORDER BY created_at ASC')
      .all() as Array<{
        id: string;
        revoked_at: string | null;
        revocation_reason: string | null;
        replaced_by_token_id: string | null;
        recovery_ciphertext: string | null;
        recovery_expires_at: string | null;
        used_at: string | null;
      }>;
    expect(rowsAfterRotate).toHaveLength(2);
    expect(rowsAfterRotate.filter((r) => r.revoked_at === null)).toHaveLength(1);
    const parentRow = rowsAfterRotate[0]!;
    const succRow = rowsAfterRotate[1]!;
    expect(parentRow.revocation_reason).toBe('rotated');
    expect(parentRow.replaced_by_token_id).toBe(succRow.id);
    expect(parentRow.recovery_ciphertext).toMatch(/^v1:/);
    expect(parentRow.recovery_ciphertext).not.toContain(t2);
    expect(succRow.used_at).toBeNull();

    // 2. Client retries T1 5 seconds later with same deviceId -> recovers EXACT same T2!
    advanceMs(5_000);
    const r2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: t1, deviceId },
    });
    expect(r2.statusCode).toBe(200);
    const body2 = r2.json() as AuthResponse;
    expect(body2.tokens.refreshToken).toBe(t2);
    expect(body2.tokens.accessToken).not.toBe(body1.tokens.accessToken);

    // Still ONLY 2 total rows (ZERO parallel token chains created!) and 1 active row
    const activeCount = server.db.sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
      .get() as { cnt: number };
    const totalCount = server.db.sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens')
      .get() as { cnt: number };
    expect(activeCount.cnt).toBe(1);
    expect(totalCount.cnt).toBe(2);

    // Audit event recorded without exposing token values
    expect(securityEvents.some((e) => e.event === 'auth.refresh_recovery')).toBe(true);
    expect(JSON.stringify(securityEvents)).not.toContain(t1);
    expect(JSON.stringify(securityEvents)).not.toContain(t2);

    // 3. Client uses the recovered access token -> proves receipt, marks successor used_at & scrubs parent recovery envelope!
    const me = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body2.tokens.accessToken}` },
    });
    expect(me.statusCode).toBe(200);

    const parentAfterUse = server.db.sqlite
      .prepare('SELECT recovery_ciphertext, recovery_expires_at FROM refresh_tokens WHERE id = ?')
      .get(parentRow.id) as { recovery_ciphertext: string | null; recovery_expires_at: string | null };
    expect(parentAfterUse.recovery_ciphertext).toBeNull();
    expect(parentAfterUse.recovery_expires_at).toBeNull();

    // 4. Subsequent normal rotation with T2 succeeds cleanly
    const r3 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: t2, deviceId },
    });
    expect(r3.statusCode).toBe(200);
    expect((r3.json() as AuthResponse).tokens.refreshToken).not.toBe(t2);
  });

  it('triggers full reuse revocation when replaying T1 with wrong deviceId, missing deviceId, after 20s window, after successor use, or after successor rotation', async () => {
    // (a) Wrong deviceId -> 401 + full reuse revocation
    {
      const { server, securityEvents, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-01';
      const devAttacker = 'dev-and-attacker-dev-99';
      const reg = await registerUser('atk_wrong_dev', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(r1.statusCode).toBe(200);
      const t2 = (r1.json() as AuthResponse).tokens.refreshToken;

      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devAttacker },
      });
      expect(replay.statusCode).toBe(401);
      expect(securityEvents.some((e) => e.event === 'auth.refresh_reuse_detected')).toBe(true);

      // Even valid T2 is now revoked!
      const t2Use = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t2, deviceId: devA },
      });
      expect(t2Use.statusCode).toBe(401);
    }

    // (b) Missing deviceId -> 401 + full reuse revocation
    {
      const { server, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-02';
      const reg = await registerUser('atk_no_dev', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(r1.statusCode).toBe(200);

      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken },
      });
      expect(replay.statusCode).toBe(401);
      const active = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
        .get() as { cnt: number };
      expect(active.cnt).toBe(0);
    }

    // (c) Expired 20s recovery window -> 401 + full reuse revocation
    {
      const { server, advanceMs, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-03';
      const reg = await registerUser('atk_expired_win', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(r1.statusCode).toBe(200);

      advanceMs(21_000);
      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(replay.statusCode).toBe(401);
      const active = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
        .get() as { cnt: number };
      expect(active.cnt).toBe(0);
    }

    // (d) Replaying T1 AFTER successor access token was used once -> 401 + full reuse revocation
    {
      const { server, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-04';
      const reg = await registerUser('atk_used_succ', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(r1.statusCode).toBe(200);
      const body1 = r1.json() as AuthResponse;

      // Legitimate client proves receipt by using the new access token
      const me = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${body1.tokens.accessToken}` },
      });
      expect(me.statusCode).toBe(200);

      // Thief now replays T1 within 1s with spoofed deviceId -> MUST trigger full reuse revocation!
      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(replay.statusCode).toBe(401);
      const active = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
        .get() as { cnt: number };
      expect(active.cnt).toBe(0);
    }

    // (e) Replaying T1 AFTER T2 was already rotated to T3 -> 401 + full reuse revocation
    {
      const { server, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-05';
      const reg = await registerUser('atk_old_grandparent', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      const t2 = (r1.json() as AuthResponse).tokens.refreshToken;
      const r2 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t2, deviceId: devA },
      });
      expect(r2.statusCode).toBe(200);

      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(replay.statusCode).toBe(401);
      const active = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
        .get() as { cnt: number };
      expect(active.cnt).toBe(0);
    }

    // (f) Tampered AES-256-GCM recovery ciphertext in SQLite -> 401 + full reuse revocation
    {
      const { server, registerUser } = await setupTestServer();
      const devA = 'dev-and-owner-device-06';
      const reg = await registerUser('atk_tamper_gcm', devA);
      const r1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(r1.statusCode).toBe(200);

      // Flip a mid-payload character of the stored AES-GCM recovery envelope (tests real GCM tag check)
      const row = server.db.sqlite
        .prepare('SELECT id, recovery_ciphertext FROM refresh_tokens WHERE recovery_ciphertext IS NOT NULL')
        .get() as { id: string; recovery_ciphertext: string };
      const midIdx = row.recovery_ciphertext.length - 10;
      const flipped =
        row.recovery_ciphertext.slice(0, midIdx) +
        (row.recovery_ciphertext[midIdx] === 'A' ? 'B' : 'A') +
        row.recovery_ciphertext.slice(midIdx + 1);
      server.db.sqlite
        .prepare('UPDATE refresh_tokens SET recovery_ciphertext = ? WHERE id = ?')
        .run(flipped, row.id);

      const replay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
      });
      expect(replay.statusCode).toBe(401);
      const active = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE revoked_at IS NULL')
        .get() as { cnt: number };
      expect(active.cnt).toBe(0);
    }
  });

  it('identifies isCurrent session via Bearer sid without X-Pane-Refresh-Token and revokes cleanly on Android logout without refreshToken', async () => {
    const { server, registerUser } = await setupTestServer();
    const devA = 'dev-and-sessions-sid-01';
    const reg = await registerUser('sid_sessions_user', devA);

    const sessRes = await server.app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { authorization: `Bearer ${reg.tokens.accessToken}` },
    });
    expect(sessRes.statusCode).toBe(200);
    const { sessions } = sessRes.json() as { sessions: SessionInfo[] };
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.isCurrent).toBe(true);

    // Logout without refreshToken in payload (Android WebView never holds refreshToken)
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${reg.tokens.accessToken}` },
      payload: { allDevices: false, deviceId: devA },
    });
    expect(logoutRes.statusCode).toBe(200);

    // Old refresh token MUST be revoked and cannot recover after logout
    const afterLogout = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: reg.tokens.refreshToken, deviceId: devA },
    });
    expect(afterLogout.statusCode).toBe(401);
  });
});
