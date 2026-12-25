import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { WsServerMessage } from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import { SessionRepository } from '../src/repositories/session-repository.js';

interface AuthResult {
  user: { id: string; username: string };
  tokens: { accessToken: string; refreshToken: string; expiresInSeconds: number };
}

interface CloseResult {
  code: number;
  reason: string;
}

class WsClient {
  public readonly messages: WsServerMessage[] = [];
  public closeInfo: CloseResult | null = null;
  private readonly closePromise: Promise<CloseResult>;
  private readonly waiters: Array<{
    predicate: (msg: WsServerMessage) => boolean;
    resolve: (msg: WsServerMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(public readonly ws: WebSocket) {
    this.closePromise = new Promise((resolve) => {
      ws.once('close', (code, reasonBuf) => {
        const info = { code, reason: reasonBuf.toString('utf8') };
        this.closeInfo = info;
        resolve(info);
      });
    });

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const w = this.waiters[i]!;
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  public send(data: unknown): void {
    this.ws.send(JSON.stringify(data));
  }

  public waitFor(
    predicate: (msg: WsServerMessage) => boolean,
    timeoutMs = 5000,
  ): Promise<WsServerMessage> {
    for (const existing of this.messages) {
      if (predicate(existing)) return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for WS message. Received: ${JSON.stringify(this.messages)}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  public waitForClose(timeoutMs = 5000): Promise<CloseResult> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for WebSocket close'));
      }, timeoutMs);
      this.closePromise.then((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  public async close(): Promise<void> {
    if (
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      await this.closePromise;
      return;
    }
    this.ws.close();
    await this.closePromise;
  }
}

async function connectWs(
  wsBaseUrl: string,
  token: string,
  deviceId?: string,
): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const query = new URLSearchParams();
    if (deviceId) query.set('deviceId', deviceId);
    const qs = query.toString();
    const ws = new WebSocket(`${wsBaseUrl}/ws${qs ? `?${qs}` : ''}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const client = new WsClient(ws);
    ws.once('open', async () => {
      try {
        await client.waitFor((m) => m.type === 'connected');
        resolve(client);
      } catch (err) {
        reject(err);
      }
    });
    ws.once('error', (err) => reject(err));
  });
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const [, payloadSegment] = token.split('.');
  return JSON.parse(
    Buffer.from(payloadSegment!, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
}

async function expectWsRejected(wsBaseUrl: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBaseUrl}/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WebSocket upgrade to be rejected, but it opened'));
    });
    ws.once('error', () => {
      // `unexpected-response` resolves with exact HTTP status before error fires
    });
  });
}

function signLegacyPre005Jwt(
  user: { id: string; username: string },
  secret: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
    'utf8',
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      username: user.username,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 900,
    }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('F-01 — Immediate Access-Token & WebSocket Revocation', () => {
  let tempDir: string;
  let server: BuiltPaneServer;
  let wsBaseUrl: string;
  const openClients: WsClient[] = [];

  async function trackWs(token: string, deviceId?: string): Promise<WsClient> {
    const client = await connectWs(wsBaseUrl, token, deviceId);
    openClients.push(client);
    return client;
  }

  async function registerDevice(
    accessToken: string,
    deviceId: string,
    deviceName: string,
    platform: 'android' | 'windows' = 'android',
  ): Promise<void> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: {
        id: deviceId,
        deviceName,
        platform,
        osVersion: platform === 'android' ? 'Android 15' : 'Windows 11',
        supportsWallpaper: true,
        supportsLockWallpaper: platform === 'android',
        supportsHomeWidgets: platform === 'android',
      },
    });
    expect(res.statusCode).toBe(200);
  }

  async function registerUser(
    username: string,
    email: string,
    deviceName = 'Device A',
  ): Promise<AuthResult> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username,
        email,
        password: 'super-strong-password-123',
        displayName: username,
        deviceName,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as AuthResult;
  }

  async function loginUser(
    identifier: string,
    deviceName: string,
  ): Promise<AuthResult> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        identifier,
        password: 'super-strong-password-123',
        deviceName,
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as AuthResult;
  }

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f01-'));
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'pane.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      authRateLimitMax: 100,
    });
    const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
    wsBaseUrl = address.replace(/^http/, 'ws');
  });

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop()!;
      await c.close().catch(() => {});
    }
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('single-device logout immediately revokes only current access token and WebSocket while other devices continue working', async () => {
    const devA = await registerUser('alice', 'alice@pane.test', 'Phone A');
    const devB = await loginUser('alice', 'Desktop B');

    const wsA = await trackWs(devA.tokens.accessToken);
    const wsB = await trackWs(devB.tokens.accessToken);

    // Logout ONLY Device A
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${devA.tokens.accessToken}` },
      payload: {
        refreshToken: devA.tokens.refreshToken,
        allDevices: false,
      },
    });
    expect(logoutRes.statusCode).toBe(200);

    // Device A's WebSocket closes immediately with 4001
    const closeA = await wsA.waitForClose();
    expect(closeA.code).toBe(4001);

    // Device A's access token is immediately rejected on REST and WS upgrade
    const meA = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${devA.tokens.accessToken}` },
    });
    expect(meA.statusCode).toBe(401);

    const panesA = await server.app.inject({
      method: 'GET',
      url: '/api/panes',
      headers: { authorization: `Bearer ${devA.tokens.accessToken}` },
    });
    expect(panesA.statusCode).toBe(401);

    const wsUpgradeStatusA = await expectWsRejected(
      wsBaseUrl,
      devA.tokens.accessToken,
    );
    expect(wsUpgradeStatusA).toBe(401);

    // Device B MUST remain completely unaffected
    const meB = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${devB.tokens.accessToken}` },
    });
    expect(meB.statusCode).toBe(200);

    expect(wsB.ws.readyState).toBe(WebSocket.OPEN);
    wsB.send({ type: 'ping' });
    const pongB = await wsB.waitFor((m) => m.type === 'pong');
    expect(pongB.type).toBe('pong');

    // Device B can still rotate its refresh token normally
    const refreshB = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devB.tokens.refreshToken },
    });
    expect(refreshB.statusCode).toBe(200);

    // token_version was NOT bumped by single-device logout
    const userRow = server.db.sqlite
      .prepare('SELECT token_version FROM users WHERE id = ?')
      .get(devA.user.id) as { token_version: number };
    expect(userRow.token_version).toBe(1);
  });

  it('logout(allDevices: true) immediately revokes all access tokens, closes all WebSockets, and permits immediate re-login', async () => {
    const devA = await registerUser('bob', 'bob@pane.test', 'Phone A');
    const devB = await loginUser('bob', 'Desktop B');

    const wsA = await trackWs(devA.tokens.accessToken);
    const wsB = await trackWs(devB.tokens.accessToken);

    const logoutAllRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${devA.tokens.accessToken}` },
      payload: { allDevices: true },
    });
    expect(logoutAllRes.statusCode).toBe(200);

    // Both WebSockets close immediately with 4001
    const [closeA, closeB] = await Promise.all([
      wsA.waitForClose(),
      wsB.waitForClose(),
    ]);
    expect(closeA.code).toBe(4001);
    expect(closeB.code).toBe(4001);

    // Both access tokens immediately rejected on REST and WS
    for (const token of [devA.tokens.accessToken, devB.tokens.accessToken]) {
      const meRes = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(meRes.statusCode).toBe(401);
      expect(await expectWsRejected(wsBaseUrl, token)).toBe(401);
    }

    // Device B's refresh token is also revoked
    const refreshB = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devB.tokens.refreshToken },
    });
    expect(refreshB.statusCode).toBe(401);

    // Immediate fresh login (same second!) MUST succeed with bumped token_version
    const fresh = await loginUser('bob', 'Fresh Device C');
    const meFresh = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${fresh.tokens.accessToken}` },
    });
    expect(meFresh.statusCode).toBe(200);

    const wsFresh = await trackWs(fresh.tokens.accessToken);
    expect(wsFresh.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('refresh-token reuse detection immediately revokes all access tokens, refresh tokens, and closes all WebSockets', async () => {
    const devA1 = await registerUser('carol', 'carol@pane.test', 'Phone A');
    const devB = await loginUser('carol', 'Desktop B');

    // Legitimate rotation on Device A: refreshA1 -> refreshA2
    const rotRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA1.tokens.refreshToken },
    });
    expect(rotRes.statusCode).toBe(200);
    const devA2 = rotRes.json() as AuthResult;

    const wsA = await trackWs(devA2.tokens.accessToken);
    const wsB = await trackWs(devB.tokens.accessToken);

    // Attacker replays already-rotated refreshA1
    const replayRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA1.tokens.refreshToken },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error).toMatch(/reuse detected/i);

    // ALL open WebSockets for Carol close immediately with 4001
    const [closeA, closeB] = await Promise.all([
      wsA.waitForClose(),
      wsB.waitForClose(),
    ]);
    expect(closeA.code).toBe(4001);
    expect(closeB.code).toBe(4001);

    // ALL access tokens (old and rotated across every device) are immediately rejected
    for (const token of [
      devA1.tokens.accessToken,
      devA2.tokens.accessToken,
      devB.tokens.accessToken,
    ]) {
      const res = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(401);
      expect(await expectWsRejected(wsBaseUrl, token)).toBe(401);
    }

    // ALL remaining refresh tokens are also revoked
    const refA2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA2.tokens.refreshToken },
    });
    expect(refA2.statusCode).toBe(401);

    const refB = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devB.tokens.refreshToken },
    });
    expect(refB.statusCode).toBe(401);

    // User can cleanly log back in afterwards
    const relogin = await loginUser('carol', 'Recovered Phone');
    const meRelogin = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${relogin.tokens.accessToken}` },
    });
    expect(meRelogin.statusCode).toBe(200);
  });

  it('preserves normal refresh-token rotation, parallel in-flight requests, and Android background pending-sync', async () => {
    const android1 = await registerUser('dave', 'dave@pane.test', 'Android Phone');
    const desktop = await loginUser('dave', 'Windows Desktop');

    // Register Android device (as PaneSyncWorker uses)
    const deviceId = crypto.randomUUID();
    const regDev = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${android1.tokens.accessToken}` },
      payload: {
        id: deviceId,
        deviceName: 'Pixel 9',
        platform: 'android',
        osVersion: 'Android 15',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    const wsDesktop = await trackWs(desktop.tokens.accessToken);

    // Android rotates its token during background sync
    const rot1 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: android1.tokens.refreshToken, deviceId },
    });
    expect(rot1.statusCode).toBe(200);
    const android2 = rot1.json() as AuthResult;

    // New rotated token works for pending-sync
    const syncRes = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/pending-sync`,
      headers: { authorization: `Bearer ${android2.tokens.accessToken}` },
    });
    expect(syncRes.statusCode).toBe(200);

    // In-flight request using previous short-lived accessToken during rotation still succeeds
    const inflightRes = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/pending-sync`,
      headers: { authorization: `Bearer ${android1.tokens.accessToken}` },
    });
    expect(inflightRes.statusCode).toBe(200);

    // Desktop session & WebSocket stay completely uninterrupted
    expect(wsDesktop.ws.readyState).toBe(WebSocket.OPEN);
    wsDesktop.send({ type: 'ping' });
    const pong = await wsDesktop.waitFor((m) => m.type === 'pong');
    expect(pong.type).toBe('pong');

    // Second rotation succeeds cleanly too
    const rot2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: android2.tokens.refreshToken, deviceId },
    });
    expect(rot2.statusCode).toBe(200);
  });

  it('supports pre-005 legacy JWTs without ver claim and revokes them cleanly on logout and pruning', async () => {
    const dev = await registerUser('erin', 'erin@pane.test', 'Legacy Device');
    const legacyToken = signLegacyPre005Jwt(dev.user, server.config.jwtSecret);

    // Legacy token (without `ver`) works when user token_version === 1
    const meBefore = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(meBefore.statusCode).toBe(200);

    const wsLegacy = await trackWs(legacyToken);

    // Logout allDevices immediately revokes legacy token and closes its WS
    const logoutAll = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${dev.tokens.accessToken}` },
      payload: { allDevices: true },
    });
    expect(logoutAll.statusCode).toBe(200);

    const closeLegacy = await wsLegacy.waitForClose();
    expect(closeLegacy.code).toBe(4001);

    const meAfter = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(meAfter.statusCode).toBe(401);
    expect(await expectWsRejected(wsBaseUrl, legacyToken)).toBe(401);

    // Verify expired entries in revoked_access_tokens are pruned while active ones stay
    const sessions = new SessionRepository(server.db);
    const nowSec = Math.floor(Date.now() / 1000);
    server.db.sqlite
      .prepare(
        'INSERT INTO revoked_access_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)',
      )
      .run('expired-jti-test', dev.user.id, nowSec - 60);
    server.db.sqlite
      .prepare(
        'INSERT INTO revoked_access_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)',
      )
      .run('active-jti-test', dev.user.id, nowSec + 600);

    expect(sessions.isAccessTokenRevoked('expired-jti-test')).toBe(false);
    expect(sessions.isAccessTokenRevoked('active-jti-test')).toBe(true);

    const pruned = sessions.pruneExpiredRevokedAccessTokens();
    expect(pruned).toBeGreaterThanOrEqual(1);
    expect(sessions.isAccessTokenRevoked('active-jti-test')).toBe(true);
  });

  it('single-device logout without refreshToken body still revokes access token and removes socket from active pane room', async () => {
    const alice = await registerUser('frank', 'frank@pane.test', 'Browser A');
    const aliceB = await loginUser('frank', 'Browser B');

    const paneRes = await server.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { title: 'Test Board', kind: 'blank' },
    });
    expect(paneRes.statusCode).toBe(201);
    const paneId = paneRes.json().pane.id as string;

    const wsA = await trackWs(alice.tokens.accessToken);
    const wsB = await trackWs(aliceB.tokens.accessToken);

    wsA.send({ type: 'join_pane', paneId });
    await wsA.waitFor((m) => m.type === 'pane_joined');

    wsB.send({ type: 'join_pane', paneId });
    await wsB.waitFor((m) => m.type === 'pane_joined');

    // Logout Device A with empty payload (no refreshToken provided)
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(logoutRes.statusCode).toBe(200);

    const closeA = await wsA.waitForClose();
    expect(closeA.code).toBe(4001);

    const meA = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(meA.statusCode).toBe(401);

    // Device B stays connected and authorized
    expect(wsB.ws.readyState).toBe(WebSocket.OPEN);
    expect(server.wsHub.isUserOnline(alice.user.id)).toBe(true);
  });

  it('single-device logout closes older WebSocket opened with jti_1 after token rotation to jti_2 (with deviceId) without affecting other devices', async () => {
    const devA1 = await registerUser('grace', 'grace@pane.test', 'Android Phone');
    const devB = await loginUser('grace', 'Windows Desktop');

    const deviceIdA = `dev-${crypto.randomUUID()}`;
    const deviceIdB = `dev-${crypto.randomUUID()}`;
    await registerDevice(devA1.tokens.accessToken, deviceIdA, 'Android Phone', 'android');
    await registerDevice(devB.tokens.accessToken, deviceIdB, 'Windows Desktop', 'windows');

    // Device A opens WebSocket using jti_1 and deviceIdA; Device B opens its own WebSocket
    const wsA = await trackWs(devA1.tokens.accessToken, deviceIdA);
    const wsB = await trackWs(devB.tokens.accessToken, deviceIdB);

    // Device A rotates token jti_1 -> jti_2 WITHOUT reconnecting wsA
    const rotRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA1.tokens.refreshToken, deviceId: deviceIdA },
    });
    expect(rotRes.statusCode).toBe(200);
    const devA2 = rotRes.json() as AuthResult;

    const payload1 = decodeJwtPayload(devA1.tokens.accessToken);
    const payload2 = decodeJwtPayload(devA2.tokens.accessToken);
    expect(payload1.jti).not.toBe(payload2.jti);
    expect(payload1.sid).toBeTruthy();
    expect(payload2.sid).toBe(payload1.sid);

    // Normal rotation MUST NOT close wsA
    expect(wsA.ws.readyState).toBe(WebSocket.OPEN);
    wsA.send({ type: 'ping' });
    await wsA.waitFor((m) => m.type === 'pong');

    // Single-device logout on Device A using the NEW rotated token jti_2
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${devA2.tokens.accessToken}` },
      payload: {
        refreshToken: devA2.tokens.refreshToken,
        deviceId: deviceIdA,
        allDevices: false,
      },
    });
    expect(logoutRes.statusCode).toBe(200);

    // Older WebSocket opened with jti_1 MUST close immediately with 4001
    const closeA = await wsA.waitForClose();
    expect(closeA.code).toBe(4001);

    // BOTH jti_1 and jti_2 are immediately rejected on REST and WS upgrades
    for (const token of [devA1.tokens.accessToken, devA2.tokens.accessToken]) {
      const me = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.statusCode).toBe(401);
      expect(await expectWsRejected(wsBaseUrl, token)).toBe(401);
    }

    // Device B remains completely unaffected
    expect(wsB.ws.readyState).toBe(WebSocket.OPEN);
    wsB.send({ type: 'ping' });
    await wsB.waitFor((m) => m.type === 'pong');

    const meB = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${devB.tokens.accessToken}` },
    });
    expect(meB.statusCode).toBe(200);

    const rotB = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devB.tokens.refreshToken, deviceId: deviceIdB },
    });
    expect(rotB.statusCode).toBe(200);

    // token_version was NOT bumped
    const userRow = server.db.sqlite
      .prepare('SELECT token_version FROM users WHERE id = ?')
      .get(devA1.user.id) as { token_version: number };
    expect(userRow.token_version).toBe(1);
  });

  it('single-device logout closes older jti_1 WebSocket after multiple rotations even when deviceId and refreshToken are omitted', async () => {
    const devA1 = await registerUser('heidi', 'heidi@pane.test', 'Web Tab A');
    const devB = await loginUser('heidi', 'Phone B');

    // Open WS WITHOUT deviceId using jti_1
    const wsA = await trackWs(devA1.tokens.accessToken);
    const wsB = await trackWs(devB.tokens.accessToken);

    // Rotate twice: jti_1 -> jti_2 -> jti_3 without reconnecting wsA
    const rot1 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA1.tokens.refreshToken },
    });
    expect(rot1.statusCode).toBe(200);
    const devA2 = rot1.json() as AuthResult;

    const rot2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: devA2.tokens.refreshToken },
    });
    expect(rot2.statusCode).toBe(200);
    const devA3 = rot2.json() as AuthResult;

    // Logout Device A with ONLY Bearer jti_3 (no deviceId, no refreshToken)
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${devA3.tokens.accessToken}` },
      payload: { allDevices: false },
    });
    expect(logoutRes.statusCode).toBe(200);

    // wsA (opened with jti_1) closes immediately via shared session_id (sid)
    const closeA = await wsA.waitForClose();
    expect(closeA.code).toBe(4001);

    // jti_1, jti_2, jti_3 are ALL immediately rejected
    for (const token of [
      devA1.tokens.accessToken,
      devA2.tokens.accessToken,
      devA3.tokens.accessToken,
    ]) {
      const me = await server.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.statusCode).toBe(401);
      expect(await expectWsRejected(wsBaseUrl, token)).toBe(401);
    }

    // Device B stays completely active
    expect(wsB.ws.readyState).toBe(WebSocket.OPEN);
    const meB = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${devB.tokens.accessToken}` },
    });
    expect(meB.statusCode).toBe(200);
  });

  it('single-device logout closes legacy pre-005 WebSocket via verified deviceId and enforces strict cross-user deviceId isolation', async () => {
    const aliceA = await registerUser('ivan', 'ivan@pane.test', 'Ivan Phone');
    const aliceB = await loginUser('ivan', 'Ivan PC');
    const bob = await registerUser('judy', 'judy@pane.test', 'Judy Phone');

    const ivanDeviceA = `dev-${crypto.randomUUID()}`;
    const ivanDeviceB = `dev-${crypto.randomUUID()}`;
    await registerDevice(aliceA.tokens.accessToken, ivanDeviceA, 'Ivan Phone', 'android');
    await registerDevice(aliceB.tokens.accessToken, ivanDeviceB, 'Ivan PC', 'windows');

    // Legacy pre-005 JWT (no `sid` claim!) bound to ivanDeviceA
    const legacyTokenA = signLegacyPre005Jwt(aliceA.user, server.config.jwtSecret);
    const wsLegacyA = await trackWs(legacyTokenA, ivanDeviceA);
    const wsIvanB = await trackWs(aliceB.tokens.accessToken, ivanDeviceB);

    // Cross-user isolation: Judy passing Ivan's deviceId on Judy's logout MUST NOT disconnect Ivan
    const bobLogout = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { deviceId: ivanDeviceA, allDevices: false },
    });
    expect(bobLogout.statusCode).toBe(200);
    expect(wsLegacyA.ws.readyState).toBe(WebSocket.OPEN);
    expect(wsIvanB.ws.readyState).toBe(WebSocket.OPEN);

    // Ivan logs out on Device A using his newer rotated token + ivanDeviceA
    const ivanLogout = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${aliceA.tokens.accessToken}` },
      payload: {
        refreshToken: aliceA.tokens.refreshToken,
        deviceId: ivanDeviceA,
        allDevices: false,
      },
    });
    expect(ivanLogout.statusCode).toBe(200);

    // Legacy WS bound to ivanDeviceA closes immediately with 4001; Ivan's PC stays open
    const closeLegacy = await wsLegacyA.waitForClose();
    expect(closeLegacy.code).toBe(4001);
    expect(wsIvanB.ws.readyState).toBe(WebSocket.OPEN);
  });
});
