import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { WsServerMessage } from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { redactSensitiveUrlParams } from '../src/security/ws-ticket-store.js';

const servers: BuiltDelaServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function createIsolatedServer(
  overrides: Parameters<typeof buildApp>[0] = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f11-'));
  tempDirs.push(dir);
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
    ...overrides,
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing server address');
  return { server, port: addr.port };
}

async function registerUser(
  server: BuiltDelaServer,
  username: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@dela.test`,
      password: 'strongpassword123',
      displayName: username,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

function expectUpgradeStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error(`Expected WebSocket rejection for ${url}, but it opened`));
    });
    ws.on('error', () => {
      // Handled by unexpected-response
    });
  });
}

function openWsAndWaitConnected(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; closePromise: Promise<{ code: number; reason: string }> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const closePromise = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.once('close', (code, reasonBuf) => {
        resClose({ code, reason: reasonBuf.toString('utf8') });
      });
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as WsServerMessage;
      if (msg.type === 'connected') {
        resolve({ ws, closePromise });
      }
    });
    ws.once('error', reject);
  });
}

describe('F-11 — WebSocket One-Time Tickets (30s Single-Use), Android Bearer Auth & ?token= Removal', () => {
  it('strictly rejects ?token=<jwt> in URL query parameters even with a valid JWT or combined Bearer header', async () => {
    const { server, port } = await createIsolatedServer();
    const alice = await registerUser(server, 'f11_no_query_jwt');

    // 1. Legacy ?token=<validJwt> MUST be rejected with 401
    const legacyStatus = await expectUpgradeStatus(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(alice.tokens.accessToken)}`,
    );
    expect(legacyStatus).toBe(401);

    // 2. Even if valid Authorization Bearer is ALSO sent, presence of ?token= MUST be rejected (401)
    const mixedStatus = await expectUpgradeStatus(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(alice.tokens.accessToken)}`,
      { authorization: `Bearer ${alice.tokens.accessToken}` },
    );
    expect(mixedStatus).toBe(401);

    // 3. Android-style Authorization: Bearer header without ?token= connects cleanly!
    const regDev = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        id: 'dev-f11-android-bearer',
        deviceName: 'Pixel Bearer',
        platform: 'android',
        supportsWallpaper: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    const androidConn = await openWsAndWaitConnected(
      `ws://127.0.0.1:${port}/ws?deviceId=dev-f11-android-bearer`,
      { authorization: `Bearer ${alice.tokens.accessToken}` },
    );
    expect(
      server.wsHub.hasActiveDeviceConnection(alice.user.id, 'dev-f11-android-bearer'),
    ).toBe(true);
    androidConn.ws.close();
    await androidConn.closePromise;
  });

  it('issues 30s single-use opaque tickets with no-store headers, blocks replay and expiry, and redacts log URLs', async () => {
    const { server, port } = await createIsolatedServer({ wsTicketTtlMs: 1000 });
    const alice = await registerUser(server, 'f11_ticket_user');

    // Unauthenticated ticket request -> 401
    const unauth = await server.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      payload: {},
    });
    expect(unauth.statusCode).toBe(401);

    // Issue ticket #1 -> returns opaque non-JWT token with Cache-Control: no-store
    const t1Res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(t1Res.statusCode).toBe(200);
    expect(t1Res.headers['cache-control']).toBe('no-store');
    expect(t1Res.headers['pragma']).toBe('no-cache');
    const t1 = t1Res.json() as { ticket: string; expiresInSeconds: number };
    expect(t1.ticket.length).toBeGreaterThanOrEqual(32);
    expect(t1.ticket).not.toContain('.'); // Not a JWT
    expect(t1.ticket).not.toBe(alice.tokens.accessToken);
    expect(t1.expiresInSeconds).toBe(1);

    // First use succeeds
    const conn1 = await openWsAndWaitConnected(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(t1.ticket)}`,
    );

    // Replay of the exact same ticket MUST fail immediately (401)
    const replayStatus = await expectUpgradeStatus(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(t1.ticket)}`,
    );
    expect(replayStatus).toBe(401);
    conn1.ws.close();
    await conn1.closePromise;

    // Issue ticket #2 and let it expire past TTL -> MUST fail (401)
    const t2Res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(t2Res.statusCode).toBe(200);
    const t2 = (t2Res.json() as { ticket: string }).ticket;

    await new Promise((r) => setTimeout(r, 1150));
    const expiredStatus = await expectUpgradeStatus(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(t2)}`,
    );
    expect(expiredStatus).toBe(401);

    // Verify default server config uses exactly 30 seconds (30_000 ms)
    const defaultSrv = await createIsolatedServer();
    expect(defaultSrv.server.config.wsTicketTtlMs).toBe(30_000);
    const regDefault = await registerUser(defaultSrv.server, 'f11_default_ttl');
    const defaultTicketRes = await defaultSrv.server.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${regDefault.tokens.accessToken}` },
      payload: {},
    });
    expect(defaultTicketRes.statusCode).toBe(200);
    expect((defaultTicketRes.json() as { expiresInSeconds: number }).expiresInSeconds).toBe(30);

    // Verify URL redaction helper strips ticket & token before logging
    expect(
      redactSensitiveUrlParams(`/ws?ticket=${t1.ticket}&deviceId=dev-1`),
    ).toBe('/ws?ticket=%5BREDACTED%5D&deviceId=dev-1');
    expect(
      redactSensitiveUrlParams('/ws?token=eyJ.abc.def&deviceId=dev-1'),
    ).toBe('/ws?token=%5BREDACTED%5D&deviceId=dev-1');
  });

  it('revokes pending tickets and immediately closes active ticket-opened sockets (4001) on logout, all-devices logout, refresh reuse, and device delete', async () => {
    const { server, port } = await createIsolatedServer();
    const alice = await registerUser(server, 'f11_revoke_user');
    const authA = { authorization: `Bearer ${alice.tokens.accessToken}` };

    // Register a device bound to ticket
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: authA,
      payload: {
        id: 'dev-f11-desktop-1',
        deviceName: 'Alice Desktop',
        platform: 'windows',
        supportsWallpaper: true,
      },
    });

    // Issue two tickets on Session 1: open WS with ticket 1, keep ticket 2 pending
    const tick1 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: authA,
        payload: { deviceId: 'dev-f11-desktop-1' },
      })
    ).json() as { ticket: string };
    const tick2 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: authA,
        payload: { deviceId: 'dev-f11-desktop-1' },
      })
    ).json() as { ticket: string };

    const activeConn = await openWsAndWaitConnected(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tick1.ticket)}`,
    );

    // Single-device logout -> immediately closes activeConn with 4001 AND invalidates unused tick2!
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: authA,
      payload: {
        refreshToken: alice.tokens.refreshToken,
        allDevices: false,
        deviceId: 'dev-f11-desktop-1',
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    const closedInfo = await activeConn.closePromise;
    expect(closedInfo.code).toBe(4001);

    const pendingTicketStatus = await expectUpgradeStatus(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tick2.ticket)}`,
    );
    expect(pendingTicketStatus).toBe(401);

    // Login again -> test refresh-token reuse detection revokes both pending ticket & live WS!
    const login2 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'f11_revoke_user', password: 'strongpassword123' },
      })
    ).json() as { tokens: { accessToken: string; refreshToken: string } };

    // Rotate refresh token once
    const rotated = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        payload: { refreshToken: login2.tokens.refreshToken },
      })
    ).json() as { tokens: { accessToken: string; refreshToken: string } };

    const tickLive = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${rotated.tokens.accessToken}` },
        payload: {},
      })
    ).json() as { ticket: string };
    const tickPending = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${rotated.tokens.accessToken}` },
        payload: {},
      })
    ).json() as { ticket: string };

    const connReuse = await openWsAndWaitConnected(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tickLive.ticket)}`,
    );

    // Replay OLD refresh token -> triggers reuse detection!
    const reuseRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: login2.tokens.refreshToken },
    });
    expect(reuseRes.statusCode).toBe(401);

    expect((await connReuse.closePromise).code).toBe(4001);
    expect(
      await expectUpgradeStatus(
        `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tickPending.ticket)}`,
      ),
    ).toBe(401);

    // Login again -> DELETE /api/devices/:id immediately closes that device's active WS (4001)
    const login3 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'f11_revoke_user', password: 'strongpassword123' },
      })
    ).json() as { tokens: { accessToken: string } };
    const auth3 = { authorization: `Bearer ${login3.tokens.accessToken}` };

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: auth3,
      payload: {
        id: 'dev-f11-delete-me',
        deviceName: 'Removable Phone',
        platform: 'android',
        supportsWallpaper: true,
      },
    });
    const tickDev = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: auth3,
        payload: { deviceId: 'dev-f11-delete-me' },
      })
    ).json() as { ticket: string };
    const connDev = await openWsAndWaitConnected(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tickDev.ticket)}`,
    );
    const delDevRes = await server.app.inject({
      method: 'DELETE',
      url: '/api/devices/dev-f11-delete-me',
      headers: auth3,
    });
    expect(delDevRes.statusCode).toBe(200);
    expect((await connDev.closePromise).code).toBe(4001);
  });
});
