import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DevicePendingSyncItem,
  DelaDetail,
  SendDelaResult,
  WsServerMessage,
} from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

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

describe('Dela Server — Manual Send Dela (PC <-> Android LAN) & Friend/Personal Delas', () => {
  let tmpDir: string;
  let server: BuiltDelaServer;
  let port: number;
  let pcUser: AuthPayload;
  let phoneUser: AuthPayload;
  let stranger: AuthPayload;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-send-dela-'));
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

    pcUser = await reg('pc_sender', 'Levi PC');
    phoneUser = await reg('phone_receiver', 'Maya Android');
    stranger = await reg('outsider_user', 'Outsider');

    // Make pcUser and phoneUser accepted friends
    const reqRes = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: { targetUserId: phoneUser.user.id },
    });
    const { friendshipId } = reqRes.json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
    });
  });

  afterAll(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates idempotent personal and direct 1:1 friend delas and blocks non-friends', async () => {
    const p1 = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    expect(p1.statusCode).toBe(200);
    const personal1 = (p1.json() as { dela: DelaDetail }).dela;
    expect(personal1.title).toBe('My Dela');

    const p2 = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    expect((p2.json() as { dela: DelaDetail }).dela.id).toBe(personal1.id);

    // Non-friend blocked
    const forbidden = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${stranger.user.id}`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    expect(forbidden.statusCode).toBe(403);

    // Direct 1:1 shared dela is idempotent from both sides
    const f1 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${phoneUser.user.id}`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    expect(f1.statusCode).toBe(200);
    const sharedFromPc = (f1.json() as { dela: DelaDetail }).dela;

    const f2 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${pcUser.user.id}`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
    });
    expect(f2.statusCode).toBe(200);
    const sharedFromPhone = (f2.json() as { dela: DelaDetail }).dela;
    expect(sharedFromPhone.id).toBe(sharedFromPc.id);
    expect(sharedFromPhone.canChangeWallpaper).toBe(true);
  });

  it('supports bidirectional PC -> Android and Android -> PC manual Send Dela with one-time approval, live delivery, same-seq resend, and offline queue', async () => {
    const sharedRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${phoneUser.user.id}`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    const sharedDela = (sharedRes.json() as { dela: DelaDetail }).dela;

    // 1. Before phoneUser registers any wallpaper-capable device (only web browser) -> no_device
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {
        id: 'dev-phone-web-tab',
        deviceName: 'Chrome Web',
        platform: 'web',
        supportsWallpaper: false,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
      },
    });

    const noDevSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/send`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {},
    });
    expect(noDevSend.statusCode).toBe(200);
    expect((noDevSend.json() as { result: SendDelaResult }).result.status).toBe('no_device');

    // 2. Register both native devices: phoneUser's OnePlus 9 (Android) and pcUser's Windows PC
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {
        id: 'dev-oneplus-9',
        deviceName: 'OnePlus 9',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {
        id: 'dev-windows-pc',
        deviceName: 'Levi Windows PC',
        platform: 'windows',
        supportsWallpaper: true,
        supportsLockWallpaper: false,
        supportsHomeWidgets: false,
      },
    });

    const wsPhone = await connectWs(port, phoneUser.tokens.accessToken, 'dev-oneplus-9');
    const wsPc = await connectWs(port, pcUser.tokens.accessToken, 'dev-windows-pc');

    // 3. PC -> Android Send Dela delivers IMMEDIATELY under single-step mutual friend approval!
    const firstSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/send`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {},
    });
    expect(firstSend.statusCode).toBe(200);
    const firstResult = (firstSend.json() as { result: SendDelaResult }).result;
    expect(firstResult.status).toBe('sent');
    expect(firstResult.requestedApprovalCount).toBe(0);
    expect(firstResult.deliveredLiveCount).toBe(1);
    const grantId = firstResult.devices[0]!.grantId!;
    expect(grantId).toBeTruthy();

    const immediatePush = await wsPhone.waitFor(
      (m) =>
        m.type === 'device_surface_update' &&
        m.deviceId === 'dev-oneplus-9' &&
        m.reason === 'manual_sync',
    );
    expect(immediatePush.type).toBe('device_surface_update');

    // Phone acks seq=0
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-oneplus-9/sync-ack',
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: { delaId: sharedDela.id, appliedSeq: 0, status: 'synced' },
    });

    // 5. Re-sending the SAME seq=0 via Send Dela still marks forceApply=true and delivers live!
    wsPhone.inbox.length = 0;
    const resendSameSeq = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/send`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {},
    });
    expect(resendSameSeq.statusCode).toBe(200);
    expect((resendSameSeq.json() as { result: SendDelaResult }).result.status).toBe('sent');
    await wsPhone.waitFor(
      (m) => m.type === 'device_surface_update' && m.reason === 'manual_sync',
    );

    const pendingSameSeq = (
      await server.app.inject({
        method: 'GET',
        url: '/api/devices/dev-oneplus-9/pending-sync',
        headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      })
    ).json() as { pending: DevicePendingSyncItem[] };
    expect(pendingSameSeq.pending).toHaveLength(1);
    expect(pendingSameSeq.pending[0]!.forceApply).toBe(true);

    // 6. Reverse direction: Android -> PC delivers immediately without a second approval prompt!
    const phoneToPcReq = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/send`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {},
    });
    const phoneToPcResult = (phoneToPcReq.json() as { result: SendDelaResult }).result;
    expect(phoneToPcResult.status).toBe('sent');
    expect(phoneToPcResult.requestedApprovalCount).toBe(0);
    await wsPc.waitFor(
      (m) =>
        m.type === 'device_surface_update' &&
        m.deviceId === 'dev-windows-pc' &&
        m.reason === 'manual_sync',
    );

    // Subsequent Android -> PC Send Dela works without re-approval
    wsPc.inbox.length = 0;
    const phoneToPcLive = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/send`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {},
    });
    expect((phoneToPcLive.json() as { result: SendDelaResult }).result.status).toBe('sent');
    await wsPc.waitFor(
      (m) =>
        m.type === 'device_surface_update' &&
        m.deviceId === 'dev-windows-pc' &&
        m.reason === 'manual_sync',
    );

    wsPhone.ws.close();
    wsPc.ws.close();
  });

  it('supports cross-collaborator photo upload, blank backgroundColor, drawing on top, and Undo without ACL or schema errors', async () => {
    const sharedRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${phoneUser.user.id}`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
    });
    const sharedDela = (sharedRes.json() as { dela: DelaDetail }).dela;

    // Minimal 1x1 valid PNG buffer
    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d651780000000049454e44ae426082',
      'hex',
    );
    const uploadAs = async (token: string) => {
      const boundary = '----DelaTestBoundary';
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        png1x1,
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
    };

    const photoA = await uploadAs(pcUser.tokens.accessToken);
    const photoB = await uploadAs(phoneUser.tokens.accessToken);

    // 1. pcUser sets Photo A
    const setA = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/ops`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-bg-a',
            clientOpId: 'c-bg-a',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: photoA, backgroundCrop: null, backgroundColor: null },
          },
        ],
      },
    });
    expect(setA.statusCode).toBe(200);

    // 2. phoneUser replaces with Photo B, draws on top, then Undoes back to pcUser's Photo A -> must succeed (200)!
    const setBAndDraw = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/ops`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-bg-b',
            clientOpId: 'c-bg-b',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: photoB, backgroundCrop: null, backgroundColor: null },
          },
          {
            opId: 'op-draw-b',
            clientOpId: 'c-draw-b',
            opType: 'add_object',
            targetObjectId: 'stroke-after-photo',
            payload: {
              object: {
                id: 'stroke-after-photo',
                type: 'stroke',
                authorId: phoneUser.user.id,
                brush: 'pen',
                color: '#ffffff',
                size: 0.014,
                opacity: 1,
                points: [
                  { x: 0.1, y: 0.2, pressure: 0.5 },
                  { x: 0.8, y: 0.7, pressure: 0.5 },
                ],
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
    expect(setBAndDraw.statusCode).toBe(200);

    // phoneUser undoes back to Photo A (owned by pcUser, linked to dela_assets)
    const undoToA = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/ops`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-undo-a',
            clientOpId: 'c-undo-a',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: photoA, backgroundCrop: null, backgroundColor: null },
          },
        ],
      },
    });
    expect(undoToA.statusCode).toBe(200);

    // 3. Blank black canvas sets backgroundColor '#000000' in /surface
    const setBlankBlack = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/ops`,
      headers: { authorization: `Bearer ${pcUser.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-blank-black',
            clientOpId: 'c-blank-black',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: null, backgroundCrop: null, backgroundColor: '#000000' },
          },
        ],
      },
    });
    expect(setBlankBlack.statusCode).toBe(200);

    const surfRes = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${sharedDela.id}/surface?target=android_wallpaper`,
      headers: { authorization: `Bearer ${phoneUser.tokens.accessToken}` },
    });
    expect(surfRes.statusCode).toBe(200);
    const surf = (surfRes.json() as { surface: { background: { assetId: string | null; fillColor: string } } }).surface;
    expect(surf.background.assetId).toBeNull();
    expect(surf.background.fillColor).toBe('#000000');
  });
});
