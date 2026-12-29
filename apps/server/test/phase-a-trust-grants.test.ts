import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DevicePendingSyncItem,
  DeviceRecord,
  DeviceTrustGrantRecord,
  PublicDeviceSummary,
  SendDelaResult,
  TrustGrantsOverview,
  WsServerMessage,
} from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { FcmPushTransport } from '../src/push/push-transport.js';

interface AuthPayload {
  user: { id: string; username: string };
  tokens: { accessToken: string; refreshToken: string };
}

function connectWs(port: number, token: string, deviceId?: string) {
  return new Promise<{
    ws: WebSocket;
    inbox: WsServerMessage[];
    waitFor: (pred: (m: WsServerMessage) => boolean, timeoutMs?: number) => Promise<WsServerMessage>;
  }>((resolve, reject) => {
    const qs = new URLSearchParams();
    if (deviceId) qs.set('deviceId', deviceId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const inbox: WsServerMessage[] = [];
    const waiters: Array<{
      pred: (m: WsServerMessage) => boolean;
      resolve: (m: WsServerMessage) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as WsServerMessage;
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });

    const waitFor = (
      pred: (m: WsServerMessage) => boolean,
      timeoutMs = 4000,
    ): Promise<WsServerMessage> => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const timer = setTimeout(
          () => rej(new Error(`WS waitFor timed out; inbox=${JSON.stringify(inbox)}`)),
          timeoutMs,
        );
        waiters.push({ pred, resolve: res, reject: rej, timer });
      });
    };

    ws.on('open', async () => {
      try {
        await waitFor((m) => m.type === 'connected');
        resolve({ ws, inbox, waitFor });
      } catch (err) {
        reject(err);
      }
    });
    ws.on('error', reject);
  });
}

