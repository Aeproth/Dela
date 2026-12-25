import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

const servers: BuiltPaneServer[] = [];
const dirs: string[] = [];

function createTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-self-audit-srv-'));
  dirs.push(dir);
  return dir;
}

async function registerUser(
  srv: BuiltPaneServer,
  username: string,
  deviceId?: string,
) {
  const res = await srv.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'StrongPassword123!',
      displayName: username,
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
  srv: BuiltPaneServer,
  a: { user: { id: string }; tokens: { accessToken: string } },
  b: { user: { id: string }; tokens: { accessToken: string } },
) {
  const req = await srv.app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { authorization: `Bearer ${a.tokens.accessToken}` },
    payload: { targetUserId: b.user.id },
  });
  expect(req.statusCode).toBe(201);
  const reqId = (req.json() as { friendshipId: string }).friendshipId;
  expect(reqId).toBeTruthy();
  const acc = await srv.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${reqId}/accept`,
    headers: { authorization: `Bearer ${b.tokens.accessToken}` },
  });
  expect(acc.statusCode).toBe(200);
}

async function uploadImage(
  srv: BuiltPaneServer,
  accessToken: string,
  kind: 'wallpaper' | 'sticker' = 'wallpaper',
): Promise<string> {
  const boundary = '----PaneSelfAuditBoundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="img.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    TINY_PNG,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await srv.app.inject({
    method: 'POST',
    url: `/api/assets?kind=${kind}`,
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { asset: { id: string } }).asset.id;
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('Final Self-Audit — Server Security, Delivery & Lifecycle Regressions', () => {
  it('HIGH-1: PUT /api/wallpaper/shared dispatches FCM wakeup when held missing_original deliveries are requeued', async () => {
    const fcmCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const srv = await buildApp({
      dataDir: createTmpDir(),
      port: 0,
      fcmAuth: {
        projectId: 'pane-test-fcm',
        staticAccessToken: 'mock-fcm-oauth-token',
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          fcmCalls.push({
            url: String(url),
            body: JSON.parse(String(init?.body ?? '{}')),
          });
          return new Response(JSON.stringify({ name: 'projects/pane-test-fcm/messages/1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch,
      },
    });
    servers.push(srv);

    const alice = await registerUser(srv, 'requeue_alice');
    const bob = await registerUser(srv, 'requeue_bob', 'dev-and-requeue01');
    await makeFriends(srv, alice, bob);

    const devReg = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-and-requeue01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: 'fcm-bob-requeue-token-1234',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devReg.statusCode).toBe(200);

    const paneRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;
    const sendRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(sendRes.statusCode).toBe(200);
    const tempId = (
      sendRes.json() as { result: { devices: Array<{ tempWallpaperId: string }> } }
    ).result.devices[0]!.tempWallpaperId;

    // Device holds back with missing_original
    const holdAck = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-requeue01/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 1,
        status: 'missing_original',
        tempWallpaperId: tempId,
        homeApplied: false,
        lockApplied: false,
      },
    });
    expect(holdAck.statusCode).toBe(200);
    // HIGH-3: missing_original MUST NOT advance last_applied_seq!
    expect((holdAck.json() as { syncState: { lastAppliedSeq: number } }).syncState.lastAppliedSeq).toBe(0);

    const callsBefore = fcmCalls.length;

    // Bob selects/uploads original wallpaper -> MUST dispatch a fresh FCM wakeup to Bob's offline Android device!
    const bobOrig = await uploadImage(srv, bob.tokens.accessToken, 'wallpaper');
    const putShared = await srv.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobOrig, sharingEnabled: true },
    });
    expect(putShared.statusCode).toBe(200);
    expect((putShared.json() as { requeuedPendingCount: number }).requeuedPendingCount).toBe(1);
    expect(fcmCalls.length).toBe(callsBefore + 1);
    const wakeupData = (fcmCalls[fcmCalls.length - 1]!.body.message as { data: Record<string, string> }).data;
    expect(wakeupData.deviceId).toBe('dev-and-requeue01');
    expect(wakeupData.tempWallpaperId).toBe(tempId);
  });

  it('HIGH-2: open unbound Web Browser WS does NOT hijack single-device Android phone or suppress FCM', async () => {
    const fcmCalls: Array<Record<string, unknown>> = [];
    const srv = await buildApp({
      dataDir: createTmpDir(),
      port: 0,
      fcmAuth: {
        projectId: 'pane-test-fcm',
        staticAccessToken: 'mock-fcm-oauth-token',
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          fcmCalls.push(JSON.parse(String(init?.body ?? '{}')));
          return new Response(JSON.stringify({ name: 'projects/pane-test-fcm/messages/2' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch,
      },
    });
    servers.push(srv);
    const address = await srv.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrlBase = address.replace(/^http/, 'ws');

    const alice = await registerUser(srv, 'wsfcm_alice');
    const bobAndroid = await registerUser(srv, 'wsfcm_bob', 'dev-and-wsfcm01');
    await makeFriends(srv, alice, bobAndroid);

    // Bob registers his sleeping Android phone (1 single registered device)
    const devReg = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bobAndroid.tokens.accessToken}` },
      payload: {
        id: 'dev-and-wsfcm01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: 'fcm-bob-sleep-token-9999',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devReg.statusCode).toBe(200);

    // Bob ALSO opens an unbound Web Browser session (different login session, no deviceId)
    const bobWebLogin = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'wsfcm_bob', password: 'StrongPassword123!' },
    });
    expect(bobWebLogin.statusCode).toBe(200);
    const webAccess = (bobWebLogin.json() as { tokens: { accessToken: string } }).tokens.accessToken;
    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${webAccess}` },
      payload: {},
    });
    const ticket = (ticketRes.json() as { ticket: string }).ticket;

    const browserWs = new WebSocket(`${wsUrlBase}/ws?ticket=${encodeURIComponent(ticket)}`);
    const receivedFrames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      browserWs.once('error', reject);
      browserWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (msg.type === 'connected') resolve();
      });
    });

    try {
      const paneRes = await srv.app.inject({
        method: 'POST',
        url: `/api/panes/with-friend/${bobAndroid.user.id}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;

      const sendRes = await srv.app.inject({
        method: 'POST',
        url: `/api/panes/${paneId}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: {},
      });
      expect(sendRes.statusCode).toBe(200);
      // FCM MUST have been dispatched (NOT hijacked by Bob's unbound browser WS!)
      expect(fcmCalls.length).toBe(1);
      expect(
        receivedFrames.some((m) => m.type === 'device_surface_update'),
      ).toBe(false);
    } finally {
      browserWs.close();
    }
  });

  it('HIGH-3 & LOW: rejects cross-device sync-ack tempWallpaperId, preserves last_applied_seq on error, and enforces kind=wallpaper on keep-permanent', async () => {
    const srv = await buildApp({ dataDir: createTmpDir(), port: 0 });
    servers.push(srv);

    const alice = await registerUser(srv, 'ack_alice');
    const bob = await registerUser(srv, 'ack_bob', 'dev-and-ack01');
    await makeFriends(srv, alice, bob);

    for (const devId of ['dev-and-ack01', 'dev-win-ack02']) {
      const r = await srv.app.inject({
        method: 'POST',
        url: '/api/devices/register',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
        payload: {
          id: devId,
          deviceName: devId,
          platform: devId.includes('and') ? 'android' : 'windows',
          supportsWallpaper: true,
        },
      });
      expect(r.statusCode).toBe(200);
    }

    const paneRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;
    const sendRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    const devices = (
      sendRes.json() as { result: { devices: Array<{ deviceId: string; tempWallpaperId: string }> } }
    ).result.devices;
    const androidTempId = devices.find((d) => d.deviceId === 'dev-and-ack01')!.tempWallpaperId;

    // Cross-device tempWallpaperId mismatch MUST be rejected with 403!
    const crossDevAck = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/dev-win-ack02/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 1,
        status: 'synced',
        tempWallpaperId: androidTempId,
      },
    });
    expect(crossDevAck.statusCode).toBe(403);

    // Failed 'error' sync-ack MUST NOT advance last_applied_seq!
    const errAck = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-ack01/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 5,
        status: 'error',
        errorMessage: 'Transient decode error',
      },
    });
    expect(errAck.statusCode).toBe(200);
    expect((errAck.json() as { syncState: { lastAppliedSeq: number } }).syncState.lastAppliedSeq).toBe(0);

    // Valid apply, then keep-permanent with avatar asset (kind='avatar') MUST be rejected with 400!
    const okAck = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-ack01/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 1,
        status: 'synced',
        tempWallpaperId: androidTempId,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(okAck.statusCode).toBe(200);

    const stickerAsset = await uploadImage(srv, bob.tokens.accessToken, 'sticker');
    const badKeep = await srv.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${androidTempId}/keep-permanent`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { permanentAssetId: stickerAsset },
    });
    expect(badKeep.statusCode).toBe(400);
  });

  it('HIGH-4 & RECOVERY CAP: enforces deviceId on logout, blocks stale rotated allDevices logout, and revokes on 3rd recovery attempt', async () => {
    let clockMs = Date.parse('2026-12-23T18:00:00.000Z');
    const srv = await buildApp(
      { dataDir: createTmpDir(), port: 0 },
      { now: () => clockMs },
    );
    servers.push(srv);

    const user = await registerUser(srv, 'logout_bind_u', 'dev-and-bind01');
    const regDev = await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${user.tokens.accessToken}` },
      payload: {
        id: 'dev-and-bind01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        supportsWallpaper: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    // 1. Omitting deviceId on refresh-token-only logout for device-bound token MUST return 401!
    const omittedLogout = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      payload: { refreshToken: user.tokens.refreshToken, allDevices: true },
    });
    expect(omittedLogout.statusCode).toBe(401);

    // 2. Rotate T1 -> T2, then test exact MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS = 2
    const r1 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: user.tokens.refreshToken, deviceId: 'dev-and-bind01' },
    });
    expect(r1.statusCode).toBe(200);
    const t2 = (r1.json() as { tokens: { refreshToken: string } }).tokens.refreshToken;

    clockMs += 2_000;
    const rec1 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: user.tokens.refreshToken, deviceId: 'dev-and-bind01' },
    });
    expect(rec1.statusCode).toBe(200);
    expect((rec1.json() as { tokens: { refreshToken: string } }).tokens.refreshToken).toBe(t2);

    clockMs += 2_000;
    const rec2 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: user.tokens.refreshToken, deviceId: 'dev-and-bind01' },
    });
    expect(rec2.statusCode).toBe(200);
    expect((rec2.json() as { tokens: { refreshToken: string } }).tokens.refreshToken).toBe(t2);

    // 3rd attempt exceeds MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS -> 401 + full reuse revocation!
    clockMs += 2_000;
    const rec3 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: user.tokens.refreshToken, deviceId: 'dev-and-bind01' },
    });
    expect(rec3.statusCode).toBe(401);

    // T2 must now also be revoked by reuse detection
    const t2After = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: t2, deviceId: 'dev-and-bind01' },
    });
    expect(t2After.statusCode).toBe(401);

    // 3. Stale rotated parent token (> 20s old) MUST NOT trigger global allDevices logout
    const login2 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'logout_bind_u', password: 'StrongPassword123!', deviceId: 'dev-and-bind01' },
    });
    expect(login2.statusCode).toBe(200);
    const oldParent = (login2.json() as { tokens: { refreshToken: string } }).tokens.refreshToken;
    const rot2 = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: oldParent, deviceId: 'dev-and-bind01' },
    });
    expect(rot2.statusCode).toBe(200);
    const activeChild = (rot2.json() as { tokens: { refreshToken: string } }).tokens.refreshToken;

    clockMs += 60_000; // Past 20s recovery window
    const staleAllLogout = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      payload: { refreshToken: oldParent, deviceId: 'dev-and-bind01', allDevices: true },
    });
    expect(staleAllLogout.statusCode).toBe(401);

    // Active child session MUST remain alive
    const childStillValid = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: activeChild, deviceId: 'dev-and-bind01' },
    });
    expect(childStillValid.statusCode).toBe(200);
  });

  it('MEDIUM-4: POST /api/users/block declines pending wallpapers BEFORE slow FCM completes', async () => {
    let releaseFcm!: () => void;
    let fcmStarted!: () => void;
    const fcmStartedPromise = new Promise<void>((r) => {
      fcmStarted = r;
    });
    const fcmReleasePromise = new Promise<void>((r) => {
      releaseFcm = r;
    });

    const srv = await buildApp({
      dataDir: createTmpDir(),
      port: 0,
      fcmAuth: {
        projectId: 'pane-test-fcm',
        staticAccessToken: 'mock-fcm-oauth-token',
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { message?: { data?: { type?: string } } };
          if (parsed.message?.data?.type === 'trust_grant_revoked') {
            fcmStarted();
            await fcmReleasePromise;
          }
          return new Response(JSON.stringify({ name: 'projects/pane-test-fcm/messages/3' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch,
      },
    });
    servers.push(srv);

    const alice = await registerUser(srv, 'blk_race_alice');
    const bob = await registerUser(srv, 'blk_race_bob', 'dev-and-blkrace1');
    await makeFriends(srv, alice, bob);
    await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-and-blkrace1',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: 'fcm-blkrace-token-1111',
        supportsWallpaper: true,
      },
    });

    const paneRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;
    const sendRes = await srv.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    const tempId = (
      sendRes.json() as { result: { devices: Array<{ tempWallpaperId: string }> } }
    ).result.devices[0]!.tempWallpaperId;

    // Start blocking Alice -> stalls inside FCM revocation HTTP call
    const blockPromise = srv.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { userId: alice.user.id },
    });
    await fcmStartedPromise;

    // While FCM is still in flight, pending wallpaper MUST already be declined -> confirm-apply MUST return 409!
    const raceConfirm = await srv.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId}/confirm-apply`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });
    expect(raceConfirm.statusCode).toBe(409);

    releaseFcm();
    const blockRes = await blockPromise;
    expect(blockRes.statusCode).toBe(200);
  });

  it('Cycle 2 HIGH: replaying a logout-revoked removed device token returns 401 WITHOUT nuking other healthy devices', async () => {
    const srv = await buildApp({ dataDir: createTmpDir(), port: 0 });
    servers.push(srv);

    // User signs in on Device 1 (Android) and Device 2 (Windows)
    const dev1 = await registerUser(srv, 'multidev_u', 'dev-and-multi01');
    await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${dev1.tokens.accessToken}` },
      payload: {
        id: 'dev-and-multi01',
        deviceName: 'Old Phone',
        platform: 'android',
        supportsWallpaper: true,
      },
    });

    const dev2Login = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        identifier: 'multidev_u',
        password: 'StrongPassword123!',
        deviceName: 'Healthy Windows PC',
        deviceId: 'dev-win-multi02',
      },
    });
    expect(dev2Login.statusCode).toBe(200);
    const dev2Tokens = (
      dev2Login.json() as { tokens: { accessToken: string; refreshToken: string } }
    ).tokens;
    await srv.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${dev2Tokens.accessToken}` },
      payload: {
        id: 'dev-win-multi02',
        deviceName: 'Healthy Windows PC',
        platform: 'windows',
        supportsWallpaper: true,
      },
    });

    // User removes Old Phone from Windows PC (revokes Old Phone tokens with reason = 'logout')
    const delRes = await srv.app.inject({
      method: 'DELETE',
      url: '/api/devices/dev-and-multi01',
      headers: { authorization: `Bearer ${dev2Tokens.accessToken}` },
    });
    expect(delRes.statusCode).toBe(200);

    // Old Phone wakes up later and tries to refresh its logout-revoked token -> MUST return 401...
    const staleRefresh = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: dev1.tokens.refreshToken,
        deviceId: 'dev-and-multi01',
      },
    });
    expect(staleRefresh.statusCode).toBe(401);

    // ...AND Healthy Windows PC MUST remain completely signed in (access + refresh both work)!
    const pcMe = await srv.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${dev2Tokens.accessToken}` },
    });
    expect(pcMe.statusCode).toBe(200);

    const pcRefresh = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: dev2Tokens.refreshToken,
        deviceId: 'dev-win-multi02',
      },
    });
    expect(pcRefresh.statusCode).toBe(200);
  });
});
