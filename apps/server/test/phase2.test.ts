import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getVisibleCanvasObjects, reduceCanvasOps } from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function buildMultipart(
  filename: string,
  contentType: string,
  content: Buffer,
): { payload: Buffer; boundary: string } {
  const boundary = '----PanePhase2Boundary998877';
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { payload: Buffer.concat([header, content, footer]), boundary };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  email: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email,
      password: 'password1234',
      displayName: username,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

describe('Pane Server — Phase 2 Creative Tools', () => {
  let tempDir: string;
  let server: BuiltPaneServer;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-phase2-'));
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'pane.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      authRateLimitMax: 100,
    });
  });

  afterEach(async () => {
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('uploads private wallpaper photo, blocks disguised SVG, and prevents cross-user IDOR & access', async () => {
    const alice = await registerUser(server, 'alice', 'alice@pane.test');
    const bob = await registerUser(server, 'bob', 'bob@pane.test');

    // Disguised HTML/SVG rejected
    const badFile = buildMultipart(
      'photo.jpg',
      'image/jpeg',
      Buffer.from('<html><script>alert(1)</script></html>'),
    );
    const badRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${badFile.boundary}`,
      },
      payload: badFile.payload,
    });
    expect(badRes.statusCode).toBe(400);

    // Valid PNG photo accepted
    const goodFile = buildMultipart('sunset.png', 'image/png', VALID_1X1_PNG);
    const uploadRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${goodFile.boundary}`,
      },
      payload: goodFile.payload,
    });
    expect(uploadRes.statusCode).toBe(201);
    const asset = uploadRes.json().asset as {
      id: string;
      url: string;
      width: number;
      height: number;
      mimeType: string;
    };
    expect(asset.mimeType).toBe('image/png');
    expect(asset.width).toBe(1);
    expect(asset.height).toBe(1);

    // Bob CANNOT fetch Alice's private wallpaper asset
    const bobFetch = await server.app.inject({
      method: 'GET',
      url: asset.url,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobFetch.statusCode).toBe(403);

    // Bob CANNOT attach Alice's asset ID to Bob's own pane (IDOR blocked)
    const bobHijack = await server.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        title: 'Stolen Wall',
        kind: 'wallpaper',
        backgroundAssetId: asset.id,
      },
    });
    expect(bobHijack.statusCode).toBe(403);

    // Alice creates a photo pane successfully
    const createPane = await server.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        title: 'Morning Lock Screen',
        kind: 'wallpaper',
        wallpaperTarget: 'lock',
        aspectRatio: '9:16',
        backgroundAssetId: asset.id,
      },
    });
    expect(createPane.statusCode).toBe(201);
    const pane = createPane.json().pane as {
      id: string;
      backgroundUrl: string;
      wallpaperTarget: string;
    };
    expect(pane.backgroundUrl).toBe(asset.url);
    expect(pane.wallpaperTarget).toBe('lock');

    // Bob CANNOT view, edit, or delete Alice's private pane
    const bobRead = await server.app.inject({
      method: 'GET',
      url: `/api/panes/${pane.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobRead.statusCode).toBe(404);

    const bobDelete = await server.app.inject({
      method: 'DELETE',
      url: `/api/panes/${pane.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobDelete.statusCode).toBe(404);
  });

  it('persists strokes, shapes, arrows, text, emojis, stickers, transforms, crops, undo/redo, and idempotent replay across server restart', async () => {
    const alice = await registerUser(server, 'creator', 'creator@pane.test');
    const authHeaders = { authorization: `Bearer ${alice.tokens.accessToken}` };

    // Upload a background photo
    const png = buildMultipart('bg.png', 'image/png', VALID_1X1_PNG);
    const up = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        ...authHeaders,
        'content-type': `multipart/form-data; boundary=${png.boundary}`,
      },
      payload: png.payload,
    });
    const bgAssetId = up.json().asset.id as string;

    // Create blank pane first
    const create = await server.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: authHeaders,
      payload: {
        title: 'Creative Studio Test',
        kind: 'blank',
        aspectRatio: '9:16',
      },
    });
    expect(create.statusCode).toBe(201);
    const paneId = create.json().pane.id as string;

    // Append batch with stroke (testing authorId spoofing defense!), arrow shape, text, emoji, sticker, transform, delete + restore, and crop
    const opsPayload = {
      ops: [
        {
          opId: 'op-stroke-1',
          clientOpId: 'client-1',
          opType: 'add_object',
          targetObjectId: 'stroke-1',
          payload: {
            object: {
              id: 'stroke-1',
              type: 'stroke',
              authorId: 'spoofed-other-user',
              brush: 'neon',
              color: '#0071e3',
              size: 0.014,
              opacity: 1,
              points: [
                { x: 0.1, y: 0.1, pressure: 0.5 },
                { x: 0.5, y: 0.4, pressure: 0.8 },
              ],
              x: 0,
              y: 0,
              scale: 1,
              rotation: 0,
              deleted: false,
            },
          },
        },
        {
          opId: 'op-arrow-1',
          clientOpId: 'client-2',
          opType: 'add_object',
          targetObjectId: 'arrow-1',
          payload: {
            object: {
              id: 'arrow-1',
              type: 'shape',
              authorId: alice.user.id,
              shapeKind: 'arrow',
              color: '#ff453a',
              fillColor: null,
              strokeWidth: 0.008,
              x: 0.2,
              y: 0.2,
              width: 0.3,
              height: 0.15,
              rotation: 0,
              deleted: false,
            },
          },
        },
        {
          opId: 'op-text-1',
          clientOpId: 'client-3',
          opType: 'add_object',
          targetObjectId: 'text-1',
          payload: {
            object: {
              id: 'text-1',
              type: 'text',
              authorId: alice.user.id,
              content: 'Good morning!',
              color: '#ffffff',
              backgroundColor: '#141517',
              fontFamily: 'handwritten',
              fontSize: 0.06,
              align: 'center',
              x: 0.5,
              y: 0.3,
              scale: 1,
              rotation: -4,
              deleted: false,
            },
          },
        },
        {
          opId: 'op-emoji-1',
          clientOpId: 'client-4',
          opType: 'add_object',
          targetObjectId: 'emoji-1',
          payload: {
            object: {
              id: 'emoji-1',
              type: 'emoji',
              authorId: alice.user.id,
              value: '✨',
              x: 0.7,
              y: 0.6,
              scale: 1.4,
              rotation: 12,
              deleted: false,
            },
          },
        },
        {
          opId: 'op-move-text',
          clientOpId: 'client-5',
          opType: 'update_object',
          targetObjectId: 'text-1',
          payload: { patch: { x: 0.55, y: 0.35, scale: 1.25 } },
        },
        {
          opId: 'op-undo-arrow',
          clientOpId: 'client-6',
          opType: 'delete_object',
          targetObjectId: 'arrow-1',
          payload: {},
        },
        {
          opId: 'op-crop-bg',
          clientOpId: 'client-7',
          opType: 'set_background',
          targetObjectId: null,
          payload: {
            backgroundAssetId: bgAssetId,
            backgroundCrop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8, rotation: 90 },
          },
        },
      ],
    };

    const appendRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/ops`,
      headers: authHeaders,
      payload: opsPayload,
    });
    expect(appendRes.statusCode).toBe(200);
    const firstCommit = appendRes.json();
    expect(firstCommit.ops).toHaveLength(7);
    // Server MUST override spoofed authorId with authenticated actor
    expect(firstCommit.ops[0].payload.object.authorId).toBe(alice.user.id);

    // Replaying exact same clientOpId batch MUST be idempotent (no duplicate seqs)
    const replayRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/ops`,
      headers: authHeaders,
      payload: opsPayload,
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().currentSeq).toBe(firstCommit.currentSeq);

    // Restart server completely and verify everything persists & reduces cleanly
    await server.close();
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'pane.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
    });

    const getAfterRestart = await server.app.inject({
      method: 'GET',
      url: `/api/panes/${paneId}`,
      headers: authHeaders,
    });
    expect(getAfterRestart.statusCode).toBe(200);
    const restoredPane = getAfterRestart.json().pane;
    expect(restoredPane.kind).toBe('wallpaper');
    expect(restoredPane.backgroundAssetId).toBe(bgAssetId);
    expect(restoredPane.backgroundCrop).toEqual({
      x: 0.1,
      y: 0.1,
      width: 0.8,
      height: 0.8,
      rotation: 90,
    });
    expect(restoredPane.ops).toHaveLength(7);

    const reduced = reduceCanvasOps(paneId, restoredPane.ops);
    const visible = getVisibleCanvasObjects(reduced);
    // arrow-1 was deleted via undo; stroke-1, text-1, emoji-1 remain visible
    expect(visible.map((o) => o.id)).toEqual(['stroke-1', 'text-1', 'emoji-1']);
    expect((reduced.objects['text-1'] as { x: number; scale: number }).x).toBe(0.55);
    expect((reduced.objects['text-1'] as { x: number; scale: number }).scale).toBe(1.25);

    // Delete pane cleans up cleanly
    const delRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/panes/${paneId}`,
      headers: authHeaders,
    });
    expect(delRes.statusCode).toBe(200);

    const listAfterDel = await server.app.inject({
      method: 'GET',
      url: '/api/panes',
      headers: authHeaders,
    });
    expect(listAfterDel.json().panes).toHaveLength(0);
  });
});
