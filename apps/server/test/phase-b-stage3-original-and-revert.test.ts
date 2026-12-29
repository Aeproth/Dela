import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const servers: BuiltDelaServer[] = [];
const cleanupDirs: string[] = [];

function createTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-stage3-'));
  cleanupDirs.push(dir);
  return dir;
}

function buildMultipartPng(filename: string, pngBytes: Buffer) {
  const boundary = '----DelaStage3Boundary7766';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, pngBytes, tail]),
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase B Stage 3: Missing-original hold/recovery & skew-clamped offline appliedAt', () => {
  it('keeps missing_original deliveries pending (never stranded in error) and refreshes immediately after original selection', async () => {
    const dataDir = createTmpDir();
    const server = await buildApp({
      dataDir,
      dbPath: path.join(dataDir, 'dela.db'),
      uploadsDir: path.join(dataDir, 'uploads'),
      jwtSecret: 'stage3-missing-orig-secret-32-chars!!',
      port: 4195,
      isTestMode: true,
    });
    servers.push(server);
    const { app } = server;

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's3_alice',
        email: 's3_alice@dela.test',
        displayName: 'Alice',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's3_bob',
        email: 's3_bob@dela.test',
        displayName: 'Bob',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    expect(regA.statusCode).toBe(201);
    expect(regB.statusCode).toBe(201);
    const tokenA = regA.json().tokens.accessToken as string;
    const tokenB = regB.json().tokens.accessToken as string;
    const userBId = regB.json().user.id as string;

    // Register B's Android device
    const regDev = await app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        id: 'dev-and-s3-missing01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    // Friends A <-> B
    const inv = await app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { targetUserId: userBId },
    });
    const acc = await app.inject({
      method: 'POST',
      url: `/api/friends/requests/${inv.json().friendshipId as string}/accept`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(acc.statusCode).toBe(200);

    // Open 1:1 friend dela and send to B BEFORE B has configured an original wallpaper
    const delaRes = await app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${userBId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(delaRes.statusCode).toBe(200);
    const delaId = delaRes.json().dela.id as string;

    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(sendRes.statusCode).toBe(200);

    const pendBefore = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-missing01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(pendBefore.statusCode).toBe(200);
    expect(pendBefore.json().pending).toHaveLength(1);
    const pendingItem = pendBefore.json().pending[0] as {
      delaId: string;
      currentSeq: number;
      tempWallpaperId: string;
      originalAssetId: string | null;
    };
    expect(pendingItem.originalAssetId).toBeNull();

    // B's Android worker holds back and acknowledges with status='missing_original'
    const holdAck = await app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-s3-missing01/sync-ack',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        delaId: pendingItem.delaId,
        appliedSeq: 0,
        status: 'missing_original',
        tempWallpaperId: pendingItem.tempWallpaperId,
        homeApplied: false,
        lockApplied: false,
        errorMessage: 'Original wallpaper backup is required before applying a 24-hour temporary wallpaper.',
      },
    });
    expect(holdAck.statusCode).toBe(200);
    // CRITICAL: device_sync_state MUST remain 'pending' (NOT 'error'!)
    expect(holdAck.json().syncState.status).toBe('pending');
    expect(holdAck.json().temporaryWallpaper.status).toBe('pending');

    // Pending-sync MUST STILL return the held delivery (never stranded!)
    const pendStill = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-missing01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(pendStill.json().pending).toHaveLength(1);

    // Now B selects and uploads their original wallpaper
    const mp = buildMultipartPng('bob-original.png', TINY_PNG);
    const origUpload = await app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${tokenB}`,
        'content-type': mp.contentType,
      },
      payload: mp.payload,
    });
    expect(origUpload.statusCode).toBe(201);
    const origAssetId = origUpload.json().asset.id as string;

    const saveOrig = await app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        assetId: origAssetId,
        sharingEnabled: true,
        sourceLabel: 'imported',
      },
    });
    expect(saveOrig.statusCode).toBe(200);
    expect(saveOrig.json().requeuedPendingCount).toBeGreaterThanOrEqual(1);

    // Immediately after original selection, /pending-sync exposes the delivery WITH Bob's new originalAssetId!
    const pendAfterOrig = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-missing01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(pendAfterOrig.json().pending).toHaveLength(1);
    expect(pendAfterOrig.json().pending[0].originalAssetId).toBe(origAssetId);
  });

  it('clamps client appliedAt within [createdAt, serverNow] on late offline /sync-ack so 2m/24h timer is never stretched', async () => {
    const dataDir = createTmpDir();
    let fakeNow = Date.parse('2026-12-23T12:00:00.000Z');
    const server = await buildApp(
      {
        dataDir,
        dbPath: path.join(dataDir, 'dela.db'),
        uploadsDir: path.join(dataDir, 'uploads'),
        jwtSecret: 'stage3-appliedat-skew-secret-32-chars!!',
        port: 4196,
        isTestMode: true,
      },
      { now: () => fakeNow },
    );
    servers.push(server);
    const { app } = server;

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's3_clock_a',
        email: 's3_clock_a@dela.test',
        displayName: 'Clock A',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's3_clock_b',
        email: 's3_clock_b@dela.test',
        displayName: 'Clock B',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    const tokenA = regA.json().tokens.accessToken as string;
    const tokenB = regB.json().tokens.accessToken as string;
    const userBId = regB.json().user.id as string;

    await app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        id: 'dev-and-s3-clock01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    const inv = await app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { targetUserId: userBId },
    });
    await app.inject({
      method: 'POST',
      url: `/api/friends/requests/${inv.json().friendshipId as string}/accept`,
      headers: { authorization: `Bearer ${tokenB}` },
    });

    const delaRes = await app.inject({
      method: 'POST',
      url: `/api/delas/with-friend/${userBId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const delaId = delaRes.json().dela.id as string;

    // 1. Send with 2-minute (120_000 ms) test TTL at T = 12:00:00Z
    const send1 = await app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(send1.statusCode).toBe(200);
    const pend1 = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-clock01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    const tempId1 = pend1.json().pending[0].tempWallpaperId as string;

    // Device applied at T + 30s (12:00:30Z), then went offline and delivered /sync-ack at T + 90s (12:01:30Z)
    fakeNow = Date.parse('2026-12-23T12:01:30.000Z');
    const ack1 = await app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-s3-clock01/sync-ack',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        delaId,
        appliedSeq: 0,
        status: 'synced',
        tempWallpaperId: tempId1,
        homeApplied: true,
        lockApplied: true,
        appliedAt: '2026-12-23T12:00:30.000Z',
      },
    });
    expect(ack1.statusCode).toBe(200);
    expect(ack1.json().temporaryWallpaper.appliedAt).toBe('2026-12-23T12:00:30.000Z');
    // Revert deadline MUST be 12:00:30 + 2m = 12:02:30Z (NOT stretched to 12:03:30Z!)
    expect(ack1.json().temporaryWallpaper.revertAt).toBe('2026-12-23T12:02:30.000Z');

    // 2. Future client clock (+1 hour ahead) MUST be clamped to serverNow (cannot stretch TTL!)
    fakeNow = Date.parse('2026-12-23T12:05:00.000Z');
    const send2 = await app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(send2.statusCode).toBe(200);
    const pend2 = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-clock01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    const tempId2 = pend2.json().pending[0].tempWallpaperId as string;

    fakeNow = Date.parse('2026-12-23T12:05:10.000Z');
    const ackFuture = await app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-s3-clock01/sync-ack',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        delaId,
        appliedSeq: 0,
        status: 'synced',
        tempWallpaperId: tempId2,
        homeApplied: true,
        lockApplied: true,
        appliedAt: '2026-12-23T13:55:00.000Z', // Far in the future!
      },
    });
    expect(ackFuture.statusCode).toBe(200);
    expect(ackFuture.json().temporaryWallpaper.appliedAt).toBe('2026-12-23T12:05:10.000Z');
    expect(ackFuture.json().temporaryWallpaper.revertAt).toBe('2026-12-23T12:07:10.000Z');

    // 3. Offline ack arriving AFTER revert deadline transitions directly into expired_pending_revert
    fakeNow = Date.parse('2026-12-23T12:10:00.000Z');
    const send3 = await app.inject({
      method: 'POST',
      url: `/api/delas/${delaId}/send`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(send3.statusCode).toBe(200);
    const pend3 = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s3-clock01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    const tempId3 = pend3.json().pending[0].tempWallpaperId as string;

    // Ack arrives 5 minutes later, reporting appliedAt = 12:10:05Z (already past 12:12:05Z!)
    fakeNow = Date.parse('2026-12-23T12:15:00.000Z');
    const ackOverdue = await app.inject({
      method: 'POST',
      url: '/api/devices/dev-and-s3-clock01/sync-ack',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        delaId,
        appliedSeq: 0,
        status: 'synced',
        tempWallpaperId: tempId3,
        homeApplied: true,
        lockApplied: true,
        appliedAt: '2026-12-23T12:10:05.000Z',
      },
    });
    expect(ackOverdue.statusCode).toBe(200);
    expect(ackOverdue.json().temporaryWallpaper.status).toBe('expired_pending_revert');
    expect(ackOverdue.json().temporaryWallpaper.revertAt).toBe('2026-12-23T12:12:05.000Z');
  });
});
