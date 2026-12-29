import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { assertTestEnvironmentSafety } from '../src/config.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
function buildMultipartPng(filename: string, pngBytes: Buffer) {
  const boundary = '----DelaAuditBoundary8811';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, pngBytes, tail]),
  };
}

const servers: BuiltDelaServer[] = [];
const tempDirs: string[] = [];

async function startServer(
  overrides: Parameters<typeof buildApp>[0] = {},
  options: Parameters<typeof buildApp>[1] = {},
): Promise<{ srv: BuiltDelaServer; baseUrl: string; wsBase: string; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-skeptical-audit-'));
  tempDirs.push(dir);
  const srv = await buildApp(
    {
      dataDir: dir,
      dbPath: path.join(dir, 'dela.db'),
      uploadsDir: path.join(dir, 'uploads'),
      jwtSecret: 'skeptical-audit-secret-32-chars-minimum-ok!',
      authRateLimitMax: 500,
      ...overrides,
    },
    options,
  );
  await srv.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = srv.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  servers.push(srv);
  return {
    srv,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    dir,
  };
}

async function registerUser(
  srv: BuiltDelaServer,
  username: string,
  displayName: string,
  deviceId?: string,
) {
  const res = await srv.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@dela.test`,
      password: 'StrongPassword123!',
      displayName,
      acceptTerms: true,
      ...(deviceId ? { deviceId } : {}),
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function makeFriends(
  srv: BuiltDelaServer,
  a: { user: { id: string; username: string }; tokens: { accessToken: string } },
  b: { user: { id: string; username: string }; tokens: { accessToken: string } },
) {
  const reqRes = await srv.app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { authorization: `Bearer ${a.tokens.accessToken}` },
    payload: { targetUserId: b.user.id },
  });
  expect(reqRes.statusCode).toBe(201);
  const reqId = (reqRes.json() as { friendshipId: string }).friendshipId;
  const accRes = await srv.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${reqId}/accept`,
    headers: { authorization: `Bearer ${b.tokens.accessToken}` },
  });
  expect(accRes.statusCode).toBe(200);
}

