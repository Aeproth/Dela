import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  TEMPORARY_WALLPAPER_DURATION_MS,
  type AuthResponse,
  type FriendsOverview,
  type DelaDetail,
  type SendDelaResult,
  type SharedWallpaperRecord,
  type StickyNoteRecord,
  type StickyNotesOverview,
  type TemporaryWallpaperRecord,
} from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const ALT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function createTempServer(initialTimeMs = Date.UTC(2026, 11, 22, 12, 0, 0), listen = false) {
  let fakeNow = initialTimeMs;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-audit-reg-'));
  const server = await buildApp(
    {
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'dela.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    },
    { now: () => fakeNow },
  );
  let baseUrl = '';
  if (listen) {
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  }
  cleanups.push(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return {
    server,
    baseUrl,
    getNow: () => fakeNow,
    advanceMs: (deltaMs: number) => {
      fakeNow += deltaMs;
    },
  };
}

async function registerUser(
  server: BuiltDelaServer,
  username: string,
  displayName: string,
): Promise<AuthResponse> {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@dela.test`,
      password: 'DelaTestPassword123!',
      displayName,
      acceptTerms: true,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as AuthResponse;
}

async function makeFriends(
  server: BuiltDelaServer,
  aToken: string,
  bId: string,
  bToken: string,
) {
  const reqRes = await server.app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { authorization: `Bearer ${aToken}` },
    payload: { targetUserId: bId },
  });
  expect(reqRes.statusCode).toBe(201);
  const { friendshipId } = reqRes.json() as { friendshipId: string };
  const accRes = await server.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${friendshipId}/accept`,
    headers: { authorization: `Bearer ${bToken}` },
  });
  expect(accRes.statusCode).toBe(200);
}

async function uploadPng(
  server: BuiltDelaServer,
  token: string,
  filename = 'wall.png',
  bytes: Buffer = TINY_PNG,
): Promise<string> {
  const boundary = '----DelaAuditBoundary99';
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/assets?kind=wallpaper',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload,
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { asset: { id: string } }).asset.id;
}

async function connectWs(
  server: BuiltDelaServer,
  baseUrl: string,
  token: string,
  deviceId?: string,
): Promise<WebSocket> {
  const ticketRes = await server.app.inject({
    method: 'POST',
    url: '/api/auth/ws-ticket',
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  expect(ticketRes.statusCode).toBe(200);
  const { ticket } = ticketRes.json() as { ticket: string };
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({ ticket });
    if (deviceId) qs.set('deviceId', deviceId);
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws?${qs.toString()}`;
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string };
      if (msg.type === 'connected') {
        resolve(ws);
      }
    });
    ws.once('error', reject);
  });
}

function waitForWsEvent<T extends { type: string }>(
  ws: WebSocket,
  expectedType: string,
  timeoutMs = 3000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for WS event ${expectedType}`)),
      timeoutMs,
    );
    const handler = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString()) as T;
      if (msg.type === expectedType) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(msg);
      }
    };
    ws.on('message', handler);
  });
}

