import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  ImageCanvasObject,
  StickyCanvasObject,
  SurfaceRenderDocument,
  WsServerMessage,
} from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

interface AuthPayload {
  user: { id: string; username: string };
  tokens: { accessToken: string };
}

function buildMultipartPng(filename: string) {
  const boundary = '----DelaPhaseBBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, VALID_1X1_PNG, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function connectWs(port: number, token: string) {
  return new Promise<{
    ws: WebSocket;
    waitFor: (pred: (m: WsServerMessage) => boolean) => Promise<WsServerMessage>;
  }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const inbox: WsServerMessage[] = [];
    const waiters: Array<{
      pred: (m: WsServerMessage) => boolean;
      resolve: (m: WsServerMessage) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as WsServerMessage;
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.pred(msg)) {
          clearTimeout(waiters[i]!.timer);
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(msg);
        }
      }
    });

    const waitFor = (pred: (m: WsServerMessage) => boolean) => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise<WsServerMessage>((res, rej) => {
        const timer = setTimeout(() => rej(new Error('WS timeout')), 4000);
        waiters.push({ pred, resolve: res, timer });
      });
    };

    ws.on('open', async () => {
      await waitFor((m) => m.type === 'connected');
      resolve({ ws, waitFor });
    });
    ws.on('error', reject);
  });
}

