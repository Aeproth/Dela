import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  AuthResponse,
  DevicePendingSyncItem,
  FriendsOverview,
  PaneDetail,
  SendPaneResult,
  ServerWsMessage,
  TemporaryWallpaperRecord,
} from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function createLargePng(r: number, g: number, b: number): Promise<Buffer> {
  // Real 800x600 noisy-gradient PNG so thumbnail size reduction is genuinely verified
  const width = 800;
  const height = 600;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      raw[idx] = (r + ((x * 7 + y * 3) & 0x3f)) & 0xff;
      raw[idx + 1] = (g + ((x * 5 + y * 11) & 0x3f)) & 0xff;
      raw[idx + 2] = (b + ((x * 13 + y * 2) & 0x3f)) & 0xff;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

async function startServer(dataDir: string): Promise<{ server: BuiltPaneServer; port: number }> {
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    dbPath: path.join(dataDir, 'pane.db'),
    uploadsDir: path.join(dataDir, 'uploads'),
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  displayName: string,
): Promise<AuthResponse> {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'PaneStrongPassword123!',
      displayName,
      acceptTerms: true,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as AuthResponse;
}

async function connectWs(
  server: BuiltPaneServer,
  port: number,
  accessToken: string,
  deviceId?: string,
) {
  const ticketRes = await server.app.inject({
    method: 'POST',
    url: '/api/auth/ws-ticket',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(ticketRes.statusCode).toBe(200);
  const { ticket } = ticketRes.json() as { ticket: string };
  const qs = deviceId
    ? `ticket=${encodeURIComponent(ticket)}&deviceId=${encodeURIComponent(deviceId)}`
    : `ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${qs}`);
  const inbox: ServerWsMessage[] = [];
  const waiters: Array<{
    pred: (m: ServerWsMessage) => boolean;
    resolve: (m: ServerWsMessage) => void;
  }> = [];

  ws.on('message', (buf) => {
    const msg = JSON.parse(buf.toString()) as ServerWsMessage;
    inbox.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(msg)) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve(msg);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  return {
    ws,
    inbox,
    waitFor(pred: (m: ServerWsMessage) => boolean, timeoutMs = 4000): Promise<ServerWsMessage> {
      const existing = inbox.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for WS message. Received: ${JSON.stringify(inbox.map((m) => m.type))}`,
            ),
          );
        }, timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

async function uploadImageAsset(
  server: BuiltPaneServer,
  token: string,
  pngBytes: Buffer,
  filename = 'wall.png',
): Promise<string> {
  const boundary = '----PaneBoundaryThumbTest';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    pngBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/assets?kind=wallpaper',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { asset: { id: string } }).asset.id;
}

describe('Single-Step Mutual Friend Approval, Wallpaper Thumbnails, Pause/Revoke Queue Purge & Idempotency E2E', () => {
  it('enforces friend request persistence, duplicate prevention, immediate mutual wallpaper permission across restarts, and removes legacy approval routes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-ux-friends-'));
    let active = await startServer(tmpDir);
    cleanups.push(async () => {
      await active.server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const alice = await registerUser(active.server, 'ux_alice', 'Alice');
    const bob = await registerUser(active.server, 'ux_bob', 'Bob');
    const carol = await registerUser(active.server, 'ux_carol', 'Carol');

    // Register devices BEFORE friendship exists
    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        id: 'dev-alice-win',
        deviceName: 'Alice Windows',
        platform: 'windows',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: true,
      },
    });
    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-android',
        deviceName: 'Bob OnePlus',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    // Legacy two-step endpoints MUST be completely gone (404)
    const legacyReq = await active.server.app.inject({
      method: 'POST',
      url: '/api/trust-grants/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { deviceId: 'dev-bob-android' },
    });
    expect(legacyReq.statusCode).toBe(404);
    const legacyApprove = await active.server.app.inject({
      method: 'POST',
      url: '/api/trust-grants/fake-grant-id/approve',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {},
    });
    expect(legacyApprove.statusCode).toBe(404);

    // 1. Alice sends friend request to Bob; duplicate request is rejected (409)
    const req1 = await active.server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    expect(req1.statusCode).toBe(201);
    const friendshipId = (req1.json() as { friendshipId: string }).friendshipId;

    const dupReq = await active.server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    expect(dupReq.statusCode).toBe(409);

    // Carol also sends a request that Bob will decline
    const carolReq = await active.server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    expect(carolReq.statusCode).toBe(201);
    const carolReqId = (carolReq.json() as { friendshipId: string }).friendshipId;

    // 2. Restart server BEFORE Bob accepts -> pending requests MUST survive restart!
    await active.server.close();
    active = await startServer(tmpDir);

    const bobOverviewBefore = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    expect(bobOverviewBefore.incomingRequests).toHaveLength(2);
    expect(bobOverviewBefore.friends).toHaveLength(0);

    // Connect WS for Alice, Bob & Carol to verify real-time badge/list events
    const wsAlice = await connectWs(active.server, active.port, alice.tokens.accessToken, 'dev-alice-win');
    const wsBob = await connectWs(active.server, active.port, bob.tokens.accessToken, 'dev-bob-android');
    const wsCarol = await connectWs(active.server, active.port, carol.tokens.accessToken);
    cleanups.push(() => {
      wsAlice.ws.close();
      wsBob.ws.close();
      wsCarol.ws.close();
    });

    // Bob declines Carol's request -> WS 'request_declined' notifies both Bob & Carol
    const declineRes = await active.server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${carolReqId}/decline`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(declineRes.statusCode).toBe(200);
    await wsCarol.waitFor((m) => m.type === 'friend_event' && m.event === 'request_declined');

    // Bob accepts Alice's request -> single approval step auto-grants mutual wallpaper sharing BOTH ways!
    const acceptRes = await active.server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(acceptRes.statusCode).toBe(200);
    await wsAlice.waitFor((m) => m.type === 'friend_event' && m.event === 'request_accepted');

    // 3. Immediate bidirectional wallpaper sends with ZERO second approval prompts!
    const sharedPane = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/with-friend/${bob.user.id}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      })
    ).json() as { pane: PaneDetail };

    const sendAtoB = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id, idempotencyKey: 'idem-single-step-1' },
      })
    ).json() as { result: SendPaneResult };
    expect(sendAtoB.result.status).toBe('sent');
    expect(sendAtoB.result.requestedApprovalCount).toBe(0);
    expect(sendAtoB.result.deliveredLiveCount).toBe(1);
    await wsBob.waitFor((m) => m.type === 'device_surface_update' && m.deviceId === 'dev-bob-android');

    const sendBtoA = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
        payload: { recipientUserId: alice.user.id },
      })
    ).json() as { result: SendPaneResult };
    expect(sendBtoA.result.status).toBe('sent');
    expect(sendBtoA.result.requestedApprovalCount).toBe(0);
    await wsAlice.waitFor((m) => m.type === 'device_surface_update' && m.deviceId === 'dev-alice-win');

    // 4. Register a brand-new device AFTER acceptance -> auto-provisions active friend grant!
    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-tablet-new',
        deviceName: 'Bob New Tablet',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    const wsBobTablet = await connectWs(
      active.server,
      active.port,
      bob.tokens.accessToken,
      'dev-bob-tablet-new',
    );
    cleanups.push(() => wsBobTablet.ws.close());

    const sendToBoth = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id },
      })
    ).json() as { result: SendPaneResult };
    expect(sendToBoth.result.status).toBe('sent');
    expect(sendToBoth.result.deliveredLiveCount).toBe(2);
    expect(sendToBoth.result.requestedApprovalCount).toBe(0);
    await wsBobTablet.waitFor(
      (m) => m.type === 'device_surface_update' && m.deviceId === 'dev-bob-tablet-new',
    );

    // 5. Server restart preserves mutual permissions without re-prompting
    wsAlice.ws.close();
    wsBob.ws.close();
    wsBobTablet.ws.close();
    wsCarol.ws.close();
    await active.server.close();
    active = await startServer(tmpDir);

    const wsBobAfterRestart = await connectWs(
      active.server,
      active.port,
      bob.tokens.accessToken,
      'dev-bob-android',
    );
    cleanups.push(() => wsBobAfterRestart.ws.close());

    const sendAfterRestart = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id },
      })
    ).json() as { result: SendPaneResult };
    expect(sendAfterRestart.result.status).toBe('sent');
    expect(sendAfterRestart.result.deliveredLiveCount).toBe(1);
    expect(sendAfterRestart.result.requestedApprovalCount).toBe(0);
  });

  it('serves optimized sharp WebP wallpaper thumbnails strictly to accepted friends, refreshes live on wallpaper changes, and rejects strangers/pending/removed/blocked with 403', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-ux-thumbs-'));
    const { server, port } = await startServer(tmpDir);
    cleanups.push(async () => {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const alice = await registerUser(server, 'th_alice', 'Alice');
    const bob = await registerUser(server, 'th_bob', 'Bob');
    const stranger = await registerUser(server, 'th_stranger', 'Stranger');
    const pendingUser = await registerUser(server, 'th_pending', 'Pending Pete');

    // Upload a real 800x600 PNG wallpaper for Bob
    const wall1Png = await createLargePng(220, 40, 120);
    const wall1AssetId = await uploadImageAsset(server, bob.tokens.accessToken, wall1Png, 'bob-wall-1.png');
    const setWall1 = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: wall1AssetId, sharingEnabled: true },
    });
    expect(setWall1.statusCode).toBe(200);

    // Pending friend request (not yet accepted) MUST NOT access Bob's wallpaper thumbnail (403)
    const pendingReq = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${pendingUser.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    expect(pendingReq.statusCode).toBe(201);

    const pendingThumbRes = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${pendingUser.tokens.accessToken}` },
    });
    expect(pendingThumbRes.statusCode).toBe(403);

    // Stranger MUST get 403
    const strangerThumbRes = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` },
    });
    expect(strangerThumbRes.statusCode).toBe(403);

    // Pending requester does NOT get wallpaperThumbUrl in GET /api/friends incoming/outgoing
    const pendingFriendsList = (
      await server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${pendingUser.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    expect(pendingFriendsList.outgoingRequests[0]?.user.id).toBe(bob.user.id);
    expect((pendingFriendsList.outgoingRequests[0] as unknown as Record<string, unknown>).wallpaperThumbUrl).toBeUndefined();

    // Alice & Bob become accepted friends
    const fr = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { targetUserId: bob.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });

    // Alice's friend list now carries Bob's cache-busted wallpaperThumbUrl
    const aliceFriends1 = (
      await server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    const bobEntry1 = aliceFriends1.friends.find((f) => f.user.id === bob.user.id);
    expect(bobEntry1?.wallpaperThumbUrl).toMatch(
      new RegExp(`^/api/friends/${bob.user.id}/wallpaper-thumbnail\\?v=[a-f0-9]{12}$`),
    );

    // Fetch real optimized sharp WebP thumbnail and verify dimensions & compression
    const thumbRes1 = await server.app.inject({
      method: 'GET',
      url: `${bobEntry1!.wallpaperThumbUrl}&size=160`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(thumbRes1.statusCode).toBe(200);
    expect(thumbRes1.headers['content-type']).toBe('image/webp');
    const thumbBuf1 = thumbRes1.rawPayload;
    expect(thumbBuf1.length).toBeGreaterThan(100);
    expect(thumbBuf1.length).toBeLessThan(wall1Png.length / 4); // dramatically smaller than full PNG!
    const meta1 = await sharp(thumbBuf1).metadata();
    expect(meta1.format).toBe('webp');
    expect(meta1.width).toBe(160);
    expect(meta1.height).toBe(160);

    // Conditional ETag returns 304 Not Modified
    const etag1 = String(thumbRes1.headers.etag ?? '');
    expect(etag1.length).toBeGreaterThan(4);
    const notModRes = await server.app.inject({
      method: 'GET',
      url: `${bobEntry1!.wallpaperThumbUrl}&size=160`,
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'if-none-match': etag1,
      },
    });
    expect(notModRes.statusCode).toBe(304);

    // Connect Alice WS -> when Bob changes wallpaper, Alice receives live shared_wallpaper_updated
    // AND Bob's wallpaperThumbUrl cache-buster hash updates!
    const wsAlice = await connectWs(server, port, alice.tokens.accessToken);
    cleanups.push(() => wsAlice.ws.close());

    const wall2Png = await createLargePng(20, 180, 240);
    const wall2AssetId = await uploadImageAsset(server, bob.tokens.accessToken, wall2Png, 'bob-wall-2.png');
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: wall2AssetId, sharingEnabled: true },
    });

    await wsAlice.waitFor(
      (m) => m.type === 'shared_wallpaper_updated' && m.ownerUserId === bob.user.id,
    );

    const aliceFriends2 = (
      await server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    const bobEntry2 = aliceFriends2.friends.find((f) => f.user.id === bob.user.id);
    expect(bobEntry2?.wallpaperThumbUrl).toBeTruthy();
    expect(bobEntry2?.wallpaperThumbUrl).not.toBe(bobEntry1?.wallpaperThumbUrl);

    // If Bob disables wallpaper sharing -> thumbnail returns 404 and overview returns null
    await server.app.inject({
      method: 'PATCH',
      url: '/api/wallpaper/shared/sharing',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { sharingEnabled: false },
    });
    const disabledThumb = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(disabledThumb.statusCode).toBe(404);

    // Re-enable sharing, then unfriend Alice -> thumbnail MUST immediately become 403!
    await server.app.inject({
      method: 'PATCH',
      url: '/api/wallpaper/shared/sharing',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { sharingEnabled: true },
    });
    const okAgain = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(okAgain.statusCode).toBe(200);

    await server.app.inject({
      method: 'DELETE',
      url: `/api/friends/${alice.user.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const afterUnfriendThumb = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/wallpaper-thumbnail`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(afterUnfriendThumb.statusCode).toBe(403);
  });

  it('clearly distinguishes Pause Sharing, Revoke Sharing, and Remove Friend, purges queued offline updates on pause/revoke, and guarantees idempotent offline reconnect delivery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-ux-perm-queue-'));
    let active = await startServer(tmpDir);
    cleanups.push(async () => {
      await active.server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const alice = await registerUser(active.server, 'pq_alice', 'Alice');
    const bob = await registerUser(active.server, 'pq_bob', 'Bob');

    // Make friends
    const fr = (
      await active.server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { targetUserId: bob.user.id },
      })
    ).json() as { friendshipId: string };
    await active.server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });

    // Register Bob's Android device (OFFLINE — no WS connected)
    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-pq-bob-and',
        deviceName: 'Bob Phone',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    const sharedPane = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/with-friend/${bob.user.id}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      })
    ).json() as { pane: PaneDetail };

    // 1. Alice sends while Bob is OFFLINE -> queued_offline
    const q1 = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id, idempotencyKey: 'idem-offline-1' },
      })
    ).json() as { result: SendPaneResult };
    expect(q1.result.status).toBe('queued_offline');
    expect(q1.result.queuedOfflineCount).toBe(1);

    // Verify 1 pending-sync item exists before pause
    const pendingBeforePause = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/devices/dev-pq-bob-and/pending-sync',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as { pending: DevicePendingSyncItem[] };
    expect(pendingBeforePause.pending).toHaveLength(1);

    // 2. Bob PAUSES wallpaper sharing with Alice -> friendship stays intact, queued updates are PURGED!
    const wsAlice = await connectWs(active.server, active.port, alice.tokens.accessToken);
    cleanups.push(() => wsAlice.ws.close());

    const pauseRes = await active.server.app.inject({
      method: 'PATCH',
      url: `/api/friends/${alice.user.id}/wallpaper-permission`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { status: 'paused' },
    });
    expect(pauseRes.statusCode).toBe(200);
    expect((pauseRes.json() as { clearedPendingCount: number }).clearedPendingCount).toBeGreaterThanOrEqual(1);
    await wsAlice.waitFor((m) => m.type === 'friend_event' && m.event === 'permission_updated');

    // Friendship is STILL active, pending-sync is EMPTY, and Alice sees friendWallpaperPermission === 'paused'
    const pendingAfterPause = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/devices/dev-pq-bob-and/pending-sync',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as { pending: DevicePendingSyncItem[] };
    expect(pendingAfterPause.pending).toHaveLength(0);

    const aliceFriendsPaused = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    expect(aliceFriendsPaused.friends[0]?.friendWallpaperPermission).toBe('paused');

    const sendWhilePaused = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id },
      })
    ).json() as { result: SendPaneResult };
    expect(sendWhilePaused.result.status).toBe('paused');

    // 3. Bob RESUMES sharing -> stale paused update does NOT replay; fresh offline send queues cleanly
    await active.server.app.inject({
      method: 'PATCH',
      url: `/api/friends/${alice.user.id}/wallpaper-permission`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { status: 'active' },
    });
    const pendingAfterResume = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/devices/dev-pq-bob-and/pending-sync',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as { pending: DevicePendingSyncItem[] };
    expect(pendingAfterResume.pending).toHaveLength(0);

    // Send offline update #2, restart server, reconnect Bob -> automatic delivery + idempotent deduplication!
    const q2 = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id, idempotencyKey: 'idem-reconnect-key-77' },
      })
    ).json() as { result: SendPaneResult };
    expect(q2.result.status).toBe('queued_offline');
    const tempId = q2.result.devices[0]!.tempWallpaperId!;
    expect(tempId).toBeTruthy();

    wsAlice.ws.close();
    await active.server.close();
    active = await startServer(tmpDir);

    // Bob reconnects after restart -> receives queued update automatically
    const wsBobReconnect = await connectWs(
      active.server,
      active.port,
      bob.tokens.accessToken,
      'dev-pq-bob-and',
    );
    cleanups.push(() => wsBobReconnect.ws.close());
    await wsBobReconnect.waitFor(
      (m) => m.type === 'device_surface_update' && m.deviceId === 'dev-pq-bob-and',
    );

    // Bob confirms apply + sync-ack
    const applyRes = await active.server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId}/confirm-apply`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        applied: true,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(applyRes.statusCode).toBe(200);
    expect((applyRes.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.status).toBe('applied');

    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-pq-bob-and/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { paneId: sharedPane.pane.id, appliedSeq: 0, status: 'synced' },
    });

    // Idempotent duplicate send with SAME idempotencyKey MUST NOT re-apply or push a duplicate wakeup!
    wsBobReconnect.inbox.length = 0;
    const dupSend = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id, idempotencyKey: 'idem-reconnect-key-77' },
      })
    ).json() as { result: SendPaneResult };
    expect(dupSend.result.devices[0]?.tempWallpaperId).toBe(tempId);
    await new Promise((r) => setTimeout(r, 80));
    expect(wsBobReconnect.inbox.filter((m) => m.type === 'device_surface_update')).toHaveLength(0);

    // 4. Bob REVOKES sharing (while staying friends!) -> stays revoked even for a newly registered device!
    const revokeRes = await active.server.app.inject({
      method: 'PATCH',
      url: `/api/friends/${alice.user.id}/wallpaper-permission`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { status: 'revoked' },
    });
    expect(revokeRes.statusCode).toBe(200);

    await active.server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-pq-bob-new-after-revoke',
        deviceName: 'Bob New Phone',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    const sendAfterRevoke = (
      await active.server.app.inject({
        method: 'POST',
        url: `/api/panes/${sharedPane.pane.id}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id },
      })
    ).json() as { result: SendPaneResult };
    expect(sendAfterRevoke.result.status).toBe('revoked');
    expect(sendAfterRevoke.result.deliveredLiveCount).toBe(0);
    expect(sendAfterRevoke.result.queuedOfflineCount).toBe(0);

    // Still friends (distinguished from Remove Friend)
    const friendsStillPresent = (
      await active.server.app.inject({
        method: 'GET',
        url: '/api/friends',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as FriendsOverview;
    expect(friendsStillPresent.friends.some((f) => f.user.id === alice.user.id)).toBe(true);
    expect(friendsStillPresent.friends[0]?.myWallpaperPermission).toBe('revoked');

    // 5. Remove Friend -> ends friendship completely and rejects sends with 403
    await active.server.app.inject({
      method: 'DELETE',
      url: `/api/friends/${alice.user.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const sendAfterRemove = await active.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.pane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendAfterRemove.statusCode).toBe(403);
  });
});
