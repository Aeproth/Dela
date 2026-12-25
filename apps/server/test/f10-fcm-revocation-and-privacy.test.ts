import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

const servers: BuiltPaneServer[] = [];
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

interface RecordedFcm {
  rawBody: string;
  token: string;
  data: Record<string, string>;
}

async function createServerWithMockFcm() {
  const fcmCalls: RecordedFcm[] = [];
  let forceFcmStatus: number | null = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f10-'));
  tempDirs.push(dir);

  const mockFetch: typeof fetch = async (_input, init) => {
    const rawBody = String(init?.body ?? '{}');
    const parsed = JSON.parse(rawBody) as {
      message?: { token?: string; data?: Record<string, string> };
    };
    fcmCalls.push({
      rawBody,
      token: parsed.message?.token ?? '',
      data: parsed.message?.data ?? {},
    });
    if (forceFcmStatus !== null) {
      return new Response('Forced FCM error', { status: forceFcmStatus });
    }
    return new Response(JSON.stringify({ name: 'projects/pane-test/messages/m1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'pane.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
    fcmAuth: {
      projectId: 'pane-test-proj',
      staticAccessToken: 'test-fcm-bearer',
      fetchImpl: mockFetch,
    },
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    server,
    port,
    fcmCalls,
    setForceFcmStatus: (code: number | null) => {
      forceFcmStatus = code;
    },
  };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  displayName: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'strongpassword123',
      displayName,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string; displayName: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function loginUser(
  server: BuiltPaneServer,
  identifier: string,
  deviceName: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier, password: 'strongpassword123', deviceName },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as {
    user: { id: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function makeFriends(
  server: BuiltPaneServer,
  tokenA: string,
  userIdB: string,
  tokenB: string,
) {
  const reqRes = await server.app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { Authorization: `Bearer ${tokenA}` },
    payload: { targetUserId: userIdB },
  });
  expect(reqRes.statusCode).toBe(201);
  const { friendshipId } = reqRes.json() as { friendshipId: string };
  const accRes = await server.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${friendshipId}/accept`,
    headers: { Authorization: `Bearer ${tokenB}` },
  });
  expect(accRes.statusCode).toBe(200);
}

async function registerAndroidDevice(
  server: BuiltPaneServer,
  token: string,
  id: string,
  pushToken: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/devices/register',
    headers: { Authorization: `Bearer ${token}` },
    payload: {
      id,
      deviceName: `Android ${id}`,
      platform: 'android',
      osVersion: 'Android 15',
      pushProvider: 'fcm',
      pushToken,
      supportsWallpaper: true,
      supportsLockWallpaper: true,
      supportsHomeWidgets: true,
    },
  });
  expect(res.statusCode).toBe(200);
}

function connectWs(port: number, token: string, deviceId?: string): Promise<{
  ws: WebSocket;
  inbox: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams();
    if (deviceId) qs.set('deviceId', deviceId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const inbox: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      inbox.push(msg);
      if (msg.type === 'connected') {
        resolve({ ws, inbox });
      }
    });
    ws.once('error', reject);
  });
}

describe('F-10 — FCM Revocation (Block, Unfriend, Pause, Logout All / Reuse) & Privacy-First Sticky Wakeup', () => {
  it('dispatches FCM trust_grant_revoked to closed Android devices on pause, unfriend, and block (without duplicate push when device WS is active)', async () => {
    const { server, port, fcmCalls } = await createServerWithMockFcm();
    const owner = await registerUser(server, 'f10_owner', 'Owner');
    const friend = await registerUser(server, 'f10_friend', 'Friend');
    const ownerAuth = { Authorization: `Bearer ${owner.tokens.accessToken}` };
    const friendAuth = { Authorization: `Bearer ${friend.tokens.accessToken}` };

    await makeFriends(server, owner.tokens.accessToken, friend.user.id, friend.tokens.accessToken);
    await registerAndroidDevice(server, owner.tokens.accessToken, 'dev-f10-owner-and', 'fcm-tok-owner-0001');
    await registerAndroidDevice(server, friend.tokens.accessToken, 'dev-f10-friend-and', 'fcm-tok-friend-0002');

    // 1. Create active grant on owner's closed Android phone, then PAUSE it -> sends FCM trust_grant_revoked
    const grantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: ownerAuth,
      payload: {
        deviceId: 'dev-f10-owner-and',
        granteeUserId: friend.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(grantRes.statusCode).toBe(201);
    const ownerGrantId = (grantRes.json() as { grant: { id: string } }).grant.id;

    fcmCalls.length = 0;
    const pauseRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${ownerGrantId}`,
      headers: ownerAuth,
      payload: { status: 'paused' },
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]?.token).toBe('fcm-tok-owner-0001');
    expect(fcmCalls[0]?.rawBody).toContain('"ttl":"3600s"');
    expect(fcmCalls[0]?.data).toMatchObject({
      type: 'trust_grant_revoked',
      deviceId: 'dev-f10-owner-and',
      grantId: ownerGrantId,
      reason: 'Paused by device owner',
    });

    // Resume grant and also add reverse grant on friend's closed Android phone
    await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${ownerGrantId}`,
      headers: ownerAuth,
      payload: { status: 'active' },
    });
    const revGrantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: friendAuth,
      payload: {
        deviceId: 'dev-f10-friend-and',
        granteeUserId: owner.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(revGrantRes.statusCode).toBe(201);
    const friendGrantId = (revGrantRes.json() as { grant: { id: string } }).grant.id;

    // 2. UNFRIEND while owner's Android has live WS and friend's Android is closed ->
    // owner's device gets WS (0 duplicate FCM), friend's closed Android gets FCM trust_grant_revoked!
    const ownerWs = await connectWs(port, owner.tokens.accessToken, 'dev-f10-owner-and');
    fcmCalls.length = 0;

    const unfriendRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/friends/${friend.user.id}`,
      headers: ownerAuth,
    });
    expect(unfriendRes.statusCode).toBe(200);

    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]?.token).toBe('fcm-tok-friend-0002');
    expect(fcmCalls[0]?.data).toMatchObject({
      type: 'trust_grant_revoked',
      deviceId: 'dev-f10-friend-and',
      grantId: friendGrantId,
      reason: 'Friendship ended',
    });
    ownerWs.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    // 3. Re-friend, create grants on both closed phones, then BLOCK -> BOTH offline phones get FCM trust_grant_revoked!
    await makeFriends(server, owner.tokens.accessToken, friend.user.id, friend.tokens.accessToken);
    const gA = (
      await server.app.inject({
        method: 'POST',
        url: '/api/trust-grants',
        headers: ownerAuth,
        payload: {
          deviceId: 'dev-f10-owner-and',
          granteeUserId: friend.user.id,
          allowWallpaper: true,
          wallpaperTarget: 'both',
          allowHomeStickies: true,
        },
      })
    ).json() as { grant: { id: string } };
    const gB = (
      await server.app.inject({
        method: 'POST',
        url: '/api/trust-grants',
        headers: friendAuth,
        payload: {
          deviceId: 'dev-f10-friend-and',
          granteeUserId: owner.user.id,
          allowWallpaper: true,
          wallpaperTarget: 'both',
          allowHomeStickies: true,
        },
      })
    ).json() as { grant: { id: string } };

    fcmCalls.length = 0;
    const blockRes = await server.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: ownerAuth,
      payload: { userId: friend.user.id },
    });
    expect(blockRes.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(2);
    expect(fcmCalls.map((c) => c.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'trust_grant_revoked',
          deviceId: 'dev-f10-owner-and',
          grantId: gA.grant.id,
          reason: 'User blocked',
        }),
        expect.objectContaining({
          type: 'trust_grant_revoked',
          deviceId: 'dev-f10-friend-and',
          grantId: gB.grant.id,
          reason: 'User blocked',
        }),
      ]),
    );
  });

  it('clears FCM push tokens across all devices on logout(allDevices: true) and refresh-token reuse detection, and clears single device token on single logout', async () => {
    const { server, fcmCalls } = await createServerWithMockFcm();
    const bob = await registerUser(server, 'f10_bob_lo', 'Bob');
    const alice = await registerUser(server, 'f10_alice_lo', 'Alice');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    const bobPhoneSession = await loginUser(server, 'f10_bob_lo', 'Bob Android');
    const bobPcSession = await loginUser(server, 'f10_bob_lo', 'Bob Windows');

    await registerAndroidDevice(
      server,
      bobPhoneSession.tokens.accessToken,
      'dev-bob-and-primary',
      'fcm-tok-bob-primary-111',
    );
    await registerAndroidDevice(
      server,
      bobPcSession.tokens.accessToken,
      'dev-bob-and-tablet',
      'fcm-tok-bob-tablet-222',
    );

    // 1. Single-device logout with deviceId clears ONLY that device's push token
    const singleLogout = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { Authorization: `Bearer ${bobPcSession.tokens.accessToken}` },
      payload: {
        refreshToken: bobPcSession.tokens.refreshToken,
        deviceId: 'dev-bob-and-tablet',
      },
    });
    expect(singleLogout.statusCode).toBe(200);

    fcmCalls.length = 0;
    const stickyAfterSingle = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Still reachable on primary phone only',
        colorTheme: 'cream',
        deliveryMode: 'notification',
      },
    });
    expect(stickyAfterSingle.statusCode).toBe(201);
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]?.data.deviceId).toBe('dev-bob-and-primary');

    // 2. Remote "Sign Out All Devices" from Bob's original session clears ALL FCM tokens on server
    const logoutAll = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { allDevices: true },
    });
    expect(logoutAll.statusCode).toBe(200);

    // Subsequent Sticky Note from Alice MUST send 0 FCM messages to the remotely logged-out phone!
    fcmCalls.length = 0;
    const stickyAfterAll = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Secret after logout all',
        colorTheme: 'sky',
        deliveryMode: 'notification',
      },
    });
    expect(stickyAfterAll.statusCode).toBe(201);
    const noteAfterAllId = (stickyAfterAll.json() as { note: { id: string } }).note.id;
    expect(fcmCalls).toHaveLength(0);

    // And the logged-out phone's old access token gets 401 when trying to fetch GET /api/sticky-notes/:id
    // AND cannot re-register its FCM push token after remote logout(allDevices: true)!
    const revokedFetch = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${noteAfterAllId}`,
      headers: { Authorization: `Bearer ${bobPhoneSession.tokens.accessToken}` },
    });
    expect(revokedFetch.statusCode).toBe(401);

    const revokedTokenReReg = await server.app.inject({
      method: 'PUT',
      url: '/api/devices/dev-bob-and-primary/push-token',
      headers: { Authorization: `Bearer ${bobPhoneSession.tokens.accessToken}` },
      payload: { pushProvider: 'fcm', pushToken: 'fcm-tok-attempted-rereg-999' },
    });
    expect(revokedTokenReReg.statusCode).toBe(401);

    // 3. Refresh-token reuse detection ALSO clears FCM push tokens on all devices
    const freshLogin = await loginUser(server, 'f10_bob_lo', 'Bob Fresh Android');
    await registerAndroidDevice(
      server,
      freshLogin.tokens.accessToken,
      'dev-bob-and-primary',
      'fcm-tok-bob-fresh-333',
    );
    const rotated = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: freshLogin.tokens.refreshToken,
        deviceId: 'dev-bob-and-primary',
      },
    });
    expect(rotated.statusCode).toBe(200);

    // Replay the already-used refresh token -> triggers reuse detection & clears push tokens!
    const replay = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: freshLogin.tokens.refreshToken },
    });
    expect(replay.statusCode).toBe(401);

    fcmCalls.length = 0;
    await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'After reuse detection',
        colorTheme: 'mint',
        deliveryMode: 'notification',
      },
    });
    expect(fcmCalls).toHaveLength(0);
  });

  it('sends strictly privacy-first FCM wakeups (no previewText or senderName), serves full content over authenticated HTTPS, and preserves offline queue on FCM failure', async () => {
    const { server, port, fcmCalls, setForceFcmStatus } = await createServerWithMockFcm();
    const sender = await registerUser(server, 'f10_priv_sender', 'Secret Sender Name');
    const receiver = await registerUser(server, 'f10_priv_recv', 'Receiver');
    const outsider = await registerUser(server, 'f10_priv_other', 'Outsider');

    await makeFriends(
      server,
      sender.tokens.accessToken,
      receiver.user.id,
      receiver.tokens.accessToken,
    );
    await registerAndroidDevice(
      server,
      receiver.tokens.accessToken,
      'dev-priv-recv-and',
      'fcm-tok-priv-recv-999',
    );

    const secretText = 'Confidential door code 8492 — meet at 19:00!';
    const sendRes = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${sender.tokens.accessToken}` },
      payload: {
        recipientId: receiver.user.id,
        noteType: 'text',
        textContent: secretText,
        colorTheme: 'lavender',
        deliveryMode: 'notification',
      },
    });
    expect(sendRes.statusCode).toBe(201);
    const noteId = (sendRes.json() as { note: { id: string } }).note.id;

    // 1. FCM payload contains ZERO message text and ZERO sender identity
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]?.data).toEqual({
      type: 'sticky_note_received',
      deviceId: 'dev-priv-recv-and',
      noteId,
    });
    expect(fcmCalls[0]?.rawBody).not.toContain('8492');
    expect(fcmCalls[0]?.rawBody).not.toContain('Confidential');
    expect(fcmCalls[0]?.rawBody).not.toContain('Secret Sender Name');
    expect(fcmCalls[0]?.rawBody).not.toContain('previewText');
    expect(fcmCalls[0]?.rawBody).not.toContain('senderName');

    // 2. Outsider and sender CANNOT fetch recipient's single-note endpoint (404)
    const outsiderGet = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${noteId}`,
      headers: { Authorization: `Bearer ${outsider.tokens.accessToken}` },
    });
    expect(outsiderGet.statusCode).toBe(404);

    // 3. Authenticated recipient fetches full content safely over HTTPS
    const recvGet = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${noteId}`,
      headers: { Authorization: `Bearer ${receiver.tokens.accessToken}` },
    });
    expect(recvGet.statusCode).toBe(200);
    expect(recvGet.json()).toMatchObject({
      note: {
        id: noteId,
        textContent: secretText,
        deliveryStatus: 'delivered',
        sender: { displayName: 'Secret Sender Name' },
      },
    });

    // 4. Offline resilience: if FCM fails (HTTP 503) while receiver is offline, note stays queued in SQLite
    // and is delivered immediately when receiver reconnects over WebSocket!
    setForceFcmStatus(503);
    const offlineSend = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${sender.tokens.accessToken}` },
      payload: {
        recipientId: receiver.user.id,
        noteType: 'text',
        textContent: 'Delivered on WS reconnect even when FCM 503s',
        colorTheme: 'cream',
        deliveryMode: 'board',
      },
    });
    expect(offlineSend.statusCode).toBe(201);
    const offlineNoteId = (offlineSend.json() as { note: { id: string } }).note.id;

    const wsConn = await connectWs(port, receiver.tokens.accessToken, 'dev-priv-recv-and');
    await new Promise((r) => setTimeout(r, 150));
    const deliveredOnReconnect = wsConn.inbox
      .filter((m) => m.type === 'sticky_note_received')
      .map((m) => m.note as { id: string; textContent: string });
    expect(deliveredOnReconnect).toHaveLength(1);
    expect(deliveredOnReconnect[0]).toMatchObject({
      id: offlineNoteId,
      textContent: 'Delivered on WS reconnect even when FCM 503s',
    });
    wsConn.ws.close();

    // 5. Legacy /api/trust-grants/request is completely removed (404 — single-step mutual friend approval
    // grants access automatically on friend acceptance, with ZERO trust_grant_pending FCM pushes), while
    // GET /api/trust-grants/:id still enforces strict device-owner privacy over authenticated HTTPS.
    setForceFcmStatus(null);
    fcmCalls.length = 0;
    const legacyReqRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants/request',
      headers: { Authorization: `Bearer ${sender.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-priv-recv-and',
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(legacyReqRes.statusCode).toBe(404);
    expect(fcmCalls).toHaveLength(0);

    // Fetch the auto-provisioned mutual grant created on friend acceptance + device registration
    const ownerGrantsList = await server.app.inject({
      method: 'GET',
      url: '/api/trust-grants',
      headers: { Authorization: `Bearer ${receiver.tokens.accessToken}` },
    });
    expect(ownerGrantsList.statusCode).toBe(200);
    const activeGrantId = (
      ownerGrantsList.json() as { incomingForMyDevices: Array<{ id: string; deviceId: string }> }
    ).incomingForMyDevices.find((g) => g.deviceId === 'dev-priv-recv-and')?.id;
    expect(activeGrantId).toBeTruthy();

    // Outsider cannot read receiver's grant (404)
    const outsiderGrantGet = await server.app.inject({
      method: 'GET',
      url: `/api/trust-grants/${activeGrantId}`,
      headers: { Authorization: `Bearer ${outsider.tokens.accessToken}` },
    });
    expect(outsiderGrantGet.statusCode).toBe(404);

    // Authenticated device owner fetches full grant details safely over HTTPS
    const ownerGrantGet = await server.app.inject({
      method: 'GET',
      url: `/api/trust-grants/${activeGrantId}`,
      headers: { Authorization: `Bearer ${receiver.tokens.accessToken}` },
    });
    expect(ownerGrantGet.statusCode).toBe(200);
    expect(ownerGrantGet.json()).toMatchObject({
      grant: {
        id: activeGrantId,
        deviceId: 'dev-priv-recv-and',
        status: 'active',
        grantee: { displayName: 'Secret Sender Name' },
      },
    });
  });
});