describe('Dela Server — Phase A: Devices, Persistent One-Time Trust Grants & PushTransport', () => {
  let tmpDir: string;
  let server: BuiltDelaServer;
  let port: number;
  let alice: AuthPayload;
  let bob: AuthPayload;
  let carol: AuthPayload;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-phase-a-'));
    server = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'dela.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      authRateLimitMax: 200,
    });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing server address');
    port = addr.port;

    const reg = async (username: string, displayName: string): Promise<AuthPayload> => {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username,
          email: `${username}@dela.local`,
          password: 'strongpassword123',
          displayName,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json() as AuthPayload;
    };

    alice = await reg('trust_alice', 'Alice Desktop');
    bob = await reg('trust_bob', 'Bob Android');
    carol = await reg('trust_carol', 'Carol Stranger');

    // Make Alice and Bob accepted friends (Carol remains a non-friend stranger)
    const reqRes = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    const { friendshipId } = reqRes.json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
  });

  afterAll(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers devices per account, prevents device ID hijacking, and hides private push tokens from friends', async () => {
    // Bob registers his Android phone with an FCM token
    const regBobDev = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-pixel-8',
        deviceName: 'Bob Pixel 8',
        platform: 'android',
        osVersion: 'Android 15',
        screenWidth: 1080,
        screenHeight: 2400,
        pushProvider: 'fcm',
        pushToken: 'secret-fcm-device-token-123456',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
        debounceMs: 2500,
      },
    });
    expect(regBobDev.statusCode).toBe(200);
    const { device } = regBobDev.json() as { device: DeviceRecord };
    expect(device.id).toBe('dev-bob-pixel-8');
    expect(device.platform).toBe('android');
    expect(device.hasPushToken).toBe(true);
    expect((device as unknown as Record<string, unknown>).pushToken).toBeUndefined();

    // Carol (stranger) CANNOT hijack Bob's device ID
    const hijack = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-pixel-8',
        deviceName: 'Hijack Attempt',
        platform: 'android',
      },
    });
    expect(hijack.statusCode).toBe(403);

    // Carol (stranger) CANNOT list Bob's devices
    const strangerList = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/devices`,
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
    });
    expect(strangerList.statusCode).toBe(403);

    // Alice (accepted friend) CAN see Bob's public device summary (without push token)
    const friendList = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${bob.user.id}/devices`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(friendList.statusCode).toBe(200);
    const { devices } = friendList.json() as { devices: PublicDeviceSummary[] };
    expect(devices).toHaveLength(1);
    expect(devices[0]!.id).toBe('dev-bob-pixel-8');
    expect(devices[0]!.supportsLockWallpaper).toBe(true);
    expect((devices[0] as unknown as Record<string, unknown>).pushToken).toBeUndefined();
  });

  it('enforces one-time approval, keeps drawing live in-app without auto-changing wallpaper, delivers explicit Send Dela live/offline, and honors pause/revoke immediately', async () => {
    // Create a shared 9:16 Dela between Alice and Bob
    const delaRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        title: 'Bob Phone Surface',
        kind: 'blank',
        wallpaperTarget: 'both',
        aspectRatio: '9:16',
      },
    });
    expect(delaRes.statusCode).toBe(201);
    const { dela } = delaRes.json() as { dela: { id: string } };

    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/members`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        userId: alice.user.id,
        role: 'editor',
        canChangeWallpaper: true,
      },
    });

    // Legacy two-step trust-grant request endpoint is completely removed (404)
    const legacyReq = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants/request',
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-bob-pixel-8',
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(legacyReq.statusCode).toBe(404);

    // Carol (non-friend) still CANNOT receive a direct trust grant on Bob's phone (403)
    const strangerDirectGrant = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-bob-pixel-8',
        granteeUserId: carol.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(strangerDirectGrant.statusCode).toBe(403);

    // Accepting Alice & Bob's friend request already auto-provisioned an active persistent
    // grant on Bob's registered Android phone (single-step mutual friend approval!)
    const grantsOverview = (
      await server.app.inject({
        method: 'GET',
        url: '/api/trust-grants',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as TrustGrantsOverview;
    const autoGrant = grantsOverview.incomingForMyDevices.find(
      (g) => g.deviceId === 'dev-bob-pixel-8' && g.granteeUserId === alice.user.id,
    );
    expect(autoGrant).toBeDefined();
    expect(autoGrant!.status).toBe('active');
    expect(autoGrant!.grantedAt).not.toBeNull();

    // Security check: Alice CANNOT modify Bob's grant on Bob's device
    const selfPatch = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${autoGrant!.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { allowWallpaper: true },
    });
    expect(selfPatch.statusCode).toBe(403);

    // Connect both over WebSocket (Bob identifies exact deviceId = dev-bob-pixel-8)
    const wsAlice = await connectWs(port, alice.tokens.accessToken);
    const wsBobPhone = await connectWs(port, bob.tokens.accessToken, 'dev-bob-pixel-8');

    // Bob binds the active grant to the shared dela (optional dela binding still supported)
    const bindRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${autoGrant!.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { linkedDelaId: dela.id },
    });
    expect(bindRes.statusCode).toBe(200);
    const { grant: activeGrant } = bindRes.json() as { grant: DeviceTrustGrantRecord };
    expect(activeGrant.status).toBe('active');
    expect(activeGrant.grantedAt).not.toBeNull();

    await wsAlice.waitFor(
      (m) => m.type === 'trust_grant_updated' && m.grant.status === 'active',
    );
    wsBobPhone.inbox.length = 0;

    // Alice draws on the shared Dela over WS — live in-app ops_broadcast works,
    // while OS wallpaper wakeup MUST NOT fire automatically until Send Dela is pressed!
    wsAlice.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
    wsBobPhone.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
    await wsAlice.waitFor((m) => m.type === 'dela_joined');
    await wsBobPhone.waitFor((m) => m.type === 'dela_joined');

    wsAlice.ws.send(
      JSON.stringify({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'pa-op-1',
            clientOpId: 'pa-c-1',
            opType: 'add_object',
            targetObjectId: 'pa-obj-1',
            payload: {
              object: {
                id: 'pa-obj-1',
                type: 'text',
                authorId: alice.user.id,
                content: 'Good morning!',
                color: '#111111',
                backgroundColor: '#fff3d6',
                fontFamily: 'handwritten',
                fontSize: 0.06,
                align: 'center',
                x: 0.5,
                y: 0.4,
                scale: 1,
                rotation: -4,
                deleted: false,
              },
            },
          },
        ],
      }),
    );

    // Live in-app collaboration still receives ops_broadcast immediately
    await wsBobPhone.waitFor((m) => m.type === 'ops_broadcast' && m.delaId === dela.id);
    await new Promise((r) => setTimeout(r, 120));
    expect(
      wsBobPhone.inbox.some((m) => m.type === 'device_surface_update'),
    ).toBe(false);

    // Now Alice explicitly clicks "Send Dela" -> Bob's phone gets immediate manual_sync wakeup WITHOUT re-approval!
    const sendLiveRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(sendLiveRes.statusCode).toBe(200);
    const { result: liveResult } = sendLiveRes.json() as { result: SendDelaResult };
    expect(liveResult.status).toBe('sent');
    expect(liveResult.deliveredLiveCount).toBe(1);

    const wakeup = await wsBobPhone.waitFor(
      (m) => m.type === 'device_surface_update' && m.deviceId === 'dev-bob-pixel-8',
    );
    expect(wakeup.type).toBe('device_surface_update');
    if (wakeup.type === 'device_surface_update') {
      expect(wakeup.delaId).toBe(dela.id);
      expect(wakeup.grantId).toBe(activeGrant.id);
      expect(wakeup.reason).toBe('manual_sync');
      expect(wakeup.debounceMs).toBe(0);
      expect(wakeup.seq).toBeGreaterThanOrEqual(1);
    }

    // Bob's phone goes OFFLINE; Alice makes 2 edits and clicks Send Dela
    wsBobPhone.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    for (let idx = 2; idx <= 3; idx += 1) {
      const opRes = await server.app.inject({
        method: 'POST',
        url: `/api/delas/${dela.id}/ops`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: {
          ops: [
            {
              opId: `pa-op-${idx}`,
              clientOpId: `pa-c-${idx}`,
              opType: 'update_object',
              targetObjectId: 'pa-obj-1',
              payload: { patch: { y: 0.4 + idx * 0.05 } },
            },
          ],
        },
      });
      expect(opRes.statusCode).toBe(200);
    }

    const sendOfflineRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(sendOfflineRes.statusCode).toBe(200);
    const { result: offlineResult } = sendOfflineRes.json() as { result: SendDelaResult };
    expect(offlineResult.status).toBe('queued_offline');
    expect(offlineResult.queuedOfflineCount).toBe(1);

    // Bob's phone reconnects and queries coalesced pending-sync: receives 1 item at latest seq=3 with forceApply=true
    const pendingRes = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-pixel-8/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(pendingRes.statusCode).toBe(200);
    const { pending } = pendingRes.json() as { pending: DevicePendingSyncItem[] };
    expect(pending).toHaveLength(1);
    expect(pending[0]!.delaId).toBe(dela.id);
    expect(pending[0]!.currentSeq).toBe(3);
    expect(pending[0]!.lastAppliedSeq).toBe(0);
    expect(pending[0]!.forceApply).toBe(true);

    // Bob's phone acknowledges applied seq=3 -> pending-sync becomes empty
    const ackRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-bob-pixel-8/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { delaId: dela.id, appliedSeq: 3, status: 'synced' },
    });
    expect(ackRes.statusCode).toBe(200);

    const pendingAfterAck = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-pixel-8/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(
      (pendingAfterAck.json() as { pending: DevicePendingSyncItem[] }).pending,
    ).toHaveLength(0);

    // Bob pauses the grant -> Alice's next edit + Send Dela MUST NOT queue pending sync
    const pauseRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${activeGrant.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { status: 'paused' },
    });
    expect(pauseRes.statusCode).toBe(200);

    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'pa-op-4',
            clientOpId: 'pa-c-4',
            opType: 'update_object',
            targetObjectId: 'pa-obj-1',
            payload: { patch: { x: 0.6 } },
          },
        ],
      },
    });

    const sendWhilePaused = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });
    expect(sendWhilePaused.statusCode).toBe(200);
    expect(
      (sendWhilePaused.json() as { result: SendDelaResult }).result.status,
    ).toBe('paused');

    const pendingWhilePaused = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-pixel-8/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(
      (pendingWhilePaused.json() as { pending: DevicePendingSyncItem[] }).pending,
    ).toHaveLength(0);

    // Bob revokes the grant -> Alice receives trust_grant_revoked over WS and grant disappears from active list
    const revokeRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/trust-grants/${activeGrant.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(revokeRes.statusCode).toBe(200);

    await wsAlice.waitFor(
      (m) => m.type === 'trust_grant_revoked' && m.grantId === activeGrant.id,
    );

    const listAfterRevoke = await server.app.inject({
      method: 'GET',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const overview = listAfterRevoke.json() as TrustGrantsOverview;
    expect(overview.incomingForMyDevices).toHaveLength(0);

    wsAlice.ws.close();
  });

  it('automatically cascades trust-grant revocation when blocking a user or removing a device, and validates FCM transport payload cleanly', async () => {
    // Bob directly grants Alice persistent access on a second device
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-tablet',
        deviceName: 'Bob Galaxy Tab',
        platform: 'android',
        supportsWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    const directGrantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-bob-tablet',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'home',
        allowHomeStickies: true,
      },
    });
    expect(directGrantRes.statusCode).toBe(201);
    const { grant: g1 } = directGrantRes.json() as { grant: DeviceTrustGrantRecord };
    expect(g1.status).toBe('active');

    // Removing the device cascades revocation of grants on that device
    const delDev = await server.app.inject({
      method: 'DELETE',
      url: '/api/devices/dev-bob-tablet',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(delDev.statusCode).toBe(200);

    const afterDevDel = (
      await server.app.inject({
        method: 'GET',
        url: '/api/trust-grants',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as TrustGrantsOverview;
    expect(afterDevDel.incomingForMyDevices).toHaveLength(0);

    // Create a direct grant on Bob's Pixel 8, then block Alice -> auto-revokes immediately
    const g2Res = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-bob-pixel-8',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
      },
    });
    expect(g2Res.statusCode).toBe(201);

    const blockRes = await server.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { userId: alice.user.id },
    });
    expect(blockRes.statusCode).toBe(200);

    const afterBlock = (
      await server.app.inject({
        method: 'GET',
        url: '/api/trust-grants',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      })
    ).json() as TrustGrantsOverview;
    expect(afterBlock.incomingForMyDevices).toHaveLength(0);

    // Verify FcmPushTransport builds data-only high-priority payload and never fakes delivery unconfigured
    const fcm = new FcmPushTransport({ projectId: null, accessToken: null });
    expect(fcm.isConfigured()).toBe(false);
    const sampleDevice = {
      id: 'dev-bob-pixel-8',
      user_id: bob.user.id,
      device_name: 'Bob Pixel 8',
      platform: 'android' as const,
      os_version: 'Android 15',
      screen_width: 1080,
      screen_height: 2400,
      push_provider: 'fcm' as const,
      push_token: 'fcm-token-xyz',
      supports_wallpaper: 1,
      supports_lock_wallpaper: 1,
      supports_home_widgets: 1,
      debounce_ms: 2500,
      last_seen_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      revoked_at: null,
    };
    const samplePayload = {
      deviceId: 'dev-bob-pixel-8',
      ownerUserId: bob.user.id,
      grantId: 'grant-1',
      delaId: 'dela-1',
      seq: 7,
      actorId: alice.user.id,
      reason: 'dela_ops' as const,
      debounceMs: 2500,
    };
    const fcmBody = fcm.buildFcmV1Body(sampleDevice, samplePayload);
    expect(fcmBody.message.android.priority).toBe('HIGH');
    expect(fcmBody.message.android.collapse_key).toBe('dela_dela-1');
    expect(fcmBody.message.data.type).toBe('device_surface_update');
    expect(fcmBody.message.data.seq).toBe('7');

    const dispatchRes = await fcm.dispatch(sampleDevice, samplePayload);
    expect(dispatchRes.delivered).toBe(false);
    expect(dispatchRes.queuedForReconnect).toBe(true);
  });
});
