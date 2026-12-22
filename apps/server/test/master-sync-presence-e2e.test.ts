import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DeviceRecord,
  PaneDetail,
  PublicDeviceSummary,
  SendPaneResult,
  WsServerMessage,
} from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

interface AuthPayload {
  user: { id: string; username: string; displayName: string };
  tokens: { accessToken: string; refreshToken: string };
}

function connectWs(port: number, token: string, deviceId?: string) {
  return new Promise<{
    ws: WebSocket;
    inbox: WsServerMessage[];
    waitFor: (
      pred: (m: WsServerMessage) => boolean,
      timeoutMs?: number,
    ) => Promise<WsServerMessage>;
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

describe('DEL 1 & DEL 15 — Windows <-> Android Live Presence, Self-Healing Sync, Delivery Stages & Offline Reconnect', () => {
  let tmpDir: string;
  let server: BuiltPaneServer;
  let port: number;
  let winUser: AuthPayload;
  let andUser: AuthPayload;
  const openSockets: WebSocket[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-master-sync-'));
    server = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'pane.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      authRateLimitMax: 300,
    });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;

    const reg = async (username: string, displayName: string): Promise<AuthPayload> => {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username,
          email: `${username}@pane.test`,
          password: 'Password123!',
          displayName,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json() as AuthPayload;
    };

    winUser = await reg('win_tester', 'Test Windows PC');
    andUser = await reg('and_tester', 'Test Android (OnePlus)');

    // Make them accepted friends
    const req = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { targetUserId: andUser.user.id },
    });
    expect(req.statusCode).toBe(201);
    const { friendshipId } = req.json() as { friendshipId: string };

    const acc = await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    expect(acc.statusCode).toBe(200);
  });

  afterAll(async () => {
    for (const s of openSockets) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('tracks live online presence, heals unbound WS via register_device, delivers Windows -> Android live (never false queued_offline), reports received vs applied stages, and catches up after reconnect', async () => {
    const winDeviceId = 'dev-win-master-1';
    const andDeviceId = 'dev-oneplus9-master-1';

    // 1. Register Windows & Android devices
    const regWin = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: {
        id: winDeviceId,
        deviceName: 'Windows 11 PC',
        platform: 'windows',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
        debounceMs: 2500,
      },
    });
    expect(regWin.statusCode).toBe(200);

    // Connect Android WS *BEFORE* registering device (simulating startup race!)
    const andWsUnbound = await connectWs(port, andUser.tokens.accessToken);
    openSockets.push(andWsUnbound.ws);
    const connectedMsg = andWsUnbound.inbox.find((m) => m.type === 'connected');
    expect(connectedMsg && connectedMsg.type === 'connected' ? connectedMsg.deviceId : 'bad').toBeNull();

    // Now register Android device -> server binds unbound WS automatically OR register_device heals it
    const regAnd = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        id: andDeviceId,
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
        debounceMs: 2500,
      },
    });
    expect(regAnd.statusCode).toBe(200);

    // Explicit register_device self-heal over WS confirms binding
    andWsUnbound.ws.send(JSON.stringify({ type: 'register_device', deviceId: andDeviceId }));
    const boundReply = await andWsUnbound.waitFor((m) => m.type === 'device_bound');
    expect(boundReply).toMatchObject({ type: 'device_bound', deviceId: andDeviceId });

    // Connect Windows WS
    const winWs = await connectWs(port, winUser.tokens.accessToken, winDeviceId);
    openSockets.push(winWs.ws);

    // Presence endpoints MUST report Android device as online=true!
    const myDevsRes = await server.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    expect(myDevsRes.statusCode).toBe(200);
    const myDevs = (myDevsRes.json() as { devices: DeviceRecord[] }).devices;
    expect(myDevs.find((d) => d.id === andDeviceId)?.isOnline).toBe(true);

    const friendDevsRes = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${andUser.user.id}/devices`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
    });
    expect(friendDevsRes.statusCode).toBe(200);
    const friendDevs = (friendDevsRes.json() as { devices: PublicDeviceSummary[] }).devices;
    expect(friendDevs.find((d) => d.id === andDeviceId)?.isOnline).toBe(true);

    // Open 1:1 shared pane & approve trust grant on Android device
    const openRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${andUser.user.id}`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
    });
    expect(openRes.statusCode).toBe(200);
    const sharedPane = (openRes.json() as { pane: PaneDetail }).pane;

    const grantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        deviceId: andDeviceId,
        granteeUserId: winUser.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedPaneId: sharedPane.id,
      },
    });
    expect(grantRes.statusCode).toBe(201);

    // 2. Windows sends Pane to online Android -> MUST return status='sent' (NEVER queued_offline!)
    const sendLive = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { recipientUserId: andUser.user.id },
    });
    expect(sendLive.statusCode).toBe(200);
    const sendLiveResult = (sendLive.json() as { result: SendPaneResult }).result;
    expect(sendLiveResult.status).toBe('sent');
    expect(sendLiveResult.deliveredLiveCount).toBe(1);
    expect(sendLiveResult.queuedOfflineCount).toBe(0);

    // Android receives live device_surface_update WITH tempWallpaperId & tempWallpaperVersion intact!
    const livePush = await andWsUnbound.waitFor((m) => m.type === 'device_surface_update');
    expect(livePush.type).toBe('device_surface_update');
    if (livePush.type === 'device_surface_update') {
      expect(livePush.paneId).toBe(sharedPane.id);
      expect(livePush.tempWallpaperId).toBeTruthy();
      expect(livePush.tempWallpaperVersion).toBeGreaterThanOrEqual(1);

      // 3. Android confirms RECEIVED over WS -> Windows sender gets delivery_status_update(status='received')
      andWsUnbound.ws.send(
        JSON.stringify({
          type: 'surface_received',
          deviceId: andDeviceId,
          paneId: sharedPane.id,
          seq: livePush.seq,
          tempWallpaperId: livePush.tempWallpaperId,
        }),
      );
      const recvEvt = await winWs.waitFor(
        (m) => m.type === 'delivery_status_update' && m.status === 'received',
      );
      expect(recvEvt).toMatchObject({
        type: 'delivery_status_update',
        paneId: sharedPane.id,
        deviceId: andDeviceId,
        status: 'received',
      });

      // 4. Android confirms OS APPLIED via /sync-ack -> Windows sender gets delivery_status_update(status='applied')
      const ackRes = await server.app.inject({
        method: 'POST',
        url: `/api/devices/${andDeviceId}/sync-ack`,
        headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
        payload: {
          paneId: sharedPane.id,
          appliedSeq: livePush.seq,
          status: 'synced',
          tempWallpaperId: livePush.tempWallpaperId ?? null,
          homeApplied: true,
          lockApplied: true,
        },
      });
      expect(ackRes.statusCode).toBe(200);
      const appliedEvt = await winWs.waitFor(
        (m) => m.type === 'delivery_status_update' && m.status === 'applied',
      );
      expect(appliedEvt).toMatchObject({
        type: 'delivery_status_update',
        paneId: sharedPane.id,
        deviceId: andDeviceId,
        status: 'applied',
      });
    }

    // 5. Disconnect Android -> presence drops to offline=false; Send Pane queues offline;
    //    reconnecting Android WS automatically delivers queued Send Pane immediately!
    andWsUnbound.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    const offlineDevsRes = await server.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    const offlineDevs = (offlineDevsRes.json() as { devices: DeviceRecord[] }).devices;
    expect(offlineDevs.find((d) => d.id === andDeviceId)?.isOnline).toBe(false);

    const sendOffline = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { recipientUserId: andUser.user.id },
    });
    expect(sendOffline.statusCode).toBe(200);
    const sendOfflineResult = (sendOffline.json() as { result: SendPaneResult }).result;
    expect(sendOfflineResult.status).toBe('queued_offline');
    expect(sendOfflineResult.queuedOfflineCount).toBe(1);

    // Reconnect Android WS -> queued update arrives automatically on connect!
    const andWsReconnected = await connectWs(port, andUser.tokens.accessToken, andDeviceId);
    openSockets.push(andWsReconnected.ws);
    const catchupPush = await andWsReconnected.waitFor((m) => m.type === 'device_surface_update');
    expect(catchupPush.type).toBe('device_surface_update');
    if (catchupPush.type === 'device_surface_update') {
      expect(catchupPush.paneId).toBe(sharedPane.id);
      expect(catchupPush.tempWallpaperId).toBeTruthy();
    }

    // 6. Ghost-device fix: an older offline ghost Android device with an active grant MUST NOT
    //    prevent a newly signed-in ONLINE Android device from receiving an approval request!
    andWsReconnected.ws.close();
    await new Promise((r) => setTimeout(r, 60));

    const freshOnlineDeviceId = 'dev-oneplus9-reinstall-2';
    const regFresh = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        id: freshOnlineDeviceId,
        deviceName: 'OnePlus 9 (Fresh Install)',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
        debounceMs: 2500,
      },
    });
    expect(regFresh.statusCode).toBe(200);
    const freshWs = await connectWs(port, andUser.tokens.accessToken, freshOnlineDeviceId);
    openSockets.push(freshWs.ws);

    const sendWithGhost = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { recipientUserId: andUser.user.id },
    });
    expect(sendWithGhost.statusCode).toBe(200);
    const ghostRes = (sendWithGhost.json() as { result: SendPaneResult }).result;
    // The fresh ONLINE device automatically inherits the friend's persistent wallpaper permission
    // and receives the Pane LIVE immediately (no second approval prompt and not hidden behind offline ghost!)
    expect(ghostRes.status).toBe('sent');
    expect(ghostRes.requestedApprovalCount).toBe(0);
    expect(ghostRes.deliveredLiveCount).toBe(1);
    expect(
      ghostRes.devices.some(
        (d) => d.deviceId === freshOnlineDeviceId && d.outcome === 'sent_live',
      ),
    ).toBe(true);
  });
});
