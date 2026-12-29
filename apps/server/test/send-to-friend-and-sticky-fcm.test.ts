import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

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

interface RecordedFcmCall {
  url: string;
  body: {
    message: {
      token: string;
      android: { priority: string; collapse_key: string; ttl: string };
      data: Record<string, string>;
    };
  };
}

async function createServerWithMockFcm() {
  const fcmCalls: RecordedFcmCall[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-s2f-sticky-'));
  tempDirs.push(dir);

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    fcmCalls.push({ url, body: parsed });
    return new Response(JSON.stringify({ name: 'projects/dela-test/messages/m1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
    fcmAuth: {
      projectId: 'dela-test-proj',
      staticAccessToken: 'test-fcm-bearer',
      fetchImpl: mockFetch,
    },
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port, fcmCalls };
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

async function makeFriends(
  server: BuiltDelaServer,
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

function connectWs(port: number, token: string, deviceId?: string): Promise<{
  ws: WebSocket;
  inbox: Array<Record<string, unknown>>;
  waitFor: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const suffix = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
    });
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

describe('Personal Canvas Send to Friend & Sticky Note Cross-Network FCM', () => {
  it('sends a separate copy from personal canvas via existing Send Dela & FCM while keeping personal canvas strictly private and enforcing trust grants', async () => {
    const { server, fcmCalls } = await createServerWithMockFcm();
    const alice = await registerUser(server, 'alice_p', 'Alice');
    const bob = await registerUser(server, 'bob_p', 'Bob');
    const eve = await registerUser(server, 'eve_p', 'Eve');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    // Register Bob's closed Android phone with an FCM token
    const regDev = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-android-s2f',
        deviceName: 'Bob OnePlus',
        platform: 'android',
        osVersion: 'Android 14',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-bob-s2f-1234567890',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    // Alice opens her private personal canvas and places a sticky note + ZWJ emoji
    const personalRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(personalRes.statusCode).toBe(200);
    const personalDela = (personalRes.json() as { dela: { id: string } }).dela;

    const opsRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/ops`,
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-sticky-priv-1',
            clientOpId: 'c-sticky-priv-1',
            opType: 'add_object',
            targetObjectId: 'obj-sticky-priv-1',
            payload: {
              object: {
                id: 'obj-sticky-priv-1',
                type: 'sticky_note',
                authorId: alice.user.id,
                title: 'Surprise',
                content: 'Coffee at 3?',
                colorTheme: 'cream',
                backgroundColor: null,
                textColor: null,
                fontFamily: 'handwritten',
                fontSize: 0.036,
                align: 'left',
                doodleStrokes: [],
                imageAssetId: null,
                x: 0.25,
                y: 0.3,
                width: 0.42,
                height: 0.26,
                rotation: 0,
                pinned: true,
                deleted: false,
              },
            },
          },
          {
            opId: 'op-emoji-priv-1',
            clientOpId: 'c-emoji-priv-1',
            opType: 'add_object',
            targetObjectId: 'obj-emoji-priv-1',
            payload: {
              object: {
                id: 'obj-emoji-priv-1',
                type: 'emoji',
                authorId: alice.user.id,
                value: '❤️‍🔥',
                x: 0.6,
                y: 0.5,
                scale: 1.2,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });
    expect(opsRes.statusCode).toBe(200);

    // Non-friend Eve is strictly rejected with 403
    const nonFriendSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/send`,
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: eve.user.id },
    });
    expect(nonFriendSend.statusCode).toBe(403);

    // First Send to Friend (Bob) delivers immediately over FCM under single-step mutual friend approval
    // (no awaiting_approval prompt, no trust_grant_pending push!)
    fcmCalls.length = 0;
    const secondSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/send`,
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(secondSend.statusCode).toBe(200);
    const secondJson = secondSend.json() as {
      result: {
        status: string;
        delaId: string;
        deliveredLiveCount: number;
        requestedApprovalCount: number;
        devices: Array<{ deviceId: string; outcome: string; transport?: string; grantId?: string }>;
      };
    };
    expect(secondJson.result.status).toBe('sent');
    expect(secondJson.result.requestedApprovalCount).toBe(0);
    expect(secondJson.result.delaId).not.toBe(personalDela.id);
    expect(secondJson.result.deliveredLiveCount).toBe(1);
    expect(secondJson.result.devices[0]).toMatchObject({
      deviceId: 'dev-bob-android-s2f',
      outcome: 'sent_live',
      transport: 'fcm',
    });
    const activeGrantId = secondJson.result.devices[0]?.grantId;
    expect(activeGrantId).toBeTruthy();
    expect(fcmCalls.some((c) => c.body.message.data.type === 'trust_grant_pending')).toBe(false);

    // PRIVACY GUARANTEE: Bob still CANNOT read Alice's personal canvas (404)!
    const bobReadPersonal = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${personalDela.id}`,
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobReadPersonal.statusCode).toBe(404);

    const surfacePush = fcmCalls.find(
      (c) => c.body.message.data.type === 'device_surface_update',
    );
    expect(surfacePush).toBeDefined();
    expect(surfacePush!.body.message.data.delaId).toBe(secondJson.result.delaId);
    expect(surfacePush!.body.message.data.reason).toBe('manual_sync');
    expect(surfacePush!.body.message.data.debounceMs).toBe('0');

    // Bob's shared copy contains the sticky note & ZWJ emoji, with independent cloned object IDs
    const bobSurfaceRes = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${secondJson.result.delaId}/surface?target=android_wallpaper`,
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobSurfaceRes.statusCode).toBe(200);
    const bobSurface = (
      bobSurfaceRes.json() as {
        surface: { objects: Array<{ id: string; type: string; value?: string; content?: string }> };
      }
    ).surface;
    expect(bobSurface.objects).toHaveLength(2);
    expect(bobSurface.objects.some((o) => o.type === 'sticky_note' && o.content === 'Coffee at 3?')).toBe(true);
    expect(bobSurface.objects.some((o) => o.type === 'emoji' && o.value === '❤️‍🔥')).toBe(true);
    expect(bobSurface.objects.every((o) => o.id !== 'obj-sticky-priv-1' && o.id !== 'obj-emoji-priv-1')).toBe(true);

    // Personal canvas STILL stays strictly private (only Alice is a member, Bob gets 404)
    const bobReadPersonalAfter = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${personalDela.id}`,
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobReadPersonalAfter.statusCode).toBe(404);

    // If Bob pauses the grant, Send to Friend MUST respect the pause and NOT deliver
    const pauseRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${activeGrantId}`,
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { status: 'paused' },
    });
    expect(pauseRes.statusCode).toBe(200);

    fcmCalls.length = 0;
    const pausedSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/send`,
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(pausedSend.statusCode).toBe(200);
    expect((pausedSend.json() as { result: { status: string } }).result.status).toBe('paused');
    expect(fcmCalls).toHaveLength(0);
  });

  it('dispatches high-priority FCM for standalone sticky notes when Android is closed and avoids duplicate FCM when device WS is open', async () => {
    const { server, port, fcmCalls } = await createServerWithMockFcm();
    const alice = await registerUser(server, 'alice_sn', 'Alice');
    const bob = await registerUser(server, 'bob_sn', 'Bob');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    // Register Bob's Android phone (FCM) and Bob's Windows PC (lan_ws)
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-android-sn',
        deviceName: 'Bob Phone',
        platform: 'android',
        osVersion: 'Android 14',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-bob-sticky-99999',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-pc-sn',
        deviceName: 'Bob PC',
        platform: 'windows',
        osVersion: 'Windows 11',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
      },
    });

    // Case 1: Bob is completely offline -> note queued in DB AND high-priority FCM dispatched to Android
    const res1 = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Don’t forget milk 🥛',
        colorTheme: 'cream',
        deliveryMode: 'notification',
      },
    });
    expect(res1.statusCode).toBe(201);
    const note1 = (res1.json() as { note: { id: string; deliveryStatus: string } }).note;
    expect(note1.deliveryStatus).toBe('queued');
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]!.body.message.android.priority).toBe('HIGH');
    expect(fcmCalls[0]!.body.message.data).toEqual({
      type: 'sticky_note_received',
      deviceId: 'dev-bob-android-sn',
      noteId: note1.id,
    });
    expect(fcmCalls[0]!.body.message.data.previewText).toBeUndefined();
    expect(fcmCalls[0]!.body.message.data.senderName).toBeUndefined();

    // Android fetches the sticky note content securely over authenticated HTTPS
    const unauthNoteRes = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${note1.id}`,
    });
    expect(unauthNoteRes.statusCode).toBe(401);

    const fetchedNoteRes = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${note1.id}`,
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(fetchedNoteRes.statusCode).toBe(200);
    expect(fetchedNoteRes.json()).toMatchObject({
      note: {
        id: note1.id,
        textContent: 'Don’t forget milk 🥛',
        deliveryStatus: 'delivered',
        sender: { displayName: 'Alice' },
      },
    });

    // Case 2: Bob's PC is connected over WS, while his Android phone is closed ->
    // PC gets live WS message AND closed Android phone still gets high-priority FCM!
    const pcSocket = await connectWs(port, bob.tokens.accessToken, 'dev-bob-pc-sn');
    fcmCalls.length = 0;

    const res2 = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Quick ping!',
        colorTheme: 'sky',
        deliveryMode: 'board',
      },
    });
    expect(res2.statusCode).toBe(201);
    const wsMsg2 = await pcSocket.waitFor(
      (m) => m.type === 'sticky_note_received' && (m.note as { textContent?: string })?.textContent === 'Quick ping!',
    );
    expect(wsMsg2).toBeDefined();
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]!.body.message.data.deviceId).toBe('dev-bob-android-sn');

    // Case 3: Bob's Android phone ALSO connects over WS -> Android receives WS and 0 duplicate FCM!
    const androidSocket = await connectWs(port, bob.tokens.accessToken, 'dev-bob-android-sn');
    fcmCalls.length = 0;

    const res3 = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Live on Android!',
        colorTheme: 'mint',
        deliveryMode: 'board',
      },
    });
    expect(res3.statusCode).toBe(201);
    const androidWsMsg = await androidSocket.waitFor(
      (m) => m.type === 'sticky_note_received' && (m.note as { textContent?: string })?.textContent === 'Live on Android!',
    );
    expect(androidWsMsg).toBeDefined();
    expect(fcmCalls).toHaveLength(0);

    pcSocket.ws.close();
    androidSocket.ws.close();
  });
});
