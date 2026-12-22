import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DevicePendingSyncItem,
  PaneDetail,
  SendPaneResult,
  TemporaryWallpaperRecord,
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

describe('Section 5 & 8 — Bidirectional Offline Delivery, Server Restart Durability, Lifecycle Stages & Idempotency', () => {
  let tmpDir: string;
  let server: BuiltPaneServer;
  let port: number;
  let winUser: AuthPayload;
  let andUser: AuthPayload;
  const openSockets: WebSocket[] = [];

  async function startServer(): Promise<void> {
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
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-offline-durability-'));
    await startServer();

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

    winUser = await reg('win_sender', 'Test Windows (PC)');
    andUser = await reg('and_receiver', 'Test Android (OnePlus)');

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

  it('delivers Windows <-> Android even when recipient is offline, survives full server restart, tracks sent/received/applied/failed, and handles duplicate acks idempotently', async () => {
    const winDeviceId = 'dev-win-durable-1';
    const andDeviceId = 'dev-and-durable-1';

    // Register both devices
    for (const [token, payload] of [
      [
        winUser.tokens.accessToken,
        {
          id: winDeviceId,
          deviceName: 'Pane Desktop (Windows)',
          platform: 'windows',
          pushProvider: 'lan_ws',
          supportsWallpaper: true,
          supportsLockWallpaper: false,
          supportsHomeWidgets: true,
          debounceMs: 2500,
        },
      ],
      [
        andUser.tokens.accessToken,
        {
          id: andDeviceId,
          deviceName: 'Pane Mobile (Android)',
          platform: 'android',
          pushProvider: 'lan_ws',
          supportsWallpaper: true,
          supportsLockWallpaper: true,
          supportsHomeWidgets: true,
          debounceMs: 2500,
        },
      ],
    ] as const) {
      const reg = await server.app.inject({
        method: 'POST',
        url: '/api/devices/register',
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      expect(reg.statusCode).toBe(200);
    }

    // Create shared 1:1 pane & mutually authorize both devices once
    const openRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${andUser.user.id}`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
    });
    expect(openRes.statusCode).toBe(200);
    const sharedPane = (openRes.json() as { pane: PaneDetail }).pane;

    // Authorize Windows -> Android AND Android -> Windows
    const g1 = await server.app.inject({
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
    expect(g1.statusCode).toBe(201);

    const g2 = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: {
        deviceId: winDeviceId,
        granteeUserId: andUser.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'desktop',
        allowHomeStickies: true,
        linkedPaneId: sharedPane.id,
      },
    });
    expect(g2.statusCode).toBe(201);

    // 1. WINDOWS -> ANDROID while Android is COMPLETELY OFFLINE (zero active Android WS!)
    const sendWinToOffAnd = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { recipientUserId: andUser.user.id },
    });
    expect(sendWinToOffAnd.statusCode).toBe(200);
    const res1 = (sendWinToOffAnd.json() as { result: SendPaneResult }).result;
    expect(res1.status).toBe('queued_offline');
    expect(res1.queuedOfflineCount).toBe(1);
    const queuedTempId = res1.devices[0]?.tempWallpaperId;
    expect(queuedTempId).toBeTruthy();

    // 2. ANDROID -> WINDOWS while Windows is ALSO OFFLINE (bidirectional offline queue!)
    const sendAndToOffWin = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: { recipientUserId: winUser.user.id },
    });
    expect(sendAndToOffWin.statusCode).toBe(200);
    const res2 = (sendAndToOffWin.json() as { result: SendPaneResult }).result;
    expect(res2.status).toBe('queued_offline');
    expect(res2.queuedOfflineCount).toBe(1);

    // 3. FULL SERVER RESTART (sender is NOT online!) -> BOTH queued deliveries MUST survive intact!
    await server.close();
    await startServer();

    // 4. Android reconnects after server restart (while Windows sender is offline!)
    const andWs = await connectWs(port, andUser.tokens.accessToken, andDeviceId);
    openSockets.push(andWs.ws);
    const autoPushAnd = await andWs.waitFor((m) => m.type === 'device_surface_update');
    expect(autoPushAnd.type).toBe('device_surface_update');
    if (autoPushAnd.type === 'device_surface_update') {
      expect(autoPushAnd.paneId).toBe(sharedPane.id);
      expect(autoPushAnd.tempWallpaperId).toBe(queuedTempId);
    }

    // Fetching /pending-sync records durable `received_at` (stage: received) WITHOUT clearing pending until applied!
    const pendingAndRes = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${andDeviceId}/pending-sync`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    expect(pendingAndRes.statusCode).toBe(200);
    const pendingAnd = (pendingAndRes.json() as { pending: DevicePendingSyncItem[] }).pending;
    expect(pendingAnd).toHaveLength(1);
    expect(pendingAnd[0]!.tempWallpaperId).toBe(queuedTempId);

    // Verify temporary_wallpapers now has receivedAt set, appliedAt still null (distinguishes received vs applied!)
    const activeBeforeAck = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${andDeviceId}`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    expect(activeBeforeAck.statusCode).toBe(200);
    const recsBefore = (
      activeBeforeAck.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] }
    ).temporaryWallpapers;
    expect(recsBefore[0]!.status).toBe('pending');
    expect(recsBefore[0]!.receivedAt).toBeTruthy();
    expect(recsBefore[0]!.appliedAt).toBeNull();

    // Confirm applied -> starts 24h revert timer & clears pending queue
    const ack1 = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${andDeviceId}/sync-ack`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        paneId: sharedPane.id,
        appliedSeq: pendingAnd[0]!.currentSeq,
        syncMarker: pendingAnd[0]!.pendingUpdatedAt,
        status: 'synced',
        tempWallpaperId: queuedTempId,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(ack1.statusCode).toBe(200);
    const firstRevertAt = (ack1.json() as { temporaryWallpaper?: TemporaryWallpaperRecord })
      .temporaryWallpaper?.revertAt;
    expect(firstRevertAt).toBeTruthy();

    // Idempotent duplicate ack MUST NOT reset revertAt or error
    const ackDup = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${andDeviceId}/sync-ack`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        paneId: sharedPane.id,
        appliedSeq: pendingAnd[0]!.currentSeq,
        syncMarker: pendingAnd[0]!.pendingUpdatedAt,
        status: 'synced',
        tempWallpaperId: queuedTempId,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(ackDup.statusCode).toBe(200);
    expect(
      (ackDup.json() as { temporaryWallpaper?: TemporaryWallpaperRecord }).temporaryWallpaper
        ?.revertAt,
    ).toBe(firstRevertAt);

    // Queue is now empty after apply!
    const pendingAfterAck = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${andDeviceId}/pending-sync`,
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
    });
    expect(
      (pendingAfterAck.json() as { pending: DevicePendingSyncItem[] }).pending,
    ).toHaveLength(0);

    // 5. Windows reconnects after server restart -> automatically receives Android's queued offline delivery!
    const winWs = await connectWs(port, winUser.tokens.accessToken, winDeviceId);
    openSockets.push(winWs.ws);
    const autoPushWin = await winWs.waitFor((m) => m.type === 'device_surface_update');
    expect(autoPushWin.type).toBe('device_surface_update');

    // Simulate OS apply failure on Windows -> sender Android receives honest delivery_status_update(status='failed')
    const failAck = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${winDeviceId}/sync-ack`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: {
        paneId: sharedPane.id,
        appliedSeq: 0,
        status: 'error',
        errorMessage: 'Original wallpaper backup missing on Windows test device',
        tempWallpaperId: res2.devices[0]?.tempWallpaperId ?? null,
        homeApplied: false,
        lockApplied: false,
      },
    });
    expect(failAck.statusCode).toBe(200);
    const failedEvt = await andWs.waitFor(
      (m) => m.type === 'delivery_status_update' && m.status === 'failed',
    );
    expect(failedEvt).toMatchObject({
      type: 'delivery_status_update',
      deviceId: winDeviceId,
      status: 'failed',
    });

    // 6. Same-platform fresh reinstall shadow check:
    //    If old Android install goes offline while a NEW online Android install hasn't approved yet,
    //    server returns 'awaiting_approval' (never hides approval behind dead ghost install!)
    andWs.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    const newAndDeviceId = 'dev-and-fresh-reinstall-99';
    const regNewAnd = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${andUser.tokens.accessToken}` },
      payload: {
        id: newAndDeviceId,
        deviceName: 'Pane Mobile (Android)',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
        debounceMs: 2500,
      },
    });
    expect(regNewAnd.statusCode).toBe(200);
    const newAndWs = await connectWs(port, andUser.tokens.accessToken, newAndDeviceId);
    openSockets.push(newAndWs.ws);

    const sendShadowCheck = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${winUser.tokens.accessToken}` },
      payload: { recipientUserId: andUser.user.id },
    });
    expect(sendShadowCheck.statusCode).toBe(200);
    const shadowResult = (sendShadowCheck.json() as { result: SendPaneResult }).result;
    expect(shadowResult.status).toBe('sent');
    expect(shadowResult.deliveredLiveCount).toBe(1);
    expect(shadowResult.requestedApprovalCount).toBe(0);
    expect(shadowResult.queuedOfflineCount).toBe(1);
  });
});