describe('Dela Server — Phase B: Independent Sticky Notes, Image Objects & Surface Render Spec', () => {
  let tmpDir: string;
  let server: BuiltDelaServer;
  let port: number;
  let alice: AuthPayload;
  let bob: AuthPayload;
  let carol: AuthPayload;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-phase-b-'));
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

    const reg = async (username: string): Promise<AuthPayload> => {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username,
          email: `${username}@dela.local`,
          password: 'strongpassword123',
          displayName: username,
        },
      });
      return res.json() as AuthPayload;
    };

    alice = await reg('pb_alice');
    bob = await reg('pb_bob');
    carol = await reg('pb_carol');

    // Alice & Bob become friends; Carol remains an outsider
    const fReq = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { targetUserId: bob.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fReq.friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
  });

  afterAll(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists independent sticky notes & image objects, enforces shared canvas asset ACL, and serves canonical SurfaceRenderDocuments', async () => {
    const uploadAsset = async (token: string, kind: string, name: string) => {
      const mp = buildMultipartPng(name);
      const res = await server.app.inject({
        method: 'POST',
        url: `/api/assets?kind=${kind}`,
        headers: { authorization: `Bearer ${token}`, ...mp.headers },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { asset: { id: string } }).asset.id;
    };

    const bgAssetId = await uploadAsset(alice.tokens.accessToken, 'wallpaper', 'bg.png');
    const photoObjAssetId = await uploadAsset(alice.tokens.accessToken, 'sticker', 'photo.png');
    const carolPrivateAssetId = await uploadAsset(
      carol.tokens.accessToken,
      'sticker',
      'secret.png',
    );

    // Create shared 9:16 Dela with background + invite Bob as editor
    const delaRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        title: 'Living Surface',
        kind: 'wallpaper',
        wallpaperTarget: 'both',
        aspectRatio: '9:16',
        backgroundAssetId: bgAssetId,
      },
    });
    expect(delaRes.statusCode).toBe(201);
    const { dela } = delaRes.json() as { dela: { id: string } };

    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/members`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { userId: bob.user.id, role: 'editor', canChangeWallpaper: true },
    });

    // Security: Bob CANNOT inject Carol's private unshared asset onto the Dela
    const stealAttempt = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/ops`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'steal-op',
            clientOpId: 'steal-c',
            opType: 'add_object',
            targetObjectId: 'img-steal',
            payload: {
              object: {
                id: 'img-steal',
                type: 'image',
                authorId: bob.user.id,
                assetId: carolPrivateAssetId,
                fit: 'cover',
                borderRadius: 0.06,
                opacity: 1,
                x: 0.2,
                y: 0.2,
                width: 0.3,
                height: 0.3,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });
    expect(stealAttempt.statusCode).toBe(403);

    // Alice places 2 independent sticky notes (with distinct positions/sizes/rotations/doodles) + 1 independent image object
    const stickyA: StickyCanvasObject = {
      id: 'sticky-a',
      type: 'sticky_note',
      authorId: alice.user.id,
      title: 'Note A',
      content: 'Don’t forget umbrella',
      colorTheme: 'cream',
      backgroundColor: null,
      textColor: null,
      fontFamily: 'handwritten',
      fontSize: 0.036,
      align: 'left',
      doodleStrokes: [
        {
          id: 'ds-1',
          type: 'stroke',
          authorId: alice.user.id,
          brush: 'pen',
          color: '#1c1917',
          size: 0.02,
          opacity: 1,
          points: [
            { x: 0.2, y: 0.7 },
            { x: 0.8, y: 0.75 },
          ],
          x: 0,
          y: 0,
          scale: 1,
          rotation: 0,
          deleted: false,
        },
      ],
      imageAssetId: null,
      x: 0.1,
      y: 0.22,
      width: 0.4,
      height: 0.22,
      rotation: -5,
      pinned: true,
      deleted: false,
    };

    const stickyB: StickyCanvasObject = {
      ...stickyA,
      id: 'sticky-b',
      title: 'Note B',
      content: 'Dinner at 7?',
      colorTheme: 'rose',
      doodleStrokes: [],
      x: 0.52,
      y: 0.35,
      rotation: 4,
    };

    const photoObj: ImageCanvasObject = {
      id: 'photo-obj-1',
      type: 'image',
      authorId: alice.user.id,
      assetId: photoObjAssetId,
      fit: 'cover',
      borderRadius: 0.08,
      opacity: 1,
      x: 0.18,
      y: 0.58,
      width: 0.44,
      height: 0.25,
      rotation: 3,
      deleted: false,
    };

    const addRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela.id}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-sa',
            clientOpId: 'c-sa',
            opType: 'add_object',
            targetObjectId: stickyA.id,
            payload: { object: stickyA },
          },
          {
            opId: 'op-sb',
            clientOpId: 'c-sb',
            opType: 'add_object',
            targetObjectId: stickyB.id,
            payload: { object: stickyB },
          },
          {
            opId: 'op-img',
            clientOpId: 'c-img',
            opType: 'add_object',
            targetObjectId: photoObj.id,
            payload: { object: photoObj },
          },
        ],
      },
    });
    expect(addRes.statusCode).toBe(200);

    // Collaborator Bob CAN fetch the shared canvas image asset; outsider Carol gets 403!
    const bobFetchImg = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${photoObjAssetId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobFetchImg.statusCode).toBe(200);

    const carolFetchImg = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${photoObjAssetId}`,
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
    });
    expect(carolFetchImg.statusCode).toBe(403);

    // Bob moves, resizes, rotates & edits ONLY sticky-a over live WebSocket without affecting sticky-b or photo-obj-1
    const wsAlice = await connectWs(port, alice.tokens.accessToken);
    const wsBob = await connectWs(port, bob.tokens.accessToken);
    wsAlice.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
    wsBob.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
    await wsAlice.waitFor((m) => m.type === 'dela_joined');
    await wsBob.waitFor((m) => m.type === 'dela_joined');

    wsBob.ws.send(
      JSON.stringify({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'op-bob-edit-sa',
            clientOpId: 'c-bob-edit-sa',
            opType: 'update_object',
            targetObjectId: 'sticky-a',
            payload: {
              patch: {
                x: 0.16,
                y: 0.28,
                width: 0.46,
                height: 0.26,
                rotation: 9,
                colorTheme: 'mint',
                content: 'Got the umbrella!',
              },
            },
          },
        ],
      }),
    );

    await wsAlice.waitFor(
      (m) =>
        m.type === 'ops_broadcast' &&
        m.ops.some((o) => o.targetObjectId === 'sticky-a'),
    );

    wsAlice.ws.close();
    wsBob.ws.close();

    // Canonical surface endpoint for android_wallpaper vs android_sticky_widget
    const wallRes = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${dela.id}/surface?target=android_wallpaper`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(wallRes.statusCode).toBe(200);
    const { surface: wallDoc } = wallRes.json() as { surface: SurfaceRenderDocument };
    expect(wallDoc.specVersion).toBe(1);
    expect(wallDoc.background.assetId).toBe(bgAssetId);
    expect(wallDoc.objects).toHaveLength(3);
    expect(wallDoc.referencedAssetIds.sort()).toEqual(
      [bgAssetId, photoObjAssetId].sort(),
    );

    const editedA = wallDoc.objects.find((o) => o.id === 'sticky-a') as StickyCanvasObject;
    const untouchedB = wallDoc.objects.find((o) => o.id === 'sticky-b') as StickyCanvasObject;
    expect(editedA.x).toBe(0.16);
    expect(editedA.width).toBe(0.46);
    expect(editedA.rotation).toBe(9);
    expect(editedA.colorTheme).toBe('mint');
    expect(editedA.content).toBe('Got the umbrella!');
    expect(editedA.doodleStrokes).toHaveLength(1);
    expect(untouchedB.colorTheme).toBe('rose');
    expect(untouchedB.rotation).toBe(4);

    const widgetRes = await server.app.inject({
      method: 'GET',
      url: `/api/delas/${dela.id}/surface?target=android_sticky_widget`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(widgetRes.statusCode).toBe(200);
    const { surface: widgetDoc } = widgetRes.json() as { surface: SurfaceRenderDocument };
    expect(widgetDoc.background.assetId).toBeNull();
    expect(widgetDoc.objects).toHaveLength(3);
    expect(widgetDoc.referencedAssetIds).toEqual([photoObjAssetId]);
  });
});
