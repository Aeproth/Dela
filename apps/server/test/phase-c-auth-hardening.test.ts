import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthResponse } from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import type { AuthSecurityEvent } from '../src/routes/auth.js';
import { hashRefreshToken, signAccessTokenWithJti } from '../src/security/jwt.js';

describe('Phase C — Server Auth Hardening (Problems 1, 3, and 4)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupServer() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-phase-c-auth-'));
    let nowMs = Date.now();
    const securityEvents: AuthSecurityEvent[] = [];
    const server: BuiltDelaServer = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'dela.db'),
        uploadsDir: path.join(tmpDir, 'uploads'),
        authRateLimitMax: 500,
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

    async function registerUser(
      username: string,
      deviceId?: string,
    ): Promise<AuthResponse> {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username,
          email: `${username}@dela.test`,
          password: 'strongpassword123',
          displayName: username,
          deviceName: 'OnePlus 9',
          ...(deviceId ? { deviceId } : {}),
          acceptTerms: true,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json() as AuthResponse;
    }

    async function loginUser(
      identifier: string,
      deviceId?: string,
    ): Promise<AuthResponse> {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          identifier,
          password: 'strongpassword123',
          deviceName: 'OnePlus 9',
          ...(deviceId ? { deviceId } : {}),
        },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as AuthResponse;
    }

    async function registerDevice(
      accessToken: string,
      deviceId: string,
      pushToken?: string | null,
    ) {
      return server.app.inject({
        method: 'POST',
        url: '/api/devices/register',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: {
          id: deviceId,
          deviceName: 'OnePlus 9',
          platform: 'android',
          osVersion: 'Android 14',
          pushProvider: pushToken ? 'fcm' : 'lan_ws',
          ...(pushToken !== undefined ? { pushToken } : {}),
          supportsWallpaper: true,
          supportsLockWallpaper: true,
          supportsHomeWidgets: true,
          debounceMs: 4000,
        },
      });
    }

    return {
      server,
      securityEvents,
      advanceMs: (ms: number) => {
        nowMs += ms;
      },
      registerUser,
      loginUser,
      registerDevice,
    };
  }

  // -------------------------------------------------------------------------
  // PROBLEM 1: Account switch + HTTP 403 deviceId rotation + 15m refresh
  // -------------------------------------------------------------------------
  describe('Problem 1 — Account switch & deviceId rotation consistency', () => {
    it('prevents 401 refresh lockout across A login -> A logout -> B login -> 403 -> rotate -> 15m refresh -> repeated refresh -> A return', async () => {
      const { server, advanceMs, registerUser, loginUser, registerDevice } =
        await setupServer();

      const devA = 'dev-and-acct-a-orig-001';
      const devB = 'dev-and-acct-b-rot-002';
      const devAReturn = 'dev-and-acct-a-ret-003';

      // 1. Account A registers & binds devA
      const acctA = await registerUser('acct_a_switch', devA);
      const regDevA = await registerDevice(acctA.tokens.accessToken, devA, 'fcm-token-a');
      expect(regDevA.statusCode).toBe(200);

      // Account B exists (created elsewhere first)
      await registerUser('acct_b_switch');

      // 2. Account A logs out
      const logoutA = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${acctA.tokens.accessToken}` },
        payload: { deviceId: devA },
      });
      expect(logoutA.statusCode).toBe(200);

      // 3. Account B logs in on the SAME installation sending stale devA
      const loginB = await loginUser('acct_b_switch', devA);
      expect(loginB.deviceIdConflict).toBe(true);

      // Server MUST NOT have bound Account B's refresh token to Account A's devA
      const loginBHash = hashRefreshToken(loginB.tokens.refreshToken);
      const bRowBeforeReg = server.db.sqlite
        .prepare('SELECT device_id FROM refresh_tokens WHERE token_hash = ?')
        .get(loginBHash) as { device_id: string | null };
      expect(bRowBeforeReg.device_id).toBeNull();

      // 4. Device registration with Account A's devA MUST still return HTTP 403 (ownership enforced)
      const conflictReg = await registerDevice(loginB.tokens.accessToken, devA);
      expect(conflictReg.statusCode).toBe(403);

      // 5. Client rotates deviceId to devB and registers devB
      const regDevB = await registerDevice(loginB.tokens.accessToken, devB, 'fcm-token-b');
      expect(regDevB.statusCode).toBe(200);

      // Server MUST have atomically bound Account B's active session to devB
      const bRowAfterReg = server.db.sqlite
        .prepare('SELECT device_id FROM refresh_tokens WHERE token_hash = ?')
        .get(loginBHash) as { device_id: string | null };
      expect(bRowAfterReg.device_id).toBe(devB);

      // 6. First refresh after 15 minutes with rotated devB MUST succeed (no 401 device mismatch!)
      advanceMs(15 * 60 * 1000);
      const ref1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: loginB.tokens.refreshToken, deviceId: devB },
      });
      expect(ref1.statusCode).toBe(200);
      const t2 = (ref1.json() as AuthResponse).tokens.refreshToken;

      // 7. Repeated refreshes with devB continue to succeed cleanly
      advanceMs(15 * 60 * 1000);
      const ref2 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t2, deviceId: devB },
      });
      expect(ref2.statusCode).toBe(200);
      const t3 = (ref2.json() as AuthResponse).tokens.refreshToken;

      advanceMs(15 * 60 * 1000);
      const ref3 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t3, deviceId: devB },
      });
      expect(ref3.statusCode).toBe(200);

      // 8. Account B logs out -> Account A logs back in sending stale devB -> rotates -> refreshes
      const logoutB = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        payload: { refreshToken: (ref3.json() as AuthResponse).tokens.refreshToken, deviceId: devB },
      });
      expect(logoutB.statusCode).toBe(200);

      const loginAReturn = await loginUser('acct_a_switch', devB);
      expect(loginAReturn.deviceIdConflict).toBe(true);
      expect((await registerDevice(loginAReturn.tokens.accessToken, devB)).statusCode).toBe(403);
      expect((await registerDevice(loginAReturn.tokens.accessToken, devAReturn)).statusCode).toBe(200);

      advanceMs(15 * 60 * 1000);
      const refAReturn = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: loginAReturn.tokens.refreshToken, deviceId: devAReturn },
      });
      expect(refAReturn.statusCode).toBe(200);
    });

    it('handles app-closed-before-device-register and concurrent device registration + refresh safely', async () => {
      const { server, advanceMs, registerUser, loginUser, registerDevice } =
        await setupServer();

      const devA = 'dev-and-owner-a-010';
      const acctA = await registerUser('acct_a_race', devA);
      expect((await registerDevice(acctA.tokens.accessToken, devA)).statusCode).toBe(200);
      await registerUser('acct_b_race');

      // Scenario A: App closes mid-switch right after login (before /api/devices/register runs)
      // Client rotated locally to devBOffline on deviceIdConflict=true; 15m later worker refreshes!
      const loginB1 = await loginUser('acct_b_race', devA);
      expect(loginB1.deviceIdConflict).toBe(true);
      const devBOffline = 'dev-and-b-offline-011';

      // Attempting refresh with foreign devA MUST be rejected
      const badRef = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: loginB1.tokens.refreshToken, deviceId: devA },
      });
      expect(badRef.statusCode).toBe(401);

      // Refreshing with rotated devBOffline succeeds and binds session to devBOffline
      advanceMs(15 * 60 * 1000);
      const okRef = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: loginB1.tokens.refreshToken, deviceId: devBOffline },
      });
      expect(okRef.statusCode).toBe(200);
      // Subsequent device register with devBOffline also succeeds
      expect(
        (await registerDevice((okRef.json() as AuthResponse).tokens.accessToken, devBOffline))
          .statusCode,
      ).toBe(200);

      // Scenario B: Concurrent /api/devices/register and /api/auth/refresh with rotated devBRace
      const loginB2 = await loginUser('acct_b_race', devA);
      const devBRace = 'dev-and-b-race-012';
      const [regRes, refRes] = await Promise.all([
        registerDevice(loginB2.tokens.accessToken, devBRace),
        server.app.inject({
          method: 'POST',
          url: '/api/auth/refresh',
          payload: { refreshToken: loginB2.tokens.refreshToken, deviceId: devBRace },
        }),
      ]);
      expect(regRes.statusCode).toBe(200);
      expect(refRes.statusCode).toBe(200);
      // Next refresh using the rotated token MUST match devBRace cleanly
      const nextToken = (refRes.json() as AuthResponse).tokens.refreshToken;
      const followUp = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: nextToken, deviceId: devBRace },
      });
      expect(followUp.statusCode).toBe(200);
    });

    it('never allows /api/devices/register to rebind an already-bound active session owned by the same user', async () => {
      const { server, registerUser, registerDevice } = await setupServer();

      const dev1 = 'dev-and-legit-one-020';
      const dev2 = 'dev-and-second-two-021';
      const acct = await registerUser('acct_no_rebind', dev1);
      expect((await registerDevice(acct.tokens.accessToken, dev1)).statusCode).toBe(200);

      // Registering a second device with Device 1's access token MUST NOT rebind Device 1's session
      expect((await registerDevice(acct.tokens.accessToken, dev2)).statusCode).toBe(200);

      // Device 1's refresh token MUST remain strictly bound to dev1 (rejecting dev2!)
      const hijackRefresh = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: acct.tokens.refreshToken, deviceId: dev2 },
      });
      expect(hijackRefresh.statusCode).toBe(401);

      const legitRefresh = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: acct.tokens.refreshToken, deviceId: dev1 },
      });
      expect(legitRefresh.statusCode).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // PROBLEM 3: Active refresh token MUST reject missing/null/empty/wrong deviceId
  // -------------------------------------------------------------------------
  describe('Problem 3 — Strict deviceId enforcement on active refresh tokens', () => {
    it('enforces valid deviceId and rejects missing, null, empty, and wrong deviceId without rotating token', async () => {
      const { server, securityEvents, advanceMs, registerUser } = await setupServer();
      const devGood = 'dev-and-strict-bind-100';
      const devWrong = 'dev-and-wrong-bind-199';

      const reg = await registerUser('strict_bind_user', devGood);
      const t1 = reg.tokens.refreshToken;

      // 1. Active token + MISSING deviceId -> MUST reject 401 (previously bypassed!)
      const missingRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1 },
      });
      expect(missingRes.statusCode).toBe(401);
      expect(
        securityEvents.some(
          (e) =>
            e.event === 'auth.refresh_device_mismatch' &&
            e.failureReason === 'device_id_missing',
        ),
      ).toBe(true);

      // 2. Active token + null deviceId -> MUST reject 400
      const nullRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: null },
      });
      expect(nullRes.statusCode).toBe(400);

      // 3. Active token + empty string deviceId -> MUST reject 400
      const emptyRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: '' },
      });
      expect(emptyRes.statusCode).toBe(400);

      // 4. Active token + wrong deviceId -> MUST reject 401
      const wrongRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: devWrong },
      });
      expect(wrongRes.statusCode).toBe(401);
      expect(
        securityEvents.some(
          (e) =>
            e.event === 'auth.refresh_device_mismatch' &&
            e.failureReason === 'device_id_mismatch',
        ),
      ).toBe(true);

      // Verify DB state: T1 was NOT rotated or corrupted by rejected attempts
      const activeBeforeGood = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL')
        .get(reg.user.id) as { cnt: number };
      expect(activeBeforeGood.cnt).toBe(1);

      // 5. Active token + CORRECT deviceId -> 200 & rotates T1 -> T2
      const goodRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: devGood },
      });
      expect(goodRes.statusCode).toBe(200);
      const t2 = (goodRes.json() as AuthResponse).tokens.refreshToken;
      expect(t2).not.toBe(t1);

      // 6. Lost-response within 20s + CORRECT deviceId -> 200 returning EXACT same T2
      advanceMs(5_000);
      const recoverGood = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: devGood },
      });
      expect(recoverGood.statusCode).toBe(200);
      expect((recoverGood.json() as AuthResponse).tokens.refreshToken).toBe(t2);

      // 7. Lost-response within 20s + MISSING deviceId -> 401 + FULL reuse revocation
      const recoverMissing = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1 },
      });
      expect(recoverMissing.statusCode).toBe(401);
      const activeAfterMissing = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL')
        .get(reg.user.id) as { cnt: number };
      expect(activeAfterMissing.cnt).toBe(0);

      // 8. Replaying old token AFTER 20s window expires -> 401 + FULL reuse revocation
      const reg2 = await registerUser('strict_bind_expired_win', 'dev-and-strict-bind-101');
      const rot2 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg2.tokens.refreshToken, deviceId: 'dev-and-strict-bind-101' },
      });
      expect(rot2.statusCode).toBe(200);
      advanceMs(25_000);
      const lateReplay = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg2.tokens.refreshToken, deviceId: 'dev-and-strict-bind-101' },
      });
      expect(lateReplay.statusCode).toBe(401);
      const activeAfterLate = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL')
        .get(reg2.user.id) as { cnt: number };
      expect(activeAfterLate.cnt).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // PROBLEM 4: Logout with expired access token, rotated refresh token & offline flush
  // -------------------------------------------------------------------------
  describe('Problem 4 — Logout revocation with expired access token & offline flush', () => {
    it('revokes session and clears push_token even when Bearer access token is expired or absent', async () => {
      const { server, registerUser, registerDevice } = await setupServer();
      const devId = 'dev-and-expired-logout-201';
      const reg = await registerUser('expired_logout_user', devId);
      expect((await registerDevice(reg.tokens.accessToken, devId, 'fcm-live-token-201')).statusCode).toBe(200);

      // Construct an already-expired signed access token for the same user
      const { token: expiredJwt } = signAccessTokenWithJti(
        { id: reg.user.id, username: reg.user.username, tokenVersion: 1 },
        server.config.jwtSecret,
        60,
        Date.now() - 3600_000,
      );

      // Confirm expired JWT fails normal authenticated route
      const meExpired = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${expiredJwt}` },
      });
      expect(meExpired.statusCode).toBe(401);

      // Logout with EXPIRED access token + refreshToken + deviceId MUST succeed and revoke server state!
      const logoutRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${expiredJwt}` },
        payload: {
          refreshToken: reg.tokens.refreshToken,
          deviceId: devId,
          allDevices: false,
        },
      });
      expect(logoutRes.statusCode).toBe(200);

      // Verify SQLite: refresh_tokens revoked AND devices.push_token cleared!
      const activeSessions = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL')
        .get(reg.user.id) as { cnt: number };
      expect(activeSessions.cnt).toBe(0);

      const devRow = server.db.sqlite
        .prepare('SELECT push_token, push_provider FROM devices WHERE id = ?')
        .get(devId) as { push_token: string | null; push_provider: string };
      expect(devRow.push_token).toBeNull();
      expect(devRow.push_provider).toBe('lan_ws');

      // Refreshing after expired-JWT logout MUST return 401
      const refAfter = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: reg.tokens.refreshToken, deviceId: devId },
      });
      expect(refAfter.statusCode).toBe(401);
    });

    it('revokes entire session when logout arrives with a pre-rotation parent refresh token (concurrent refresh race)', async () => {
      const { server, registerUser, registerDevice } = await setupServer();
      const devId = 'dev-and-rot-logout-202';
      const reg = await registerUser('rotated_logout_user', devId);
      expect((await registerDevice(reg.tokens.accessToken, devId, 'fcm-live-token-202')).statusCode).toBe(200);

      const t1 = reg.tokens.refreshToken;
      // Concurrent refresh rotates T1 -> T2
      const rot = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t1, deviceId: devId },
      });
      expect(rot.statusCode).toBe(200);
      const t2 = (rot.json() as AuthResponse).tokens.refreshToken;

      // Offline/raced logout arrives with captured T1 + matching deviceId (no valid Bearer)
      const logoutRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        payload: { refreshToken: t1, deviceId: devId, allDevices: false },
      });
      expect(logoutRes.statusCode).toBe(200);

      // Active successor T2 MUST ALSO be revoked and recovery envelope scrubbed!
      const activeSessions = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL')
        .get(reg.user.id) as { cnt: number };
      expect(activeSessions.cnt).toBe(0);
      const envelopes = server.db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM refresh_tokens WHERE user_id = ? AND recovery_ciphertext IS NOT NULL')
        .get(reg.user.id) as { cnt: number };
      expect(envelopes.cnt).toBe(0);

      const t2Ref = await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: t2, deviceId: devId },
      });
      expect(t2Ref.statusCode).toBe(401);
    });

    it('isolates delayed offline logout from Account B login and from a newer same-user login on the same device', async () => {
      const { server, registerUser, loginUser, registerDevice } = await setupServer();

      // Part 1: Account A logs out offline on devA -> Account B logs in on devB taking FCM token -> Account A's offline logout flushes
      const devA = 'dev-and-offline-a-203';
      const devB = 'dev-and-offline-b-204';
      const sharedFcm = 'fcm-device-physical-token-203';

      const acctA = await registerUser('offline_a_user', devA);
      expect((await registerDevice(acctA.tokens.accessToken, devA, sharedFcm)).statusCode).toBe(200);

      const acctB = await registerUser('offline_b_user', devB);
      expect((await registerDevice(acctB.tokens.accessToken, devB, sharedFcm)).statusCode).toBe(200);

      // Cross-account header + refreshToken mismatch MUST be rejected 403
      const crossRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${acctB.tokens.accessToken}` },
        payload: { refreshToken: acctA.tokens.refreshToken, deviceId: devA },
      });
      expect(crossRes.statusCode).toBe(403);

      // Delayed offline logout of Account A flushes without Bearer JWT
      const flushA = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        payload: { refreshToken: acctA.tokens.refreshToken, deviceId: devA },
      });
      expect(flushA.statusCode).toBe(200);

      // Account A's session is revoked, while Account B's session & FCM token are 100% untouched!
      expect(
        (
          await server.app.inject({
            method: 'POST',
            url: '/api/auth/refresh',
            payload: { refreshToken: acctA.tokens.refreshToken, deviceId: devA },
          })
        ).statusCode,
      ).toBe(401);

      const devBRow = server.db.sqlite
        .prepare('SELECT push_token FROM devices WHERE id = ?')
        .get(devB) as { push_token: string | null };
      expect(devBRow.push_token).toBe(sharedFcm);

      expect(
        (
          await server.app.inject({
            method: 'POST',
            url: '/api/auth/refresh',
            payload: { refreshToken: acctB.tokens.refreshToken, deviceId: devB },
          })
        ).statusCode,
      ).toBe(200);

      // Part 2: Same user logs out offline (sid1), then logs BACK IN on SAME device (sid2), then sid1's delayed flush arrives
      const devSame = 'dev-and-relogin-same-205';
      const sid1 = await registerUser('relogin_same_user', devSame);
      expect((await registerDevice(sid1.tokens.accessToken, devSame, 'fcm-same-205')).statusCode).toBe(200);
      const sid2 = await loginUser('relogin_same_user', devSame);
      expect((await registerDevice(sid2.tokens.accessToken, devSame, 'fcm-same-205')).statusCode).toBe(200);

      const delayedFlushSid1 = await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        payload: { refreshToken: sid1.tokens.refreshToken, deviceId: devSame },
      });
      expect(delayedFlushSid1.statusCode).toBe(200);

      // sid1 is revoked, but sid2 remains active AND devSame's push_token is preserved!
      const devSameRow = server.db.sqlite
        .prepare('SELECT push_token FROM devices WHERE id = ?')
        .get(devSame) as { push_token: string | null };
      expect(devSameRow.push_token).toBe('fcm-same-205');

      expect(
        (
          await server.app.inject({
            method: 'POST',
            url: '/api/auth/refresh',
            payload: { refreshToken: sid2.tokens.refreshToken, deviceId: devSame },
          })
        ).statusCode,
      ).toBe(200);
    });
  });
});
