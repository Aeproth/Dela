import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { TrustGrantRepository } from '../src/repositories/trust-grant-repository.js';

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
  data: Record<string, string>;
}

async function createIsolatedServer() {
  const fcmCalls: RecordedFcmCall[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f07-'));
  tempDirs.push(dir);

  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as {
      message?: { data?: Record<string, string> };
    };
    fcmCalls.push({ data: parsed.message?.data ?? {} });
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
    sendDelaBurstMax: 50,
    sendDelaWindowMax: 200,
    fcmAuth: {
      projectId: 'dela-test-proj',
      staticAccessToken: 'test-fcm-bearer',
      fetchImpl: mockFetch,
    },
  });
  servers.push(server);
  return { server, fcmCalls };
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

describe('F-07 — Send Dela & Send to Friend Role and Wallpaper Permission Enforcement', () => {
  it('blocks a downgraded viewer, sticky_only, or non-wallpaper editor from overwriting a shared 1:1 Dela via Send to Friend OR direct Send Dela', async () => {
    const { server, fcmCalls } = await createIsolatedServer();
    const alice = await registerUser(server, 'f07_alice', 'Alice');
    const bob = await registerUser(server, 'f07_bob', 'Bob');
    await makeFriends(
      server,
      alice.tokens.accessToken,
      bob.user.id,
      bob.tokens.accessToken,
    );

    const aliceAuth = { Authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { Authorization: `Bearer ${bob.tokens.accessToken}` };

    // Bob registers an Android device and grants Alice an active trust grant
    const devRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: bobAuth,
      payload: {
        id: 'dev-f07-bob-android',
        deviceName: 'Bob Phone',
        platform: 'android',
        osVersion: 'Android 15',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-f07-bob-1234567890',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devRes.statusCode).toBe(200);

    // Bob creates and owns the shared 1:1 Dela with Alice
    const sharedRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${alice.user.id}`,
      headers: bobAuth,
    });
    expect(sharedRes.statusCode).toBe(200);
    const sharedDela = (sharedRes.json() as { dela: { id: string; currentSeq: number } }).dela;

    // Bob puts initial content on his shared Dela
    const initOpRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDela.id}/ops`,
      headers: bobAuth,
      payload: {
        ops: [
          {
            opId: 'bob-init-op-1',
            clientOpId: 'bob-init-c-1',
            opType: 'add_object',
            targetObjectId: 'bob-keep-obj',
            payload: {
              object: {
                id: 'bob-keep-obj',
                type: 'text',
                authorId: bob.user.id,
                content: 'Bob original content',
                color: '#111111',
                backgroundColor: null,
                fontFamily: 'sans',
                fontSize: 0.05,
                align: 'center',
                x: 0.5,
                y: 0.5,
                scale: 1,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });
    expect(initOpRes.statusCode).toBe(200);
    const initialSeq = (initOpRes.json() as { currentSeq: number }).currentSeq;

    // Bob creates an active trust grant for Alice on his Android device
    const grantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: bobAuth,
      payload: {
        deviceId: 'dev-f07-bob-android',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedDelaId: sharedDela.id,
      },
    });
    expect(grantRes.statusCode).toBe(201);

    // Clear initial pending sync so we can verify 0 new pending syncs or FCM pushes occur
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-f07-bob-android/sync-ack',
      headers: bobAuth,
      payload: { delaId: sharedDela.id, appliedSeq: initialSeq, status: 'synced' },
    });

    // Alice prepares content on her own private personal canvas
    const personalRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: aliceAuth,
    });
    expect(personalRes.statusCode).toBe(200);
    const personalDela = (personalRes.json() as { dela: { id: string } }).dela;

    const alicePersonalOp = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/ops`,
      headers: aliceAuth,
      payload: {
        ops: [
          {
            opId: 'alice-priv-op-1',
            clientOpId: 'alice-priv-c-1',
            opType: 'add_object',
            targetObjectId: 'alice-overwrite-obj',
            payload: {
              object: {
                id: 'alice-overwrite-obj',
                type: 'text',
                authorId: alice.user.id,
                content: 'Unauthorized overwrite attempt',
                color: '#ff0000',
                backgroundColor: null,
                fontFamily: 'sans',
                fontSize: 0.06,
                align: 'center',
                x: 0.5,
                y: 0.4,
                scale: 1,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });
    expect(alicePersonalOp.statusCode).toBe(200);

    const restrictedRoles: Array<{
      label: string;
      role: 'viewer' | 'sticky_only' | 'editor';
      canChangeWallpaper: boolean;
    }> = [
      { label: 'viewer', role: 'viewer', canChangeWallpaper: false },
      { label: 'sticky_only', role: 'sticky_only', canChangeWallpaper: false },
      {
        label: 'editor without wallpaper permission',
        role: 'editor',
        canChangeWallpaper: false,
      },
    ];

    for (const tc of restrictedRoles) {
      // Bob downgrades Alice on the shared 1:1 Dela
      const patchRes = await server.app.inject({
        method: 'PATCH',
        url: `/api/delas/${sharedDela.id}/members/${alice.user.id}`,
        headers: bobAuth,
        payload: { role: tc.role, canChangeWallpaper: tc.canChangeWallpaper },
      });
      expect(patchRes.statusCode).toBe(200);

      fcmCalls.length = 0;

      // 1. Direct Send Dela on the shared Dela MUST be rejected with 403
      const directSend = await server.app.inject({
        method: 'POST',
        url: `/api/delas/${sharedDela.id}/send`,
        headers: aliceAuth,
        payload: { recipientUserId: bob.user.id },
      });
      expect(directSend.statusCode, `direct send for ${tc.label}`).toBe(403);

      // 2. Send to Friend from Alice's personal canvas MUST ALSO be rejected with 403
      const personalSend = await server.app.inject({
        method: 'POST',
        url: `/api/delas/${personalDela.id}/send`,
        headers: aliceAuth,
        payload: { recipientUserId: bob.user.id },
      });
      expect(personalSend.statusCode, `personal send for ${tc.label}`).toBe(403);

      // 3. Zero FCM pushes, zero pending sync, and shared Dela content/seq completely unchanged!
      expect(fcmCalls).toHaveLength(0);

      const pendingAfter = (
        await server.app.inject({
          method: 'GET',
          url: '/api/devices/dev-f07-bob-android/pending-sync',
          headers: bobAuth,
        })
      ).json() as { pending: unknown[] };
      expect(pendingAfter.pending).toHaveLength(0);

      const surfaceAfter = (
        await server.app.inject({
          method: 'GET',
          url: `/api/delas/${sharedDela.id}/surface?target=android_wallpaper`,
          headers: bobAuth,
        })
      ).json() as { surface: { seq: number; objects: Array<{ content?: string }> } };
      expect(surfaceAfter.surface.seq).toBe(initialSeq);
      expect(surfaceAfter.surface.objects).toHaveLength(1);
      expect(surfaceAfter.surface.objects[0]?.content).toBe('Bob original content');

      // 4. Defense-in-depth: TrustGrantRepository.findActiveTargetsForManualSend also returns []
      const trustRepo = new TrustGrantRepository(server.db);
      const targets = trustRepo.findActiveTargetsForManualSend({
        delaId: sharedDela.id,
        actorUserId: alice.user.id,
        recipientUserId: bob.user.id,
      });
      expect(targets, `defense-in-depth targets for ${tc.label}`).toHaveLength(0);
    }

    // Restoring Alice to editor with canChangeWallpaper=true restores normal Send to Friend delivery
    const restoreRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/delas/${sharedDela.id}/members/${alice.user.id}`,
      headers: bobAuth,
      payload: { role: 'editor', canChangeWallpaper: true },
    });
    expect(restoreRes.statusCode).toBe(200);

    fcmCalls.length = 0;
    const allowedSend = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDela.id}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    expect(allowedSend.statusCode).toBe(200);
    expect((allowedSend.json() as { result: { status: string } }).result.status).toBe('sent');
    expect(fcmCalls).toHaveLength(1);
    expect(fcmCalls[0]?.data.type).toBe('device_surface_update');
  });

  it('rejects all alternate wallpaper modification paths (PATCH, REST set_background, mixed batch ops, WS submit_ops) BEFORE any state mutation', async () => {
    const { server } = await createIsolatedServer();
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const owner = await registerUser(server, 'f07_alt_owner', 'Owner');
    const editorNoWall = await registerUser(server, 'f07_alt_ed', 'Editor NoWall');
    await makeFriends(
      server,
      owner.tokens.accessToken,
      editorNoWall.user.id,
      editorNoWall.tokens.accessToken,
    );
    const ownerAuth = { Authorization: `Bearer ${owner.tokens.accessToken}` };
    const edAuth = { Authorization: `Bearer ${editorNoWall.tokens.accessToken}` };

    // Upload a valid 1x1 PNG for each user
    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d651780000000049454e44ae426082',
      'hex',
    );
    const uploadPng = async (token: string) => {
      const boundary = '----DelaF07Boundary';
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bg.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        png1x1,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { asset: { id: string } }).asset.id;
    };

    const ownerBgId = await uploadPng(owner.tokens.accessToken);
    const editorBgId = await uploadPng(editorNoWall.tokens.accessToken);

    const delaRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: ownerAuth,
      payload: {
        title: 'Owner Wallpaper Dela',
        kind: 'wallpaper',
        wallpaperTarget: 'both',
        aspectRatio: '9:16',
        backgroundAssetId: ownerBgId,
      },
    });
    expect(delaRes.statusCode).toBe(201);
    const delaId = (delaRes.json() as { dela: { id: string } }).dela.id;

    // Add collaborator as editor WITHOUT canChangeWallpaper
    const addRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/members`,
      headers: ownerAuth,
      payload: {
        userId: editorNoWall.user.id,
        role: 'editor',
        canChangeWallpaper: false,
      },
    });
    expect(addRes.statusCode).toBe(201);

    // 1. PATCH /api/delas/:id attempting to change backgroundAssetId or backgroundCrop -> 403
    const patchBg = await server.app.inject({
      method: 'PATCH',
      url: `/api/delas/${delaId}`,
      headers: edAuth,
      payload: { backgroundAssetId: editorBgId },
    });
    expect(patchBg.statusCode).toBe(403);

    const patchCrop = await server.app.inject({
      method: 'PATCH',
      url: `/api/delas/${delaId}`,
      headers: edAuth,
      payload: { backgroundCrop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5, rotation: 0 } },
    });
    expect(patchCrop.statusCode).toBe(403);

    // 2. REST POST /api/delas/:id/ops with a MIXED batch [add_object, set_background] ->
    // MUST reject the entire batch with 403 BEFORE committing even the add_object!
    const mixedBatch = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/ops`,
      headers: edAuth,
      payload: {
        ops: [
          {
            opId: 'f07-mixed-add',
            clientOpId: 'f07-mixed-add-c',
            opType: 'add_object',
            targetObjectId: 'f07-should-not-commit',
            payload: {
              object: {
                id: 'f07-should-not-commit',
                type: 'text',
                authorId: editorNoWall.user.id,
                content: 'Should not persist',
                color: '#000000',
                backgroundColor: null,
                fontFamily: 'sans',
                fontSize: 0.05,
                align: 'center',
                x: 0.5,
                y: 0.5,
                scale: 1,
                rotation: 0,
                deleted: false,
              },
            },
          },
          {
            opId: 'f07-mixed-bg',
            clientOpId: 'f07-mixed-bg-c',
            opType: 'set_background',
            targetObjectId: null,
            payload: {
              backgroundAssetId: editorBgId,
              backgroundCrop: null,
              backgroundColor: null,
            },
          },
        ],
      },
    });
    expect(mixedBatch.statusCode).toBe(403);

    // 3. WebSocket submit_ops with mixed batch [add_object, set_background] -> FORBIDDEN, 0 ops committed
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { authorization: `Bearer ${editorNoWall.tokens.accessToken}` },
    });
    const wsMessages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        wsMessages.push(msg);
        if (msg.type === 'connected') resolve();
      });
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'join_dela', delaId, lastSeq: 0 }));
    await new Promise((r) => setTimeout(r, 80));

    ws.send(
      JSON.stringify({
        type: 'submit_ops',
        delaId,
        ops: [
          {
            opId: 'f07-ws-add',
            clientOpId: 'f07-ws-add-c',
            opType: 'add_object',
            targetObjectId: 'f07-ws-should-not-commit',
            payload: {
              object: {
                id: 'f07-ws-should-not-commit',
                type: 'text',
                authorId: editorNoWall.user.id,
                content: 'WS should not persist',
                color: '#000000',
                backgroundColor: null,
                fontFamily: 'sans',
                fontSize: 0.05,
                align: 'center',
                x: 0.5,
                y: 0.5,
                scale: 1,
                rotation: 0,
                deleted: false,
              },
            },
          },
          {
            opId: 'f07-ws-bg',
            clientOpId: 'f07-ws-bg-c',
            opType: 'set_background',
            targetObjectId: null,
            payload: {
              backgroundAssetId: editorBgId,
              backgroundCrop: null,
              backgroundColor: null,
            },
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(wsMessages.some((m) => m.type === 'error' && m.code === 'FORBIDDEN')).toBe(true);
    ws.close();

    // Verify 0 ops were committed and backgroundAssetId is still strictly ownerBgId
    const delaAfterRejected = (
      await server.app.inject({
        method: 'GET',
        url: `/api/delas/${delaId}`,
        headers: ownerAuth,
      })
    ).json() as { dela: { currentSeq: number; backgroundAssetId: string; ops: unknown[] } };
    expect(delaAfterRejected.dela.currentSeq).toBe(0);
    expect(delaAfterRejected.dela.ops).toHaveLength(0);
    expect(delaAfterRejected.dela.backgroundAssetId).toBe(ownerBgId);

    // 4. clear_canvas by editor without wallpaper permission MUST NOT clear or change backgroundAssetId
    const clearRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/ops`,
      headers: edAuth,
      payload: {
        ops: [
          {
            opId: 'f07-clear-1',
            clientOpId: 'f07-clear-1-c',
            opType: 'clear_canvas',
            targetObjectId: null,
            payload: {},
          },
        ],
      },
    });
    expect(clearRes.statusCode).toBe(200);

    const surfaceAfterClear = (
      await server.app.inject({
        method: 'GET',
        url: `/api/delas/${delaId}/surface?target=android_wallpaper`,
        headers: ownerAuth,
      })
    ).json() as { surface: { background: { assetId: string | null } } };
    expect(surfaceAfterClear.surface.background.assetId).toBe(ownerBgId);
  });

  it('prevents a downgraded user from hijacking or silently rebinding an active trust grant via a newly created Dela B (bound AND unbound grants)', async () => {
    const { server, fcmCalls } = await createIsolatedServer();
    const bob = await registerUser(server, 'f07_rebind_bob', 'Bob Owner');
    const alice = await registerUser(server, 'f07_rebind_alice', 'Alice Downgraded');
    const bobAuth = { Authorization: `Bearer ${bob.tokens.accessToken}` };
    const aliceAuth = { Authorization: `Bearer ${alice.tokens.accessToken}` };

    await makeFriends(
      server,
      alice.tokens.accessToken,
      bob.user.id,
      bob.tokens.accessToken,
    );

    // Bob registers his closed Android phone
    const devRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: bobAuth,
      payload: {
        id: 'dev-f07-rebind-bob',
        deviceName: 'Bob Phone',
        platform: 'android',
        osVersion: 'Android 15',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-f07-rebind-1234567890',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devRes.statusCode).toBe(200);

    // Bob creates Dela A and adds Alice as editor with wallpaper rights
    const delaARes = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: bobAuth,
      payload: {
        title: 'Bob Original Dela A',
        kind: 'blank',
        wallpaperTarget: 'both',
        aspectRatio: '9:16',
      },
    });
    expect(delaARes.statusCode).toBe(201);
    const delaAId = (delaARes.json() as { dela: { id: string } }).dela.id;

    const addAliceA = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaAId}/members`,
      headers: bobAuth,
      payload: { userId: alice.user.id, role: 'editor', canChangeWallpaper: true },
    });
    expect(addAliceA.statusCode).toBe(201);

    // Bob grants Alice an active trust grant bound to Dela A
    const grantRes = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: bobAuth,
      payload: {
        deviceId: 'dev-f07-rebind-bob',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedDelaId: delaAId,
      },
    });
    expect(grantRes.statusCode).toBe(201);
    const grantId = (grantRes.json() as { grant: { id: string } }).grant.id;

    // Bob downgrades Alice to viewer on Dela A WITHOUT revoking the trust grant
    const downgradeRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/delas/${delaAId}/members/${alice.user.id}`,
      headers: bobAuth,
      payload: { role: 'viewer', canChangeWallpaper: false },
    });
    expect(downgradeRes.statusCode).toBe(200);

    // Verify any previously queued pending sync on Dela A is ALSO withheld from Bob's phone after downgrade!
    const pendingAfterDowngrade = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-f07-rebind-bob/pending-sync',
      headers: bobAuth,
    });
    expect(pendingAfterDowngrade.statusCode).toBe(200);
    expect((pendingAfterDowngrade.json() as { pending: unknown[] }).pending).toHaveLength(0);

    // ATTACK CHAIN: Alice creates brand-new Dela B where Alice is owner and adds Bob as member
    const delaBRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: aliceAuth,
      payload: {
        title: 'Alice Sneaky Dela B',
        kind: 'blank',
        wallpaperTarget: 'both',
        aspectRatio: '9:16',
      },
    });
    expect(delaBRes.statusCode).toBe(201);
    const delaBId = (delaBRes.json() as { dela: { id: string } }).dela.id;

    const addBobB = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaBId}/members`,
      headers: aliceAuth,
      payload: { userId: bob.user.id, role: 'editor', canChangeWallpaper: true },
    });
    expect(addBobB.statusCode).toBe(201);

    // 1. Direct POST /api/delas/:delaB/send MUST fail (403) and NEVER rebind Bob's grant to Dela B
    fcmCalls.length = 0;
    const directAttack = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaBId}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    expect(directAttack.statusCode).toBe(403);
    expect(fcmCalls).toHaveLength(0);

    // Verify grant is STILL bound strictly to Dela A (never moved to Dela B)
    const grantAfterDirect = (
      await server.app.inject({
        method: 'GET',
        url: `/api/trust-grants/${grantId}`,
        headers: bobAuth,
      })
    ).json() as { grant: { linkedDelaId: string | null; status: string } };
    expect(grantAfterDirect.grant.linkedDelaId).toBe(delaAId);
    expect(grantAfterDirect.grant.status).toBe('active');

    // 2. Personal canvas "Send to Friend" MUST ALSO fail (403) instead of picking newer Dela B
    const alicePersonalRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: aliceAuth,
    });
    const alicePersonalId = (alicePersonalRes.json() as { dela: { id: string } }).dela.id;

    fcmCalls.length = 0;
    const s2fAttack = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${alicePersonalId}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    expect(s2fAttack.statusCode).toBe(403);
    expect(fcmCalls).toHaveLength(0);

    // 3. Direct repository check: bindGrantToDelaIfUnbound MUST NOT overwrite an existing linked_dela_id
    const repo = new TrustGrantRepository(server.db);
    expect(repo.bindGrantToDelaIfUnbound(grantId, delaBId)).toBe(false);
    expect(repo.findById(grantId)?.linkedDelaId).toBe(delaAId);
    expect(
      repo.findActiveTargetsForManualSend({
        delaId: delaBId,
        actorUserId: alice.user.id,
        recipientUserId: bob.user.id,
      }),
    ).toHaveLength(0);

    // 4. Unbound grant variant (linkedDelaId = null): even if Bob's grant had linkedDelaId = null,
    // downgrading Alice on Bob's Dela A MUST STILL block Alice from binding it to her new Dela B!
    const clearLinkRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${grantId}`,
      headers: bobAuth,
      payload: { linkedDelaId: null },
    });
    expect(clearLinkRes.statusCode).toBe(200);

    fcmCalls.length = 0;
    const unboundDirectAttack = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaBId}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    expect(unboundDirectAttack.statusCode).toBe(403);
    expect(fcmCalls).toHaveLength(0);
    expect(repo.findById(grantId)?.linkedDelaId).toBeNull();

    const unboundS2fAttack = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${alicePersonalId}/send`,
      headers: aliceAuth,
      payload: { recipientUserId: bob.user.id },
    });
    expect(unboundS2fAttack.statusCode).toBe(403);
    expect(fcmCalls).toHaveLength(0);
    expect(repo.findById(grantId)?.linkedDelaId).toBeNull();
  });
});
