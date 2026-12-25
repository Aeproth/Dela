import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import {
  assertTestEnvironmentSafety,
  PROD_FIREBASE_PROJECT_ID,
} from '../src/config.js';
import { FcmAuthProvider, loadFcmAuthConfigFromEnv } from '../src/push/fcm-auth.js';
import {
  FcmPushTransport,
  isUnregisteredFcmError,
} from '../src/push/push-transport.js';
import { DeviceRepository } from '../src/repositories/device-repository.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const servers: BuiltPaneServer[] = [];
const cleanupDirs: string[] = [];

function createTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-stage2-'));
  cleanupDirs.push(dir);
  return dir;
}

function buildMultipartPng(filename: string, pngBytes: Buffer) {
  const boundary = '----PaneStage2Boundary9988';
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

describe('Phase B Stage 2: FCM token race, fail-closed test guardrails, server sequence & asset SHA-256', () => {
  it('guards UNREGISTERED cleanup with expectedToken so a rotated newer token is never wiped', async () => {
    const dataDir = createTmpDir();
    const server = await buildApp({
      dataDir,
      dbPath: path.join(dataDir, 'pane.db'),
      uploadsDir: path.join(dataDir, 'uploads'),
      jwtSecret: 'stage2-test-secret-key-minimum-32-chars!!',
      port: 4192,
      isTestMode: true,
    });
    servers.push(server);
    const { app } = server;
    const devices = new DeviceRepository(server.db);

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'stage2_alice',
        email: 'stage2_alice@pane.test',
        displayName: 'Stage 2 Alice',
        password: 'StrongPassword123!',
        deviceId: 'dev-and-stage2-race01',
        acceptTerms: true,
      },
    });
    expect(reg.statusCode).toBe(201);
    const token = reg.json().tokens.accessToken as string;

    // Register device with old token
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        id: 'dev-and-stage2-race01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: 'fcm-token-old-1111111111',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devRes.statusCode).toBe(200);

    // Simulate onNewToken rotation arriving BEFORE an in-flight push fails with UNREGISTERED
    const rotRes = await app.inject({
      method: 'PUT',
      url: '/api/devices/dev-and-stage2-race01/push-token',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        pushProvider: 'fcm',
        pushToken: 'fcm-token-new-2222222222',
      },
    });
    expect(rotRes.statusCode).toBe(200);

    // Delayed UNREGISTERED callback for the OLD token MUST NOT wipe the newer token!
    const clearedOld = devices.clearPushToken(
      'dev-and-stage2-race01',
      'fcm-token-old-1111111111',
    );
    expect(clearedOld).toBe(false);
    expect(devices.findActiveRawById('dev-and-stage2-race01')?.push_token).toBe(
      'fcm-token-new-2222222222',
    );

    // Verify FcmPushTransport passes failedToken to onInvalidToken and ignores generic INVALID_ARGUMENT
    const clearedCallbacks: Array<{ deviceId: string; failedToken?: string | null }> = [];
    let mockStatus = 400;
    let mockBody = JSON.stringify({
      error: { code: 400, message: 'Invalid TTL field', status: 'INVALID_ARGUMENT' },
    });

    const transport = new FcmPushTransport({
      authProvider: new FcmAuthProvider({
        projectId: 'pane-test-sandbox',
        staticAccessToken: 'mock-oauth-token',
      }),
      fetchImpl: async () => new Response(mockBody, { status: mockStatus }),
      onInvalidToken: (deviceId, _detail, failedToken) => {
        clearedCallbacks.push({ deviceId, failedToken });
        devices.clearPushToken(deviceId, failedToken);
      },
    });

    const deviceRow = devices.findActiveRawById('dev-and-stage2-race01')!;
    await transport.dispatch(deviceRow, {
      deviceId: deviceRow.id,
      ownerUserId: deviceRow.user_id,
      grantId: 'grant-1',
      paneId: 'pane-1',
      seq: 1,
      actorId: 'actor-1',
      reason: 'manual_sync',
      debounceMs: 0,
    });
    // Generic 400 INVALID_ARGUMENT MUST NOT wipe a valid token
    expect(clearedCallbacks.length).toBe(0);
    expect(devices.findActiveRawById('dev-and-stage2-race01')?.push_token).toBe(
      'fcm-token-new-2222222222',
    );
    expect(isUnregisteredFcmError(400, mockBody)).toBe(false);
    expect(isUnregisteredFcmError(404, 'UNREGISTERED')).toBe(true);
    expect(
      isUnregisteredFcmError(
        400,
        '{"error":{"message":"The registration token is not a valid FCM registration token"}}',
      ),
    ).toBe(true);

    // Now simulate true 404 UNREGISTERED matching the active token -> DOES clear cleanly
    mockStatus = 404;
    mockBody = JSON.stringify({
      error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
    });
    await transport.dispatch(deviceRow, {
      deviceId: deviceRow.id,
      ownerUserId: deviceRow.user_id,
      grantId: 'grant-1',
      paneId: 'pane-1',
      seq: 2,
      actorId: 'actor-1',
      reason: 'manual_sync',
      debounceMs: 0,
    });
    expect(clearedCallbacks.length).toBe(1);
    expect(clearedCallbacks[0]?.failedToken).toBe('fcm-token-new-2222222222');
    expect(devices.findActiveRawById('dev-and-stage2-race01')?.push_token).toBeNull();
  });

  it('enforces fail-closed test environment guardrails against prod port, prod DB, and prod Firebase', () => {
    const tmpDir = createTmpDir();
    const fakeProdDataDir = path.join(tmpDir, 'apps', 'server', 'data');
    const safeTestDataDir = path.join(tmpDir, 'isolated-test-data');

    // 1. Refuses port 4000 in test mode
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4000,
          dataDir: safeTestDataDir,
          dbPath: path.join(safeTestDataDir, 'pane.db'),
          allowedFcmProjectIds: [],
        },
        null,
        fakeProdDataDir,
      ),
    ).toThrow(/port 4000/i);

    // 2. Refuses overlapping production data path
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: fakeProdDataDir,
          dbPath: path.join(fakeProdDataDir, 'pane.db'),
          allowedFcmProjectIds: [],
        },
        null,
        fakeProdDataDir,
      ),
    ).toThrow(/production data path/i);

    // 3. Refuses production Firebase project pane-3e545 even if accidentally listed
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: safeTestDataDir,
          dbPath: path.join(safeTestDataDir, 'pane.db'),
          allowedFcmProjectIds: [PROD_FIREBASE_PROJECT_ID],
        },
        PROD_FIREBASE_PROJECT_ID,
        fakeProdDataDir,
      ),
    ).toThrow(/production Firebase project/i);

    // 4. Refuses non-allowlisted test Firebase project
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: safeTestDataDir,
          dbPath: path.join(safeTestDataDir, 'pane.db'),
          allowedFcmProjectIds: [],
        },
        'pane-staging-other',
        fakeProdDataDir,
      ),
    ).toThrow(/allowlist/i);

    // 5. Allows safe isolated test DB with FCM disabled OR explicitly allowlisted non-prod FCM project
    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: safeTestDataDir,
          dbPath: path.join(safeTestDataDir, 'pane.db'),
          allowedFcmProjectIds: [],
        },
        null,
        fakeProdDataDir,
      ),
    ).not.toThrow();

    expect(() =>
      assertTestEnvironmentSafety(
        {
          isTestMode: true,
          port: 4100,
          dataDir: safeTestDataDir,
          dbPath: path.join(safeTestDataDir, 'pane.db'),
          allowedFcmProjectIds: ['pane-test-fcm-01'],
        },
        'pane-test-fcm-01',
        fakeProdDataDir,
      ),
    ).not.toThrow();

    // 6. Test-mode loader ignores host-global GOOGLE_APPLICATION_CREDENTIALS
    const saFile = path.join(tmpDir, 'host-prod-sa.json');
    fs.writeFileSync(
      saFile,
      JSON.stringify({
        project_id: PROD_FIREBASE_PROJECT_ID,
        client_email: 'firebase@pane-3e545.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      }),
    );
    const loadedTest = loadFcmAuthConfigFromEnv(
      { GOOGLE_APPLICATION_CREDENTIALS: saFile },
      safeTestDataDir,
      { isTestMode: true },
    );
    expect(loadedTest.projectId).toBeNull();
    expect(loadedTest.serviceAccount).toBeNull();
  });

  it('returns SHA-256 assetHashes in /surface and orders /pending-sync by monotonic tempWallpaperVersion DESC', async () => {
    const dataDir = createTmpDir();
    const server = await buildApp({
      dataDir,
      dbPath: path.join(dataDir, 'pane.db'),
      uploadsDir: path.join(dataDir, 'uploads'),
      jwtSecret: 'stage2-surface-hash-secret-32-bytes!!',
      port: 4193,
      isTestMode: true,
    });
    servers.push(server);
    const { app } = server;

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's2_sender',
        email: 's2_sender@pane.test',
        displayName: 'Sender',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    expect(regA.statusCode).toBe(201);
    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's2_recip',
        email: 's2_recip@pane.test',
        displayName: 'Recip',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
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
        id: 'dev-and-s2-order01',
        deviceName: 'OnePlus 9',
        platform: 'android',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    // Make A and B friends (auto-creates mutual active trust grant)
    const inv = await app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { targetUserId: userBId },
    });
    expect(inv.statusCode).toBe(201);
    const friendshipId = inv.json().friendshipId as string;
    const acc = await app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(acc.statusCode).toBe(200);

    // Upload image asset via multipart and verify exact SHA-256 matches downloaded bytes
    const mp = buildMultipartPng('bg.png', TINY_PNG);
    const upload = await app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': mp.contentType,
      },
      payload: mp.payload,
    });
    expect(upload.statusCode).toBe(201);
    const assetId = upload.json().asset.id as string;
    const storedSha256 = upload.json().asset.sha256 as string;

    const dl = await app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(dl.statusCode).toBe(200);
    const actualDownloadedSha = crypto.createHash('sha256').update(dl.rawPayload).digest('hex');
    expect(actualDownloadedSha).toBe(storedSha256);

    const regA2 = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 's2_sender2',
        email: 's2_sender2@pane.test',
        displayName: 'Sender Two',
        password: 'StrongPassword123!',
        acceptTerms: true,
      },
    });
    expect(regA2.statusCode).toBe(201);
    const tokenA2 = regA2.json().tokens.accessToken as string;

    const inv2 = await app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${tokenA2}` },
      payload: { targetUserId: userBId },
    });
    expect(inv2.statusCode).toBe(201);
    const acc2 = await app.inject({
      method: 'POST',
      url: `/api/friends/requests/${inv2.json().friendshipId as string}/accept`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(acc2.statusCode).toBe(200);

    // Create Pane 1 (Sender A) and Pane 2 (Sender A2) and add B as collaborator on both
    const p1Res = await app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { title: 'Pane One', aspectRatio: '9:16' },
    });
    expect(p1Res.statusCode).toBe(201);
    const p2Res = await app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${tokenA2}` },
      payload: { title: 'Pane Two', aspectRatio: '9:16' },
    });
    expect(p2Res.statusCode).toBe(201);
    const pane1Id = p1Res.json().pane.id as string;
    const pane2Id = p2Res.json().pane.id as string;

    const addM1 = await app.inject({
      method: 'POST',
      url: `/api/panes/${pane1Id}/members`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { userId: userBId, role: 'editor', canChangeWallpaper: true },
    });
    expect(addM1.statusCode).toBe(201);
    const addM2 = await app.inject({
      method: 'POST',
      url: `/api/panes/${pane2Id}/members`,
      headers: { authorization: `Bearer ${tokenA2}` },
      payload: { userId: userBId, role: 'editor', canChangeWallpaper: true },
    });
    expect(addM2.statusCode).toBe(201);

    const bgRes = await app.inject({
      method: 'POST',
      url: `/api/panes/${pane1Id}/ops`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        ops: [
          {
            opId: 's2-bg-op-1',
            clientOpId: 's2-bg-op-1',
            opType: 'set_background',
            targetObjectId: null,
            payload: {
              backgroundAssetId: assetId,
              backgroundCrop: null,
              backgroundFilter: null,
              backgroundColor: '#000000',
            },
          },
        ],
      },
    });
    expect(bgRes.statusCode).toBe(200);

    // GET /api/panes/:id/surface MUST include assetHashes[assetId] === storedSha256
    const surfRes = await app.inject({
      method: 'GET',
      url: `/api/panes/${pane1Id}/surface?target=android_wallpaper`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(surfRes.statusCode).toBe(200);
    expect(surfRes.json().surface.assetHashes?.[assetId]).toBe(storedSha256);

    // Sender A sends Pane 1 (version 1), then Sender A2 sends Pane 2 (version 2) ->
    // /pending-sync MUST list version 2 (Pane 2) FIRST by server monotonic version!
    const send1 = await app.inject({
      method: 'POST',
      url: `/api/panes/${pane1Id}/send`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(send1.statusCode).toBe(200);

    const send2 = await app.inject({
      method: 'POST',
      url: `/api/panes/${pane2Id}/send`,
      headers: { authorization: `Bearer ${tokenA2}` },
      payload: { recipientUserId: userBId, durationMs: 120_000 },
    });
    expect(send2.statusCode).toBe(200);

    const pendRes = await app.inject({
      method: 'GET',
      url: '/api/devices/dev-and-s2-order01/pending-sync',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(pendRes.statusCode).toBe(200);
    const pending = pendRes.json().pending as Array<{
      paneId: string;
      tempWallpaperVersion: number;
    }>;
    expect(pending.length).toBeGreaterThanOrEqual(2);
    expect(pending[0]?.paneId).toBe(pane2Id);
    expect(pending[0]?.tempWallpaperVersion).toBeGreaterThan(
      pending[1]?.tempWallpaperVersion ?? 0,
    );
  });
});