async function uploadPng(
  srv: BuiltDelaServer,
  token: string,
  kind: 'wallpaper' | 'sticky_preview' = 'wallpaper',
) {
  const mp = buildMultipartPng('test.png', Buffer.from(TINY_PNG));
  const res = await srv.app.inject({
    method: 'POST',
    url: `/api/assets?kind=${kind}`,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': mp.contentType,
    },
    payload: mp.payload,
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { asset: { id: string; storageKey?: string } }).asset.id;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Skeptical Audit Backend Repairs — Real Security, Sync & Lifecycle Defects', () => {
  it('BE-4 + BE-5 + BE-12: recovers first post-upgrade refresh with NULL parent device_id, revokes deleted device tokens/prevents resurrection, and clears FCM on logout without body deviceId', async () => {
    let clockMs = Date.parse('2026-12-23T12:00:00.000Z');
    const { srv } = await startServer({}, { now: () => clockMs });

    // 1. Register user WITHOUT deviceId (simulating legacy pre-012 token with device_id = NULL)
    const bob = await registerUser(srv, 'bob_audit1', 'Bob');
    const devId = 'dev-and-bob-legacy01';
    const regDev = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: devId,
        deviceName: 'OnePlus 9',
        platform: 'android',
        osVersion: '14',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-bob-legacy-1234567890',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    // First refresh supplies deviceId (parent row had device_id = NULL); simulate lost response!
    const r1 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: bob.tokens.refreshToken, deviceId: devId },
    });
    expect(r1.statusCode).toBe(200);
    const firstSuccessor = (r1.json() as { tokens: { refreshToken: string; accessToken: string } }).tokens;

    // Retry parent token within 20s -> MUST recover exact same successor (NOT nuke all sessions!)
    clockMs += 4_000;
    const recovered = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: bob.tokens.refreshToken, deviceId: devId },
    });
    expect(recovered.statusCode).toBe(200);
    const recoveredTokens = (recovered.json() as { tokens: { refreshToken: string; accessToken: string } }).tokens;
    expect(recoveredTokens.refreshToken).toBe(firstSuccessor.refreshToken);

    // 2. Single-device logout WITHOUT passing deviceId in body must STILL clear bound device's FCM token
    const logoutRes = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${recoveredTokens.accessToken}` },
      payload: { allDevices: false },
    });
    expect(logoutRes.statusCode).toBe(200);
    const devAfterLogout = srv.db.sqlite
      .prepare('SELECT push_token FROM devices WHERE id = ?')
      .get(devId) as { push_token: string | null } | undefined;
    expect(devAfterLogout?.push_token).toBeNull();

    // 3. Login on a device, DELETE /api/devices/:id -> refresh token revoked AND device cannot resurrect itself!
    const login2 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        identifier: 'bob_audit1',
        password: 'StrongPassword123!',
        deviceId: devId,
      },
    });
    expect(login2.statusCode).toBe(200);
    const tokens2 = (login2.json() as { tokens: { accessToken: string; refreshToken: string } }).tokens;

    const delRes = await srv.app.inject({
      method: 'DELETE',
      url: `/api/devices/${devId}`,
      headers: { authorization: `Bearer ${tokens2.accessToken}` },
    });
    expect(delRes.statusCode).toBe(200);

    // Stolen/removed device cannot refresh anymore
    const staleRefresh = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: tokens2.refreshToken, deviceId: devId },
    });
    expect(staleRefresh.statusCode).toBe(401);

    // And calling /api/devices/register with the removed deviceId cannot un-revoke it
    const login3 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'bob_audit1', password: 'StrongPassword123!' },
    });
    const tokens3 = (login3.json() as { tokens: { accessToken: string } }).tokens;
    const resurrectRes = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${tokens3.accessToken}` },
      payload: {
        id: devId,
        deviceName: 'Stolen Phone',
        platform: 'android',
        osVersion: '14',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(resurrectRes.statusCode).toBe(403);
  });

  it('BE-1 + BE-3 + BE-7 + BE-8: prevents multi-device WS hijacking, clears superseded device_sync_state, enforces allowWallpaper=false on queued sends, and blocks cross-friend thumbnail leaks', async () => {
    const { srv, wsBase } = await startServer();
    const bob = await registerUser(srv, 'bob_audit2', 'Bob');
    const alice = await registerUser(srv, 'alice_audit2', 'Alice');
    const charlie = await registerUser(srv, 'charlie_audit2', 'Charlie');
    await makeFriends(srv, alice, bob);
    await makeFriends(srv, charlie, bob);

    // Bob logs in with a second session for Windows
    const bobWinLogin = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'bob_audit2', password: 'StrongPassword123!' },
    });
    const bobWinToken = (bobWinLogin.json() as { tokens: { accessToken: string } }).tokens.accessToken;

    // Register Windows device first, then open an UNBOUND WS using Windows session
    await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bobWinToken}` },
      payload: {
        id: 'dev-win-bob-audit01',
        deviceName: 'Windows PC',
        platform: 'windows',
        osVersion: '11',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
      },
    });
    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${bobWinToken}` },
    });
    const ticket = (ticketRes.json() as { ticket: string }).ticket;
    const winWs = new WebSocket(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`);
    await new Promise<void>((resolve, reject) => {
      winWs.once('open', () => resolve());
      winWs.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 80));

    // Now Bob's Android session registers dev-and-bob-audit02 -> MUST NOT hijack Windows's unbound WS!
    await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-and-bob-audit02',
        deviceName: 'OnePlus 9',
        platform: 'android',
        osVersion: '14',
        pushProvider: 'fcm',
        pushToken: 'fcm-bob-audit2-token-123456',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(srv.wsHub.hasActiveDeviceConnection(bob.user.id, 'dev-and-bob-audit02')).toBe(false);
    winWs.close();

    // BE-3: Alice & Charlie both send while Bob Android is offline -> Bob applies Charlie (newer) ->
    // Alice edits her dela WITHOUT clicking Send -> MUST NOT trigger phantom permanent apply!
    const bobOrig = await uploadPng(srv, bob.tokens.accessToken);
    await srv.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobOrig, sharingEnabled: true },
    });

    const delasAlice = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(delasAlice.statusCode).toBe(200);
    const aliceDelaId = (delasAlice.json() as { dela: { id: string } }).dela.id;
    const aliceBg = await uploadPng(srv, alice.tokens.accessToken);
    const aliceBgOp = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${aliceDelaId}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-a-bg-1',
            clientOpId: 'op-a-bg-1',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: aliceBg, backgroundCrop: null },
          },
        ],
      },
    });
    expect(aliceBgOp.statusCode).toBe(200);
    const aliceSend1 = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${aliceDelaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(aliceSend1.statusCode).toBe(200);

    const delasCharlie = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${charlie.tokens.accessToken}` },
    });
    expect(delasCharlie.statusCode).toBe(200);
    const charlieDelaId = (delasCharlie.json() as { dela: { id: string } }).dela.id;
    const charlieBg = await uploadPng(srv, charlie.tokens.accessToken);
    const charlieBgOp = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${charlieDelaId}/ops`,
      headers: { authorization: `Bearer ${charlie.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-c-bg-1',
            clientOpId: 'op-c-bg-1',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: charlieBg, backgroundCrop: null },
          },
        ],
      },
    });
    expect(charlieBgOp.statusCode).toBe(200);
    const charlieSend1 = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${charlieDelaId}/send`,
      headers: { authorization: `Bearer ${charlie.tokens.accessToken}` },
      payload: {},
    });
    expect(charlieSend1.statusCode).toBe(200);

    const pendingBefore = await srv.app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-bob-audit02/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const charlieItem = (
      pendingBefore.json() as { pending: Array<{ delaId: string; currentSeq: number; tempWallpaperId: string }> }
    ).pending.find((p) => p.delaId === charlieDelaId)!;
    expect(charlieItem).toBeTruthy();

    // Bob applies Charlie's newer temporary wallpaper -> server supersedes Alice's pending AND clears Alice's device_sync_state!
    const ackCharlie = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-bob-audit02/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        delaId: charlieDelaId,
        appliedSeq: charlieItem.currentSeq,
        status: 'synced',
        tempWallpaperId: charlieItem.tempWallpaperId,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(ackCharlie.statusCode).toBe(200);

    // Alice draws a text op WITHOUT clicking Send Dela (valid schema -> MUST return 200 and advance seq)
    const aliceEdit2 = await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${aliceDelaId}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-a-edit-2',
            clientOpId: 'op-a-edit-2',
            opType: 'add_object',
            targetObjectId: 'txt-1',
            payload: {
              object: {
                id: 'txt-1',
                type: 'text',
                authorId: alice.user.id,
                x: 0.5,
                y: 0.5,
                content: 'Draft',
                color: '#ffffff',
                backgroundColor: null,
                fontSize: 0.08,
                fontFamily: 'sans',
                align: 'center',
                scale: 1,
                rotation: 0,
                zIndex: 2,
              },
            },
          },
        ],
      },
    });
    expect(aliceEdit2.statusCode).toBe(200);
    expect((aliceEdit2.json() as { currentSeq: number }).currentSeq).toBeGreaterThan(1);

    const pendingAfter = await srv.app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-bob-audit02/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(
      (pendingAfter.json() as { pending: Array<{ delaId: string }> }).pending.some(
        (p) => p.delaId === aliceDelaId,
      ),
    ).toBe(false);

    // BE-8b: Charlie's private photo applied on Bob MUST NOT be exposed as Bob's wallpaper thumbnail to Alice!
    // (Alice gets Bob's shared original wallpaper ETag, while Charlie gets Charlie's newer active temp ETag!)
    const aliceThumb = await srv.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(aliceThumb.statusCode).toBe(200);
    const bobOrigSha = (
      srv.db.sqlite.prepare('SELECT sha256 FROM assets WHERE id = ?').get(bobOrig) as {
        sha256: string;
      }
    ).sha256;
    expect(aliceThumb.headers.etag).toContain(bobOrigSha.slice(0, 16));

    // Also verify GET /api/friends wallpaperThumbUrl isolates Charlie's private photo from Alice!
    const aliceFriendsRes = await srv.app.inject({
      method: 'GET',
      url: '/api/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(aliceFriendsRes.statusCode).toBe(200);
    const bobEntryForAlice = (
      aliceFriendsRes.json() as {
        friends: Array<{ user: { id: string }; wallpaperThumbUrl: string | null }>;
      }
    ).friends.find((f) => f.user.id === bob.user.id);
    expect(bobEntryForAlice?.wallpaperThumbUrl).toContain(bobOrigSha.slice(0, 12));

    // While Charlie (member of charlieDela) DOES see Charlie's applied photo on Bob!
    const charlieThumb = await srv.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${charlie.tokens.accessToken}` },
    });
    expect(charlieThumb.statusCode).toBe(200);
    const charlieBgSha = (
      srv.db.sqlite.prepare('SELECT sha256 FROM assets WHERE id = ?').get(charlieBg) as {
        sha256: string;
      }
    ).sha256;
    expect(charlieThumb.headers.etag).toContain(charlieBgSha.slice(0, 16));

    // BE-7: Alice sends a new offline wallpaper, then Bob sets allowWallpaper = false -> MUST vanish from pending-sync!
    await srv.app.inject({
      method: 'POST',
      url: `/api/delas/${aliceDelaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    const grantsRes = await srv.app.inject({
      method: 'GET',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const aliceGrant = (
      grantsRes.json() as {
        incomingForMyDevices: Array<{ id: string; deviceId: string; granteeUserId: string }>;
      }
    ).incomingForMyDevices.find(
      (g) => g.deviceId === 'dev-and-bob-audit02' && g.granteeUserId === alice.user.id,
    )!;
    const patchGrant = await srv.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${aliceGrant.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { allowWallpaper: false },
    });
    expect(patchGrant.statusCode).toBe(200);

    const pendingPostDisable = await srv.app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-bob-audit02/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const alicePendingAfter = (
      pendingPostDisable.json() as {
        pending: Array<{ delaId: string; tempWallpaperId: string | null }>;
      }
    ).pending.find((p) => p.delaId === aliceDelaId);
    expect(alicePendingAfter?.tempWallpaperId ?? null).toBeNull();
  });

  it('BE-11: refuses test server pointing uploadsDir at production data or enabling prod APNs in test mode', () => {
    const fakeProd = path.join(os.tmpdir(), 'fake-prod-data');
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: path.join(os.tmpdir(), 'isolated-data'),
          dbPath: path.join(os.tmpdir(), 'isolated-data', 'dela.db'),
          uploadsDir: path.join(fakeProd, 'uploads'),
          allowedFcmProjectIds: [],
        },
        null,
        fakeProd,
      ),
    ).toThrow(/SAFETY GUARD/i);

    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: path.join(os.tmpdir(), 'isolated-data'),
          dbPath: path.join(os.tmpdir(), 'isolated-data', 'dela.db'),
          uploadsDir: path.join(os.tmpdir(), 'isolated-data', 'uploads'),
          allowedFcmProjectIds: [],
        },
        null,
        fakeProd,
        { apnsConfiguredInTest: true },
      ),
    ).toThrow(/production APNs/i);
  });
});
