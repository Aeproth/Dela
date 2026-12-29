import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { FcmAuthProvider } from '../src/push/fcm-auth.js';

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

function createTestRsaServiceAccount() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKey,
    serviceAccount: {
      project_id: 'dela-test-proj',
      client_email: 'dela-push@dela-test-proj.iam.gserviceaccount.com',
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  };
}

async function createServer(
  fcmAuth?: ConstructorParameters<typeof FcmAuthProvider>[0],
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-fcm-test-'));
  tempDirs.push(dir);
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
    fcmAuth,
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function registerUser(
  server: BuiltDelaServer,
  username: string,
  displayName: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@dela.test`,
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

function connectWs(port: number, token: string, deviceId: string): Promise<{
  ws: WebSocket;
  inbox: Array<Record<string, unknown>>;
  waitFor: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?deviceId=${encodeURIComponent(deviceId)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const inbox: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      pred: (m: Record<string, unknown>) => boolean;
      res: (m: Record<string, unknown>) => void;
      t: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          clearTimeout(w.t);
          w.res(msg);
          waiters.splice(i, 1);
        }
      }
    });

    const waitFor = (
      pred: (m: Record<string, unknown>) => boolean,
      timeoutMs = 3000,
    ) => {
      const existing = inbox.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((res, rej) => {
        const t = setTimeout(() => rej(new Error('WS waitFor timeout')), timeoutMs);
        waiters.push({ pred, res, t });
      });
    };

    ws.once('open', async () => {
      try {
        await waitFor((m) => m.type === 'connected');
        resolve({ ws, inbox, waitFor });
      } catch (err) {
        reject(err);
      }
    });
    ws.once('error', reject);
  });
}

describe('Cross-Network Internet Delivery via FCM HTTP v1 & Unified LAN/Internet Sync', () => {
  it('signs valid RS256 Google OAuth2 Service Account JWTs, caches access tokens, and refreshes on 401', async () => {
    const { publicKey, serviceAccount } = createTestRsaServiceAccount();
    let oauthCalls = 0;
    let fakeNow = 1_750_000_000_000;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      expect(url).toBe('https://oauth2.googleapis.com/token');
      oauthCalls += 1;

      const body = new URLSearchParams(String(init?.body ?? ''));
      expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      const assertion = body.get('assertion') ?? '';
      const [h, p, sig] = assertion.split('.');
      expect(h && p && sig).toBeTruthy();

      // Verify genuine RS256 signature with the generated public key
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(`${h}.${p}`);
      verifier.end();
      const sigBuf = Buffer.from(sig!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      expect(verifier.verify(publicKey, sigBuf)).toBe(true);

      const claims = JSON.parse(
        Buffer.from(p!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
      ) as { iss: string; scope: string; aud: string };
      expect(claims.iss).toBe(serviceAccount.client_email);
      expect(claims.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');

      return new Response(
        JSON.stringify({ access_token: `ya29.token-${oauthCalls}`, expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const provider = new FcmAuthProvider({
      serviceAccount,
      fetchImpl: mockFetch,
      nowMs: () => fakeNow,
    });

    expect(provider.isConfigured()).toBe(true);
    expect(provider.authMode()).toBe('service_account');

    const t1 = await provider.getAccessToken();
    const t2 = await provider.getAccessToken();
    expect(t1).toBe('ya29.token-1');
    expect(t2).toBe('ya29.token-1');
    expect(oauthCalls).toBe(1);

    // Advance past refresh buffer -> fetches fresh token
    fakeNow += 3500 * 1000;
    const t3 = await provider.getAccessToken();
    expect(t3).toBe('ya29.token-2');
    expect(oauthCalls).toBe(2);

    // Explicit invalidation (e.g. on 401) -> refreshes immediately
    provider.invalidate();
    const t4 = await provider.getAccessToken();
    expect(t4).toBe('ya29.token-3');
    expect(oauthCalls).toBe(3);
  });

  it('delivers PC <-> Android across networks: closed app FCM push, offline queue + reconnect catch-up, and zero double delivery', async () => {
    const { serviceAccount } = createTestRsaServiceAccount();
    const fcmSentMessages: Array<Record<string, unknown>> = [];
    let fcmMode: 'ok' | 'fail_503' | 'retry_401_once' = 'ok';
    let failed401Once = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({ access_token: 'ya29.live-fcm-bearer', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('fcm.googleapis.com/v1/projects/dela-test-proj/messages:send')) {
        if (fcmMode === 'retry_401_once' && !failed401Once) {
          failed401Once = true;
          return new Response('Unauthorized', { status: 401 });
        }
        if (fcmMode === 'fail_503') {
          return new Response('Service Unavailable', { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fcmSentMessages.push(parsed);
        return new Response(JSON.stringify({ name: 'projects/dela-test-proj/messages/m1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected external fetch URL: ${url}`);
    };

    const { server, port } = await createServer({
      serviceAccount,
      fetchImpl: mockFetch,
    });

    // Health honestly reports FCM configured
    const health = (await server.app.inject({ method: 'GET', url: '/api/health' })).json() as {
      push: { fcmConfigured: boolean };
    };
    expect(health.push.fcmConfigured).toBe(true);

    const pcUser = await registerUser(server, 'pc_net_a', 'PC User');
    const phoneUser = await registerUser(server, 'android_net_b', 'Phone User');
    const pcAuth = { Authorization: `Bearer ${pcUser.tokens.accessToken}` };
    const phoneAuth = { Authorization: `Bearer ${phoneUser.tokens.accessToken}` };

    // Become friends
    const fr = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: pcAuth,
        payload: { targetUserId: phoneUser.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: phoneAuth,
    });

    // Register PC (Windows) and Android (with FCM token registered via dedicated PUT endpoint)
    const winDeviceId = 'dev-win-crossnet-01';
    const andDeviceId = 'dev-and-crossnet-01';
    const fcmToken = 'fcm-token-oneplus9-valid-1234567890';

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: pcAuth,
      payload: {
        id: winDeviceId,
        deviceName: 'Windows PC',
        platform: 'windows',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
      },
    });

    const andRegRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: phoneAuth,
      payload: {
        id: andDeviceId,
        deviceName: 'OnePlus 9',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(andRegRes.statusCode).toBe(200);
    expect(andRegRes.json().pushCapabilities.fcmConfigured).toBe(true);

    const tokenRes = await server.app.inject({
      method: 'PUT',
      url: `/api/devices/${andDeviceId}/push-token`,
      headers: phoneAuth,
      payload: { pushProvider: 'fcm', pushToken: fcmToken },
    });
    expect(tokenRes.statusCode).toBe(200);
    expect(tokenRes.json().device.pushProvider).toBe('fcm');
    expect(tokenRes.json().device.hasPushToken).toBe(true);

    // Create shared Dela & add phoneUser
    const dela = (
      await server.app.inject({
        method: 'POST',
        url: '/api/delas',
        headers: pcAuth,
        payload: {
          title: 'Cross-Network Board',
          kind: 'blank',
          wallpaperTarget: 'both',
          aspectRatio: '9:16',
        },
      })
    ).json().dela as { id: string };

    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/members`,
      headers: pcAuth,
      payload: { userId: phoneUser.user.id, role: 'editor', canChangeWallpaper: true },
    });

    // 1) PC sends first Send Dela while Android app is COMPLETELY CLOSED (no WS connected)
    // Single-step mutual friend approval means accepting the friend request already granted access —
    // NO second awaiting_approval prompt or trust_grant_pending push!
    const firstSend = (
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/send`,
        headers: pcAuth,
        payload: { recipientUserId: phoneUser.user.id },
      })
    ).json().result;
    expect(firstSend.status).toBe('sent');
    expect(firstSend.requestedApprovalCount).toBe(0);
    expect(firstSend.deliveredLiveCount).toBe(1);
    // Verify Android receives a high-priority FCM device_surface_update wakeup immediately!
    expect(fcmSentMessages).toHaveLength(1);
    const initialWakeFcm = fcmSentMessages[0]!.message as {
      token: string;
      data: Record<string, string>;
    };
    expect(initialWakeFcm.token).toBe(fcmToken);
    expect(initialWakeFcm.data.type).toBe('device_surface_update');
    expect(initialWakeFcm.data.deviceId).toBe(andDeviceId);
    fcmSentMessages.length = 0; // reset before testing normal Send Dela with ops

    // 2) PC draws and presses Send Dela while Android is CLOSED on another network (tests 401 retry too!)
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/ops`,
      headers: pcAuth,
      payload: {
        ops: [
          {
            opId: 'fcm-op-1',
            clientOpId: 'fcm-c-1',
            opType: 'add_object',
            targetObjectId: 'stroke-net-1',
            payload: {
              object: {
                id: 'stroke-net-1',
                type: 'stroke',
                authorId: pcUser.user.id,
                brush: 'pen',
                color: '#ffffff',
                size: 0.015,
                opacity: 1,
                points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }],
                x: 0,
                y: 0,
                scale: 1,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });

    fcmMode = 'retry_401_once';
    const sendClosed = (
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/send`,
        headers: pcAuth,
        payload: { recipientUserId: phoneUser.user.id },
      })
    ).json().result;
    fcmMode = 'ok';

    expect(sendClosed.status).toBe('sent');
    expect(sendClosed.devices[0].transport).toBe('fcm');
    expect(failed401Once).toBe(true);
    expect(fcmSentMessages).toHaveLength(1);
    const wakeupMsg = fcmSentMessages[0]!.message as {
      token: string;
      android: { priority: string; collapse_key: string };
      data: Record<string, string>;
    };
    expect(wakeupMsg.token).toBe(fcmToken);
    expect(wakeupMsg.android.priority).toBe('HIGH');
    expect(wakeupMsg.android.collapse_key).toBe(`dela_${dela.id}`);
    expect(wakeupMsg.data.type).toBe('device_surface_update');
    expect(wakeupMsg.data.deviceId).toBe(andDeviceId);
    expect(wakeupMsg.data.delaId).toBe(dela.id);
    expect(wakeupMsg.data.seq).toBe('1');
    expect(wakeupMsg.data.syncUpdatedAt).toBeTruthy();

    // Android WorkManager wakes up from FCM, fetches /pending-sync, fetches /surface, applies, and sends /sync-ack
    const pending1 = (
      await server.app.inject({
        method: 'GET',
        url: `/api/devices/${andDeviceId}/pending-sync`,
        headers: phoneAuth,
      })
    ).json().pending as Array<{ delaId: string; currentSeq: number; pendingUpdatedAt: string }>;
    expect(pending1).toHaveLength(1);
    expect(pending1[0]!.pendingUpdatedAt).toBe(wakeupMsg.data.syncUpdatedAt);

    const ack1 = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${andDeviceId}/sync-ack`,
      headers: phoneAuth,
      payload: {
        delaId: dela.id,
        appliedSeq: pending1[0]!.currentSeq,
        status: 'synced',
        syncMarker: pending1[0]!.pendingUpdatedAt,
      },
    });
    expect(ack1.statusCode).toBe(200);

    // Duplicate fetch after ack returns EMPTY (zero double delivery!)
    const pendingAfterAck = (
      await server.app.inject({
        method: 'GET',
        url: `/api/devices/${andDeviceId}/pending-sync`,
        headers: phoneAuth,
      })
    ).json().pending;
    expect(pendingAfterAck).toHaveLength(0);

    // 3) ZERO DOUBLE DELIVERY when Android IS connected over live WS: WS delivers, FCM is NOT called!
    const wsPhone = await connectWs(port, phoneUser.tokens.accessToken, andDeviceId);
    fcmSentMessages.length = 0;

    const sendWhileLive = (
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/send`,
        headers: pcAuth,
        payload: { recipientUserId: phoneUser.user.id },
      })
    ).json().result;
    expect(sendWhileLive.status).toBe('sent');
    expect(sendWhileLive.devices[0].transport).toBe('lan_ws');
    expect(fcmSentMessages).toHaveLength(0); // Never double-pushes over FCM when WS already delivered!
    const wsEvt = await wsPhone.waitFor((m) => m.type === 'device_surface_update');
    expect(wsEvt.delaId).toBe(dela.id);
    expect(wsEvt.syncUpdatedAt).toBeTruthy();

    await server.app.inject({
      method: 'POST',
      url: `/api/devices/${andDeviceId}/sync-ack`,
      headers: phoneAuth,
      payload: {
        delaId: dela.id,
        appliedSeq: Number(wsEvt.seq),
        status: 'synced',
        syncMarker: String(wsEvt.syncUpdatedAt),
      },
    });
    wsPhone.ws.close();
    await new Promise((r) => setTimeout(r, 120));

    // 4) OFFLINE PHONE + FAILED PUSH -> stays pending on server, coalesces to latest seq on reconnect!
    fcmMode = 'fail_503';
    for (const n of [2, 3]) {
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/ops`,
        headers: pcAuth,
        payload: {
          ops: [
            {
              opId: `fcm-op-${n}`,
              clientOpId: `fcm-c-${n}`,
              opType: 'add_object',
              targetObjectId: `stroke-net-${n}`,
              payload: {
                object: {
                  id: `stroke-net-${n}`,
                  type: 'stroke',
                  authorId: pcUser.user.id,
                  brush: 'marker',
                  color: '#0071e3',
                  size: 0.02,
                  opacity: 1,
                  points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }],
                  x: 0,
                  y: 0,
                  scale: 1,
                  rotation: 0,
                  deleted: false,
                },
              },
            },
          ],
        },
      });
      const queuedRes = (
        await server.app.inject({
          method: 'POST',
          url: `/api/delas/${dela.id}/send`,
          headers: pcAuth,
          payload: { recipientUserId: phoneUser.user.id },
        })
      ).json().result;
      expect(queuedRes.status).toBe('queued_offline');
    }

    // Phone comes back online and catches up ONCE with latest seq=3
    const coalescedPending = (
      await server.app.inject({
        method: 'GET',
        url: `/api/devices/${andDeviceId}/pending-sync`,
        headers: phoneAuth,
      })
    ).json().pending as Array<{ currentSeq: number; pendingUpdatedAt: string }>;
    expect(coalescedPending).toHaveLength(1);
    expect(coalescedPending[0]!.currentSeq).toBe(3);

    await server.app.inject({
      method: 'POST',
      url: `/api/devices/${andDeviceId}/sync-ack`,
      headers: phoneAuth,
      payload: {
        delaId: dela.id,
        appliedSeq: 3,
        status: 'synced',
        syncMarker: coalescedPending[0]!.pendingUpdatedAt,
      },
    });
    expect(
      (
        await server.app.inject({
          method: 'GET',
          url: `/api/devices/${andDeviceId}/pending-sync`,
          headers: phoneAuth,
        })
      ).json().pending,
    ).toHaveLength(0);

    // 5) Reverse direction: Android sends to PC across networks (online WS, immediate mutual permission)
    const wsPc = await connectWs(port, pcUser.tokens.accessToken, winDeviceId);
    const revLive = (
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/send`,
        headers: phoneAuth,
        payload: { recipientUserId: pcUser.user.id },
      })
    ).json().result;
    expect(revLive.status).toBe('sent');
    expect(revLive.requestedApprovalCount).toBe(0);
    const pcEvt = await wsPc.waitFor((m) => m.type === 'device_surface_update');
    expect(pcEvt.deviceId).toBe(winDeviceId);
    expect(pcEvt.delaId).toBe(dela.id);
    wsPc.ws.close();
  });

  it('preserves pending state if a newer Send Dela arrives while device is still acknowledging an older syncMarker', async () => {
    const { server } = await createServer();
    const alice = await registerUser(server, 'race_alice', 'Alice');
    const bob = await registerUser(server, 'race_bob', 'Bob');
    const aliceAuth = { Authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { Authorization: `Bearer ${bob.tokens.accessToken}` };

    const fr = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: aliceAuth,
        payload: { targetUserId: bob.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: bobAuth,
    });

    const devId = 'dev-and-race-test-01';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: bobAuth,
      payload: {
        id: devId,
        deviceName: 'Bob Phone',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    const dela = (
      await server.app.inject({
        method: 'POST',
        url: '/api/delas',
        headers: aliceAuth,
        payload: { title: 'Race Test', kind: 'blank', wallpaperTarget: 'both', aspectRatio: '9:16' },
      })
    ).json().dela as { id: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/members`,
      headers: aliceAuth,
      payload: { userId: bob.user.id, role: 'editor', canChangeWallpaper: true },
    });

    await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: bobAuth,
      payload: {
        deviceId: devId,
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedDelaId: dela.id,
      },
    });

    // Send #1 -> marker T1
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    const p1 = (
      await server.app.inject({
        method: 'GET',
        url: `/api/devices/${devId}/pending-sync`,
        headers: bobAuth,
      })
    ).json().pending as Array<{ pendingUpdatedAt: string }>;
    const markerT1 = p1[0]!.pendingUpdatedAt;

    // Send #2 arrives BEFORE Bob acks T1 -> monotonic marker T2 !== T1
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    const p2 = (
      await server.app.inject({
        method: 'GET',
        url: `/api/devices/${devId}/pending-sync`,
        headers: bobAuth,
      })
    ).json().pending as Array<{ pendingUpdatedAt: string }>;
    const markerT2 = p2[0]!.pendingUpdatedAt;
    expect(markerT2).not.toBe(markerT1);

    // Bob finishes rendering T1 and sends stale syncMarker=T1 -> server MUST keep status='pending' for T2!
    const ackStale = (
      await server.app.inject({
        method: 'POST',
        url: `/api/devices/${devId}/sync-ack`,
        headers: bobAuth,
        payload: { delaId: dela.id, appliedSeq: 0, status: 'synced', syncMarker: markerT1 },
      })
    ).json().syncState;
    expect(ackStale.status).toBe('pending');
    expect(ackStale.updatedAt).toBe(markerT2);

    // Now Bob renders T2 and acks syncMarker=T2 -> flips cleanly to 'synced'
    const ackCurrent = (
      await server.app.inject({
        method: 'POST',
        url: `/api/devices/${devId}/sync-ack`,
        headers: bobAuth,
        payload: { delaId: dela.id, appliedSeq: 0, status: 'synced', syncMarker: markerT2 },
      })
    ).json().syncState;
    expect(ackCurrent.status).toBe('synced');
  });

  it('enforces push token ownership, prevents cross-account token leaks, cleans UNREGISTERED 404 tokens, and pushes revocations', async () => {
    const { serviceAccount } = createTestRsaServiceAccount();
    let fcmReplyStatus = 404;
    const fcmPayloads: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({ access_token: 'ya29.sec-token', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      fcmPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (fcmReplyStatus === 404) {
        return new Response(
          JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ name: 'projects/dela-test-proj/messages/ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const { server } = await createServer({ serviceAccount, fetchImpl: mockFetch });
    const owner = await registerUser(server, 'tok_owner', 'Owner');
    const friend = await registerUser(server, 'tok_friend', 'Friend');
    const ownerAuth = { Authorization: `Bearer ${owner.tokens.accessToken}` };
    const friendAuth = { Authorization: `Bearer ${friend.tokens.accessToken}` };

    const fr = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: friendAuth,
        payload: { targetUserId: owner.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: ownerAuth,
    });

    const ownerDev = 'dev-and-owner-sec-01';
    const otherDev = 'dev-and-other-sec-02';
    const sharedToken = 'fcm-shared-phone-token-9876543210';

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: ownerAuth,
      payload: {
        id: ownerDev,
        deviceName: 'Owner Phone',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: sharedToken,
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    // Cross-account push-token update MUST fail with 404
    const hijack = await server.app.inject({
      method: 'PUT',
      url: `/api/devices/${ownerDev}/push-token`,
      headers: friendAuth,
      payload: { pushProvider: 'fcm', pushToken: 'fcm-evil-token-123456789' },
    });
    expect(hijack.statusCode).toBe(404);

    // Reassigning the same FCM token to friend's device automatically strips it from ownerDev
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: friendAuth,
      payload: {
        id: otherDev,
        deviceName: 'Reassigned Phone',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: sharedToken,
        supportsWallpaper: true,
      },
    });
    const ownerDevicesAfterMove = (
      await server.app.inject({ method: 'GET', url: '/api/devices', headers: ownerAuth })
    ).json().devices as Array<{ id: string; hasPushToken: boolean; pushProvider: string }>;
    expect(ownerDevicesAfterMove[0]!.hasPushToken).toBe(false);
    expect(ownerDevicesAfterMove[0]!.pushProvider).toBe('lan_ws');

    // Re-register a dead token on ownerDev and verify FCM 404 UNREGISTERED clears it while keeping sync pending
    await server.app.inject({
      method: 'PUT',
      url: `/api/devices/${ownerDev}/push-token`,
      headers: ownerAuth,
      payload: { pushProvider: 'fcm', pushToken: 'fcm-dead-token-00001111' },
    });

    const dela = (
      await server.app.inject({
        method: 'POST',
        url: '/api/delas',
        headers: friendAuth,
        payload: { title: 'Sec Dela', kind: 'blank', wallpaperTarget: 'both', aspectRatio: '9:16' },
      })
    ).json().dela as { id: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/members`,
      headers: friendAuth,
      payload: { userId: owner.user.id, role: 'editor', canChangeWallpaper: true },
    });
    const grant = (
      await server.app.inject({
        method: 'POST',
        url: '/api/trust-grants',
        headers: ownerAuth,
        payload: {
          deviceId: ownerDev,
          granteeUserId: friend.user.id,
          allowWallpaper: true,
          wallpaperTarget: 'both',
          allowHomeStickies: true,
          linkedDelaId: dela.id,
        },
      })
    ).json().grant as { id: string };

    fcmReplyStatus = 404;
    const sendDead = (
      await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/send`,
        headers: friendAuth,
        payload: { recipientUserId: owner.user.id },
      })
    ).json().result;
    expect(sendDead.status).toBe('queued_offline');

    // Token was cleared automatically by 404 UNREGISTERED handler
    const devicesAfter404 = (
      await server.app.inject({ method: 'GET', url: '/api/devices', headers: ownerAuth })
    ).json().devices as Array<{ id: string; hasPushToken: boolean }>;
    expect(devicesAfter404[0]!.hasPushToken).toBe(false);

    // Pending sync is STILL preserved so phone recovers on reconnect
    expect(
      (
        await server.app.inject({
          method: 'GET',
          url: `/api/devices/${ownerDev}/pending-sync`,
          headers: ownerAuth,
        })
      ).json().pending,
    ).toHaveLength(1);

    // Re-attach fresh token, then revoke grant while closed -> dispatches trust_grant_revoked over FCM!
    await server.app.inject({
      method: 'PUT',
      url: `/api/devices/${ownerDev}/push-token`,
      headers: ownerAuth,
      payload: { pushProvider: 'fcm', pushToken: 'fcm-fresh-token-22223333' },
    });
    fcmPayloads.length = 0;
    fcmReplyStatus = 200;

    const revokeRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/trust-grants/${grant.id}`,
      headers: ownerAuth,
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(fcmPayloads).toHaveLength(1);
    const revokeMsg = fcmPayloads[0]!.message as { data: Record<string, string> };
    expect(revokeMsg.data.type).toBe('trust_grant_revoked');
    expect(revokeMsg.data.grantId).toBe(grant.id);
  });
});