describe('Full Audit Regression Suite — Security, Lifecycle, Sync, Sticky Notes', () => {
  it('C-01 & H-01: blocks sender from reading private unshared original wallpaper asset and redacts originalAssetId in temp wallpaper responses', async () => {
    const { server } = await createTempServer();
    const alice = await registerUser(server, 'alice_c01', 'Alice');
    const bob = await registerUser(server, 'bob_c01', 'Bob');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    // Bob sets an original wallpaper with sharingEnabled=false (private backup only!)
    const bobPrivateAsset = await uploadPng(server, bob.tokens.accessToken, 'bob-private.png');
    const setOrig = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobPrivateAsset, sharingEnabled: false },
    });
    expect(setOrig.statusCode).toBe(200);

    // Alice MUST NOT be able to download Bob's private unshared original asset!
    const directReadBefore = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${bobPrivateAsset}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(directReadBefore.statusCode).toBe(403);

    // Register Bob's device + Alice sends Bob a temporary Dela
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-c01',
        deviceName: 'Bob OnePlus',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
      },
    });
    const openDela = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const delaId = (openDela.json() as { dela: DelaDetail }).dela.id;

    const sendRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id, idempotencyKey: 'c01-send' },
    });
    expect(sendRes.statusCode).toBe(200);
    const tempId = (sendRes.json() as { result: SendDelaResult }).result.devices[0]!.tempWallpaperId!;

    // Even AFTER sending a temporary wallpaper referencing bobPrivateAsset as original,
    // Alice MUST still get 403 on Bob's asset AND GET /api/temporary-wallpapers/:id must redact originalAssetId!
    const directReadAfter = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${bobPrivateAsset}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(directReadAfter.statusCode).toBe(403);

    const senderView = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/${tempId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(senderView.statusCode).toBe(200);
    const senderTemp = (senderView.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(senderTemp.originalAssetId).toBeNull();
    expect(senderTemp.originalAssetUrl).toBeNull();

    // Recipient Bob still sees his own originalAssetId and can download it
    const recipientView = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/${tempId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(recipientView.statusCode).toBe(200);
    expect((recipientView.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.originalAssetId).toBe(
      bobPrivateAsset,
    );
    const bobDownload = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${bobPrivateAsset}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobDownload.statusCode).toBe(200);

    // M-01: Toggling sharingEnabled=true with the SAME assetId must NOT increment version
    const toggleShare = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobPrivateAsset, sharingEnabled: true },
    });
    expect(toggleShare.statusCode).toBe(200);
    expect((toggleShare.json() as { sharedWallpaper: SharedWallpaperRecord }).sharedWallpaper.version).toBe(1);
  });

  it('C-02 & H-04: respects allowWallpaper=false on trust grants and refuses personal-canvas cloning when recipient paused sharing', async () => {
    const { server } = await createTempServer();
    const alice = await registerUser(server, 'alice_c02', 'Alice');
    const bob = await registerUser(server, 'bob_c02', 'Bob');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: 'dev-bob-c02',
        deviceName: 'Bob PC',
        platform: 'windows',
        supportsWallpaper: true,
      },
    });
    const grantsRes = await server.app.inject({
      method: 'GET',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const bobGrant = (
      grantsRes.json() as { incomingForMyDevices: Array<{ id: string; deviceId: string }> }
    ).incomingForMyDevices.find((g) => g.deviceId === 'dev-bob-c02');
    expect(bobGrant).toBeDefined();

    // Disable wallpaper permission while keeping stickies enabled
    const patchGrant = await server.app.inject({
      method: 'PATCH',
      url: `/api/trust-grants/${bobGrant!.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { allowWallpaper: false, allowHomeStickies: true },
    });
    expect(patchGrant.statusCode).toBe(200);

    const personalRes = await server.app.inject({
      method: 'POST',
      url: '/api/delas/personal',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const personalDelaId = (personalRes.json() as { dela: DelaDetail }).dela.id;

    // Add a doodle on Alice's personal dela
    await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDelaId}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-pers-1',
            clientOpId: 'c-pers-1',
            opType: 'add_object',
            targetObjectId: 't-pers-1',
            payload: {
              object: {
                id: 't-pers-1',
                type: 'text',
                authorId: alice.user.id,
                content: 'Should not leak',
                color: '#ffffff',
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

    // Attempting to send must fail with 403 because allowWallpaper=false on recipient's device grant
    const sendBlocked = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${personalDelaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendBlocked.statusCode).toBe(403);

    // Verify shared 1:1 dela was NOT mutated with Alice's personal canvas text (H-04)
    const friendDelaRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const friendDela = (friendDelaRes.json() as { dela: DelaDetail }).dela;
    expect(friendDela.ops.length).toBe(0);
  });

  it('C-03, H-05 & 24h Timer Reset: preserves recipient active 24h revert if sender deletes dela/account, scopes idempotency keys per sender, and resets 24h deadline when v2 arrives +6h later', async () => {
    const startMs = Date.UTC(2026, 11, 22, 10, 0, 0);
    const { server, advanceMs } = await createTempServer(startMs);
    const recipient = await registerUser(server, 'rec_c03', 'Recipient');
    const sender1 = await registerUser(server, 'send1_c03', 'Sender One');
    const sender2 = await registerUser(server, 'send2_c03', 'Sender Two');
    await makeFriends(server, recipient.tokens.accessToken, sender1.user.id, sender1.tokens.accessToken);
    await makeFriends(server, recipient.tokens.accessToken, sender2.user.id, sender2.tokens.accessToken);

    const origId = await uploadPng(server, recipient.tokens.accessToken, 'rec-orig.png');
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
      payload: { assetId: origId, sharingEnabled: true },
    });
    const recDev = 'dev-rec-c03';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
      payload: {
        id: recDev,
        deviceName: 'Rec Phone',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
      },
    });

    const p1Res = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${recipient.user.id}`,
      headers: { authorization: `Bearer ${sender1.tokens.accessToken}` },
    });
    const dela1Id = (p1Res.json() as { dela: DelaDetail }).dela.id;

    const p2Res = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${recipient.user.id}`,
      headers: { authorization: `Bearer ${sender2.tokens.accessToken}` },
    });
    const dela2Id = (p2Res.json() as { dela: DelaDetail }).dela.id;

    // Sender1 sends with idempotencyKey "shared-key-1" and recipient applies at T=0
    const send1 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela1Id}/send`,
      headers: { authorization: `Bearer ${sender1.tokens.accessToken}` },
      payload: { recipientUserId: recipient.user.id, idempotencyKey: 'shared-key-1' },
    });
    expect(send1.statusCode).toBe(200);
    const temp1Id = (send1.json() as { result: SendDelaResult }).result.devices[0]!.tempWallpaperId!;
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${temp1Id}/confirm-apply`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });

    // Advance 6 hours! Sender2 ALSO sends with the exact same idempotencyKey "shared-key-1" (H-05!)
    advanceMs(6 * 3600 * 1000);
    const send2 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${dela2Id}/send`,
      headers: { authorization: `Bearer ${sender2.tokens.accessToken}` },
      payload: { recipientUserId: recipient.user.id, idempotencyKey: 'shared-key-1' },
    });
    expect(send2.statusCode).toBe(200);
    const temp2Id = (send2.json() as { result: SendDelaResult }).result.devices[0]!.tempWallpaperId!;
    expect(temp2Id).not.toBe(temp1Id);

    const apply2 = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${temp2Id}/confirm-apply`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });
    expect(apply2.statusCode).toBe(200);
    const applied2 = (apply2.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    // Exact 24h timer reset from T+6h -> revertAt = startMs + 30h!
    expect(Date.parse(applied2.revertAt!)).toBe(startMs + 6 * 3600 * 1000 + TEMPORARY_WALLPAPER_DURATION_MS);
    expect(applied2.originalAssetId).toBe(origId);

    // At T+25h (past v1's 24h deadline, still 5h before v2's deadline), v2 MUST STILL BE APPLIED!
    advanceMs(19 * 3600 * 1000);
    const activeAt25h = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${recDev}`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
    });
    const list25h = (activeAt25h.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] }).temporaryWallpapers;
    expect(list25h.length).toBe(1);
    expect(list25h[0]!.id).toBe(temp2Id);
    expect(list25h[0]!.status).toBe('applied');
    expect(list25h[0]!.remainingMs).toBe(5 * 3600 * 1000);

    // C-03: Sender2 deletes their entire account while recipient's temp2Id is still active!
    // Recipient's active 24h revert record MUST SURVIVE so recipient still reverts to origId!
    const delSender2 = await server.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { authorization: `Bearer ${sender2.tokens.accessToken}` },
      payload: { password: 'DelaTestPassword123!', confirmation: 'DELETE' },
    });
    expect(delSender2.statusCode).toBe(200);

    const afterSenderDeleted = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${recDev}`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
    });
    expect(afterSenderDeleted.statusCode).toBe(200);
    const surviving = (afterSenderDeleted.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] })
      .temporaryWallpapers;
    expect(surviving.length).toBe(1);
    expect(surviving[0]!.id).toBe(temp2Id);
    expect(surviving[0]!.originalAssetId).toBe(origId);
    expect(surviving[0]!.status).toBe('applied');

    // Advance 6 more hours (past T+30h) -> transitions cleanly to expired_pending_revert and confirms revert!
    advanceMs(6 * 3600 * 1000);
    const expiredCheck = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${recDev}`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
    });
    const expList = (expiredCheck.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] }).temporaryWallpapers;
    expect(expList[0]!.status).toBe('expired_pending_revert');
    const confirmRev = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${temp2Id}/confirm-reverted`,
      headers: { authorization: `Bearer ${recipient.tokens.accessToken}` },
      payload: { reverted: true, homeRestored: true, lockRestored: true },
    });
    expect(confirmRev.statusCode).toBe(200);
    expect((confirmRev.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.status).toBe(
      'reverted',
    );
  });

  it('H-02 & H-03: rejects non-member sync-ack with 404, returns 410 on expired temp ack, and prevents stale error from clearing newer pending sync', async () => {
    const startMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const { server, advanceMs } = await createTempServer(startMs);
    const alice = await registerUser(server, 'alice_h03', 'Alice');
    const bob = await registerUser(server, 'bob_h03', 'Bob');
    const charlie = await registerUser(server, 'charlie_h03', 'Charlie');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    const bobDev = 'dev-bob-h03';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { id: bobDev, deviceName: 'Bob Phone', platform: 'android', supportsWallpaper: true },
    });
    const charlieDela = await server.app.inject({
      method: 'POST',
      url: '/api/delas',
      headers: { authorization: `Bearer ${charlie.tokens.accessToken}` },
      payload: { title: 'Charlie Private', kind: 'blank', aspectRatio: '9:16', wallpaperTarget: 'both' },
    });
    const charlieDelaId = (charlieDela.json() as { dela: DelaDetail }).dela.id;

    // H-02: Bob cannot sync-ack a dela he is not a member of
    const badAck = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${bobDev}/sync-ack`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { delaId: charlieDelaId, appliedSeq: 1, status: 'synced' },
    });
    expect(badAck.statusCode).toBe(404);

    // Alice sends a short-TTL (2 min) dela to Bob
    const delaRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const delaId = (delaRes.json() as { dela: DelaDetail }).dela.id;
    const send1 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id, durationMs: 120_000, idempotencyKey: 'h03-1' },
    });
    const temp1 = (send1.json() as { result: SendDelaResult }).result.devices[0]!.tempWallpaperId!;

    // Advance past the 7-day pending delivery TTL so temp1 expires BEFORE Bob acks!
    advanceMs(8 * 24 * 3600 * 1000);
    const expiredAck = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${bobDev}/sync-ack`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        delaId,
        appliedSeq: 0,
        status: 'synced',
        tempWallpaperId: temp1,
        homeApplied: true,
        lockApplied: true,
      },
    });
    // H-03: Must return 410 (NOT falsely return 200!)
    expect(expiredAck.statusCode).toBe(410);

    // Send v2, then send a stale `status: 'error'` with an older syncMarker -> must NOT overwrite v2 pending!
    const send2 = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id, idempotencyKey: 'h03-2' },
    });
    expect(send2.statusCode).toBe(200);
    const staleErrAck = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${bobDev}/sync-ack`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        delaId,
        appliedSeq: 0,
        status: 'error',
        syncMarker: new Date(startMs).toISOString(),
        errorMessage: 'Old transient failure',
      },
    });
    expect(staleErrAck.statusCode).toBe(200);

    const pendingAfter = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${bobDev}/pending-sync`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const pendingList = (pendingAfter.json() as { pending: Array<{ delaId: string }> }).pending;
    expect(pendingList.length).toBe(1);
    expect(pendingList[0]!.delaId).toBe(delaId);
  });

  it('H-06, H-07 & H-08: prevents invite code re-redemption after unfriend, keeps healthy sessions alive on expired refresh retry, and clears widget push token on logout', async () => {
    const startMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const { server, advanceMs } = await createTempServer(startMs);
    const alice = await registerUser(server, 'alice_h06', 'Alice');
    const bob = await registerUser(server, 'bob_h06', 'Bob');

    // H-06: Alice generates a multi-use invite code; Bob redeems it; Alice removes Bob; Bob tries to re-redeem -> 409!
    const invRes = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { maxUses: 5 },
    });
    expect(invRes.statusCode).toBe(201);
    const code = (invRes.json() as { invite: { code: string } }).invite.code;

    const firstRedeem = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites/redeem',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { code },
    });
    expect(firstRedeem.statusCode).toBe(200);

    await server.app.inject({
      method: 'DELETE',
      url: `/api/friends/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    const secondRedeem = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites/redeem',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { code },
    });
    expect(secondRedeem.statusCode).toBe(409);

    // H-08: Register widget push token on device, then single-device logout clears BOTH device push_token & widget token
    const devId = 'dev-bob-ios-widget';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: devId,
        deviceName: 'Bob iPhone',
        platform: 'ios',
        pushProvider: 'apns',
        pushToken: 'apns-token-1',
      },
    });
    const setWidgetRes = await server.app.inject({
      method: 'PUT',
      url: `/api/devices/${devId}/push-token`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { widgetPushToken: 'widget-token-1234567890' },
    });
    expect(setWidgetRes.statusCode).toBe(200);
    const widgetTokenRowBefore = server.db.sqlite
      .prepare('SELECT push_token FROM device_widget_push_tokens WHERE device_id = ?')
      .get(devId) as { push_token: string } | undefined;
    expect(widgetTokenRowBefore?.push_token).toBe('widget-token-1234567890');

    // Create a second healthy session for Bob before testing H-07 + H-08
    const login2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        identifier: 'bob_h06',
        password: 'DelaTestPassword123!',
        deviceName: 'Bob Laptop',
      },
    });
    expect(login2.statusCode).toBe(200);
    const bobSecondSession = login2.json() as AuthResponse;

    await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { refreshToken: bob.tokens.refreshToken, deviceId: devId },
    });
    const widgetTokenRowAfter = server.db.sqlite
      .prepare('SELECT push_token FROM device_widget_push_tokens WHERE device_id = ?')
      .get(devId) as { push_token: string } | undefined;
    expect(widgetTokenRowAfter).toBeUndefined();

    // H-07: Create a 3rd session, let its refresh token expire (>30d), then retry it -> MUST return 401 WITHOUT revoking a newer healthy session!
    const loginOld = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'bob_h06', password: 'DelaTestPassword123!', deviceName: 'Old Device' },
    });
    const oldTokens = (loginOld.json() as AuthResponse).tokens;
    advanceMs(20 * 24 * 3600 * 1000); // T+20d: sign in fresh device (valid until T+50d)
    const loginFresh = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'bob_h06', password: 'DelaTestPassword123!', deviceName: 'Fresh Device' },
    });
    const freshTokens = (loginFresh.json() as AuthResponse).tokens;

    advanceMs(15 * 24 * 3600 * 1000); // T+35d: oldTokens naturally expired, freshTokens STILL valid!
    const expiredRefresh = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: oldTokens.refreshToken },
    });
    expect(expiredRefresh.statusCode).toBe(401);

    // Fresh device's session MUST still refresh cleanly (not revoked as false token reuse!)
    const freshRefresh = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: freshTokens.refreshToken },
    });
    expect(freshRefresh.statusCode).toBe(200);
    expect(bobSecondSession.user.id).toBe(bob.user.id);
  });

  it('H-09, H-11 & M-05: enforces 24h vs 7d sticky expiry, rejects editing expired notes with 410, syncs sticky_note_read across recipient devices, and excludes expired temp wallpapers from friend thumbnails', async () => {
    const startMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const { server, baseUrl, advanceMs } = await createTempServer(startMs, true);
    const alice = await registerUser(server, 'alice_h09', 'Alice');
    const bob = await registerUser(server, 'bob_h09', 'Bob');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    // Connect two WS sessions for Bob (Phone + PC)
    const bobWs1 = await connectWs(server, baseUrl, bob.tokens.accessToken, 'dev-bob-ws1');
    const bobWs2 = await connectWs(server, baseUrl, bob.tokens.accessToken, 'dev-bob-ws2');

    // Alice sends a 24h note AND a 7-day (168h) note to Bob
    const n24Res = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Expires in 24h',
        expiresInHours: 24,
      },
    });
    expect(n24Res.statusCode).toBe(201);
    const note24 = (n24Res.json() as { note: StickyNoteRecord }).note;

    const n7dRes = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        recipientId: bob.user.id,
        noteType: 'text',
        textContent: 'Expires in 7d',
        expiresInHours: 168,
      },
    });
    expect(n7dRes.statusCode).toBe(201);
    const note7d = (n7dRes.json() as { note: StickyNoteRecord }).note;

    // Bob marks note7d read on WS1 -> WS2 (Bob's OTHER device!) MUST receive sticky_note_read!
    const ws2ReadPromise = waitForWsEvent<{ type: string; noteId: string }>(bobWs2, 'sticky_note_read');
    const markReadRes = await server.app.inject({
      method: 'POST',
      url: `/api/sticky-notes/${note7d.id}/read`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(markReadRes.statusCode).toBe(200);
    const ws2ReadEvent = await ws2ReadPromise;
    expect(ws2ReadEvent.noteId).toBe(note7d.id);
    expect(bobWs1.readyState).toBe(WebSocket.OPEN);

    // Advance 25 hours -> note24 is expired, note7d is STILL active!
    advanceMs(25 * 3600 * 1000);
    const listAt25h = await server.app.inject({
      method: 'GET',
      url: '/api/sticky-notes',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(listAt25h.statusCode).toBe(200);
    const overview25h = listAt25h.json() as StickyNotesOverview & { unreadCount: number };
    expect(overview25h.inbox.map((n) => n.id)).toEqual([note7d.id]);
    expect(overview25h.unreadCount).toBe(0);

    // H-11: Editing expired note24 MUST be rejected with 410!
    const editExpired = await server.app.inject({
      method: 'PATCH',
      url: `/api/sticky-notes/${note24.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { textContent: 'Resurrected?' },
    });
    expect(editExpired.statusCode).toBe(410);

    // M-05: Expired applied temporary wallpaper must NOT remain Bob's friend avatar thumbnail!
    const bobOrig = await uploadPng(server, bob.tokens.accessToken, 'bob-orig-m05.png', TINY_PNG);
    const bobOrigSha = (
      server.db.sqlite.prepare('SELECT sha256 FROM assets WHERE id = ?').get(bobOrig) as { sha256: string }
    ).sha256.slice(0, 12);
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobOrig, sharingEnabled: true },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { id: 'dev-bob-m05', deviceName: 'Bob Phone', platform: 'android', supportsWallpaper: true },
    });
    const sharedDela = await server.app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const sharedDelaId = (sharedDela.json() as { dela: DelaDetail }).dela.id;
    const tempBg = await uploadPng(server, alice.tokens.accessToken, 'temp-bg-m05.png', ALT_PNG);
    const tempBgSha = (
      server.db.sqlite.prepare('SELECT sha256 FROM assets WHERE id = ?').get(tempBg) as { sha256: string }
    ).sha256.slice(0, 12);
    expect(tempBgSha).not.toBe(bobOrigSha);
    const setBgRes = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDelaId}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-m05-bg',
            clientOpId: 'c-m05-bg',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: tempBg, backgroundCrop: null },
          },
        ],
      },
    });
    expect(setBgRes.statusCode).toBe(200);
    const sendTemp = await server.app.inject({
      method: 'POST',
      url: `/api/delas/${sharedDelaId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id, durationMs: 60_000, idempotencyKey: 'm05-1' },
    });
    const tempId = (sendTemp.json() as { result: SendDelaResult }).result.devices[0]!.tempWallpaperId!;
    advanceMs(1000);
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId}/confirm-apply`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });

    // While active (<60s), Alice sees tempBg's hash as Bob's thumbnail
    const friendsActive = await server.app.inject({
      method: 'GET',
      url: '/api/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const bobEntryActive = (friendsActive.json() as FriendsOverview).friends.find(
      (f) => f.user.id === bob.user.id,
    );
    expect(bobEntryActive?.wallpaperThumbUrl).toContain(tempBgSha);

    // After expiry (>60s) even before device calls confirm-reverted, thumbnail falls back to bobOrig's hash!
    advanceMs(120_000);
    const friendsExpired = await server.app.inject({
      method: 'GET',
      url: '/api/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const bobEntryExpired = (friendsExpired.json() as FriendsOverview).friends.find(
      (f) => f.user.id === bob.user.id,
    );
    expect(bobEntryExpired?.wallpaperThumbUrl).toContain(bobOrigSha);
  });
});
