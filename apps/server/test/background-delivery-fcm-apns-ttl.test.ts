import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import {
  ApnsAuthProvider,
  type ApnsHttp2RequestParams,
  type ApnsHttp2Response,
} from '../src/push/apns-provider.js';

const servers: BuiltPaneServer[] = [];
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

interface RecordedFcm {
  rawBody: string;
  body: {
    message?: {
      token?: string;
      notification?: unknown;
      android?: { priority?: string; collapse_key?: string; ttl?: string };
      data?: Record<string, string>;
    };
  };
}

interface RecordedApns {
  params: ApnsHttp2RequestParams;
  parsedBody: Record<string, unknown>;
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  displayName: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'strongpassword123',
      displayName,
      acceptTerms: true,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string; displayName: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function makeFriends(
  server: BuiltPaneServer,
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

describe('Background Wallpaper Architecture — FCM Priority, Short Test TTL, APNs HTTP/2 & WidgetKit Push', () => {
  it('sends data-only HIGH-priority FCM wakeups with deliveryId/durationMs (zero senderName leak) and downgrades silent revocations to NORMAL', async () => {
    const fcmCalls: RecordedFcm[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-bg-fcm-'));
    tempDirs.push(dir);

    const mockFetch: typeof fetch = async (_input, init) => {
      const rawBody = String(init?.body ?? '{}');
      fcmCalls.push({
        rawBody,
        body: JSON.parse(rawBody) as RecordedFcm['body'],
      });
      return new Response(JSON.stringify({ name: 'projects/pane-test/messages/m1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const server = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      dbPath: path.join(dir, 'pane.db'),
      uploadsDir: path.join(dir, 'uploads'),
      isProduction: false,
      fcmAuth: {
        projectId: 'pane-test-proj',
        staticAccessToken: 'test-fcm-bearer',
        fetchImpl: mockFetch,
      },
    });
    servers.push(server);

    const anna = await registerUser(server, 'anna_bg', 'Anna SecretName');
    const erik = await registerUser(server, 'erik_bg', 'Erik');
    await makeFriends(server, anna.tokens.accessToken, erik.user.id, erik.tokens.accessToken);

    const devRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        id: 'dev-erik-oneplus',
        deviceName: 'OnePlus 9',
        platform: 'android',
        osVersion: 'Android 14',
        pushProvider: 'fcm',
        pushToken: 'fcm-erik-valid-token-12345',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(devRes.statusCode).toBe(200);

    const paneRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${erik.user.id}`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
    });
    expect(paneRes.statusCode).toBe(200);
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;

    // Non-production test TTL override: 2 minutes (120_000 ms)
    const sendRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: {
        recipientUserId: erik.user.id,
        idempotencyKey: 'idem-send-fcm-1',
        durationMs: 120_000,
      },
    });
    expect(sendRes.statusCode).toBe(200);

    expect(fcmCalls).toHaveLength(1);
    const wakeup = fcmCalls[0]!;
    // Strictly data-only (no `notification` block so Android onMessageReceived runs when swiped away)
    expect(wakeup.body.message?.notification).toBeUndefined();
    expect(wakeup.body.message?.android?.priority).toBe('HIGH');
    expect(wakeup.body.message?.data?.type).toBe('device_surface_update');
    expect(wakeup.body.message?.data?.deliveryId).toBeTruthy();
    expect(wakeup.body.message?.data?.durationMs).toBe('120000');
    // F-10 privacy invariant: NO sender display name or signed URLs leaked through FCM
    expect(wakeup.rawBody).not.toContain('Anna SecretName');
    expect(wakeup.body.message?.data?.senderName).toBeUndefined();

    // GET /api/devices/:id/pending-sync exposes deliveryId & durationMs for Android worker
    const pendingRes = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-erik-oneplus/pending-sync',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    expect(pendingRes.statusCode).toBe(200);
    const pendingBody = pendingRes.json() as {
      pending: Array<{
        deliveryId: string | null;
        tempWallpaperId: string | null;
        durationMs: number | null;
      }>;
    };
    expect(pendingBody.pending).toHaveLength(1);
    expect(pendingBody.pending[0]!.deliveryId).toBe(pendingBody.pending[0]!.tempWallpaperId);
    expect(pendingBody.pending[0]!.durationMs).toBe(120_000);

    // Confirm apply -> revertAt must be appliedAt + 120_000 ms (2 minutes)
    const tempId = pendingBody.pending[0]!.tempWallpaperId!;
    const ackRes = await server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-erik-oneplus/sync-ack',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 1,
        status: 'synced',
        tempWallpaperId: tempId,
        homeApplied: true,
        lockApplied: true,
      },
    });
    expect(ackRes.statusCode).toBe(200);
    const ackJson = ackRes.json() as {
      temporaryWallpaper: { appliedAt: string; revertAt: string; durationMs: number };
    };
    expect(ackJson.temporaryWallpaper.durationMs).toBe(120_000);
    const deltaMs =
      Date.parse(ackJson.temporaryWallpaper.revertAt) -
      Date.parse(ackJson.temporaryWallpaper.appliedAt);
    expect(deltaMs).toBe(120_000);

    // Idempotent duplicate send with same idempotencyKey MUST NOT create duplicate FCM wakeups
    const dupRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: {
        recipientUserId: erik.user.id,
        idempotencyKey: 'idem-send-fcm-1',
        durationMs: 120_000,
      },
    });
    expect(dupRes.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(1);

    // Revoking permission dispatches silent trust_grant_revoked at NORMAL priority (not HIGH!)
    const revokeRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/friends/${anna.user.id}/wallpaper-permission`,
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { status: 'revoked' },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(2);
    expect(fcmCalls[1]!.body.message?.data?.type).toBe('trust_grant_revoked');
    expect(fcmCalls[1]!.body.message?.android?.priority).toBe('NORMAL');
  });

  it('strictly ignores client durationMs override in production and enforces 24-hour TTL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-bg-prod-ttl-'));
    tempDirs.push(dir);

    const server = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      dbPath: path.join(dir, 'pane.db'),
      uploadsDir: path.join(dir, 'uploads'),
      isProduction: true,
    });
    servers.push(server);

    const anna = await registerUser(server, 'anna_prod', 'Anna');
    const erik = await registerUser(server, 'erik_prod', 'Erik');
    await makeFriends(server, anna.tokens.accessToken, erik.user.id, erik.tokens.accessToken);

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        id: 'dev-erik-prod',
        deviceName: 'OnePlus 9',
        platform: 'android',
        osVersion: 'Android 14',
        pushProvider: 'lan_ws',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    const paneRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${erik.user.id}`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;

    // Attempt 15-second override in production -> MUST be ignored and clamped to 24h (86_400_000 ms)
    const sendRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: {
        recipientUserId: erik.user.id,
        durationMs: 15_000,
      },
    });
    expect(sendRes.statusCode).toBe(200);

    const pendingRes = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-erik-prod/pending-sync',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    const pending = (
      pendingRes.json() as { pending: Array<{ durationMs: number | null }> }
    ).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.durationMs).toBe(86_400_000);
  });

  it('signs valid ES256 APNs JWTs, dispatches mutable-content alert + WidgetKit push over HTTP/2, preserves alert token when updating widgetPushToken, and cleans 410 tokens', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    // Verify ES256 IEEE-P1363 JWT signature directly with Node crypto
    let fakeNow = 1_766_000_000_000;
    const authProvider = new ApnsAuthProvider({
      keyId: 'KEY1234567',
      teamId: 'TEAM890123',
      bundleId: 'com.pane.app',
      privateKey,
      useSandbox: true,
      nowMs: () => fakeNow,
    });
    const token1 = authProvider.getBearerToken();
    expect(token1).toBeTruthy();
    const parts = token1!.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
      alg: string;
      kid: string;
    };
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      iss: string;
      iat: number;
    };
    expect(header).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(claims.iss).toBe('TEAM890123');
    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2]!, 'base64url'),
    );
    expect(verified).toBe(true);
    // Cached within 50 min, rotated after 50 min
    fakeNow += 20 * 60 * 1000;
    expect(authProvider.getBearerToken()).toBe(token1);
    fakeNow += 35 * 60 * 1000;
    expect(authProvider.getBearerToken()).not.toBe(token1);

    // Full Fastify server integration with mocked APNs HTTP/2 transport
    const apnsCalls: RecordedApns[] = [];
    let widgetStatusOverride = 200;
    let alertStatusOverride = 200;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-bg-apns-'));
    tempDirs.push(dir);

    const server = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      dbPath: path.join(dir, 'pane.db'),
      uploadsDir: path.join(dir, 'uploads'),
      apnsAuth: {
        keyId: 'KEY1234567',
        teamId: 'TEAM890123',
        bundleId: 'com.pane.app',
        privateKey,
        useSandbox: true,
        http2RequestImpl: async (params): Promise<ApnsHttp2Response> => {
          apnsCalls.push({
            params,
            parsedBody: JSON.parse(params.body) as Record<string, unknown>,
          });
          if (params.headers['apns-push-type'] === 'widgets') {
            return {
              status: widgetStatusOverride,
              body: widgetStatusOverride === 410 ? JSON.stringify({ reason: 'Unregistered' }) : '',
            };
          }
          return {
            status: alertStatusOverride,
            body: alertStatusOverride === 410 ? JSON.stringify({ reason: 'Unregistered' }) : '',
          };
        },
      },
    });
    servers.push(server);

    const healthRes = await server.app.inject({ method: 'GET', url: '/api/health' });
    expect(healthRes.statusCode).toBe(200);
    expect((healthRes.json() as { push: { apnsConfigured: boolean } }).push.apnsConfigured).toBe(
      true,
    );

    const anna = await registerUser(server, 'anna_ios', 'Anna');
    const erik = await registerUser(server, 'erik_ios', 'Erik');
    await makeFriends(server, anna.tokens.accessToken, erik.user.id, erik.tokens.accessToken);

    // Register iOS device with primary APNs alert token
    const regIos = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        id: 'dev-erik-iphone',
        deviceName: 'Erik iPhone 16',
        platform: 'ios',
        osVersion: 'iOS 18',
        pushProvider: 'apns',
        pushToken: 'apns-alert-hex-token-abcdef1234567890',
        supportsWallpaper: false,
        supportsLockWallpaper: false,
        supportsHomeWidgets: true,
      },
    });
    expect(regIos.statusCode).toBe(200);
    expect(
      (regIos.json() as { pushCapabilities: { apnsConfigured: boolean } }).pushCapabilities
        .apnsConfigured,
    ).toBe(true);

    // Update ONLY widgetPushToken (simulating WidgetKit WidgetPushHandler) -> MUST NOT wipe primary alert pushToken!
    const putWidget = await server.app.inject({
      method: 'PUT',
      url: '/api/devices/dev-erik-iphone/push-token',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        pushProvider: 'apns',
        widgetPushToken: 'apns-widget-hex-token-9876543210fedcba',
      },
    });
    expect(putWidget.statusCode).toBe(200);
    expect((putWidget.json() as { device: { hasPushToken: boolean } }).device.hasPushToken).toBe(
      true,
    );

    const paneRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${erik.user.id}`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;

    // Send Pane to closed iPhone -> dispatches BOTH mutable-content alert AND WidgetKit push!
    const send1 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id },
    });
    expect(send1.statusCode).toBe(200);
    expect(apnsCalls).toHaveLength(2);

    const alertCall = apnsCalls[0]!;
    expect(alertCall.params.origin).toBe('https://api.sandbox.push.apple.com');
    expect(alertCall.params.path).toBe('/3/device/apns-alert-hex-token-abcdef1234567890');
    expect(alertCall.params.headers['apns-push-type']).toBe('alert');
    expect(alertCall.params.headers['apns-topic']).toBe('com.pane.app');
    expect(alertCall.params.headers['apns-priority']).toBe('10');
    const alertAps = alertCall.parsedBody.aps as Record<string, unknown>;
    const alertPane = alertCall.parsedBody.pane as Record<string, unknown>;
    expect(alertAps['mutable-content']).toBe(1);
    expect(alertPane.action).toBe('UPDATE_WALLPAPER');
    expect(alertPane.deliveryId).toBeTruthy();
    // D-01: iOS widget-capable devices MUST receive full temporary_wallpapers tracking
    // (non-null sessionId, durationMs, expiresAt) just like Android/Windows devices!
    expect(alertPane.sessionId).toBeTruthy();
    expect(alertPane.deliveryId).toBe(alertPane.sessionId);
    expect(alertPane.durationMs).toBe(86_400_000);
    expect(typeof alertPane.expiresAt).toBe('string');
    // Never embed signed URLs or auth tokens in APNs payload
    expect(alertCall.params.body).not.toContain('Authorization');
    expect(alertCall.params.body).not.toContain('/api/assets/');

    const widgetCall = apnsCalls[1]!;
    expect(widgetCall.params.path).toBe('/3/device/apns-widget-hex-token-9876543210fedcba');
    expect(widgetCall.params.headers['apns-push-type']).toBe('widgets');
    expect(widgetCall.params.headers['apns-topic']).toBe('com.pane.app.push-type.widgets');
    expect(widgetCall.params.headers['apns-priority']).toBe('5');
    expect((widgetCall.parsedBody.aps as Record<string, unknown>)['content-changed']).toBe(true);

    // Simulate HTTP 410 Unregistered specifically on widget push token -> removes widget token only
    widgetStatusOverride = 410;
    const send2 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id },
    });
    expect(send2.statusCode).toBe(200);
    expect(apnsCalls).toHaveLength(4);

    // Next send only dispatches alert push (stale widget token was cleaned up!)
    const send3 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id },
    });
    expect(send3.statusCode).toBe(200);
    expect(apnsCalls).toHaveLength(5);
    expect(apnsCalls[4]!.params.headers['apns-push-type']).toBe('alert');

    // Simulate HTTP 410 Unregistered on main alert token -> cleans up primary push_token too
    alertStatusOverride = 410;
    const send4 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id },
    });
    expect(send4.statusCode).toBe(200);
    const devsAfter = await server.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    const iphoneAfter = (
      devsAfter.json() as { devices: Array<{ id: string; hasPushToken: boolean }> }
    ).devices.find((d) => d.id === 'dev-erik-iphone');
    expect(iphoneAfter?.hasPushToken).toBe(false);
  });

  it('prevents duplicate FCM push on pending idempotencyKey retry (D-02), expires stale 7-day pending deliveries (D-03), handles superseded batch acks (D-06), and updates pending baseline when user replaces original wallpaper (D-04)', async () => {
    const fcmCalls: RecordedFcm[] = [];
    let virtualNow = Date.parse('2026-12-22T12:00:00.000Z');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-audit-repairs-'));
    tempDirs.push(dir);

    const mockFetch: typeof fetch = async (_input, init) => {
      const rawBody = String(init?.body ?? '{}');
      fcmCalls.push({
        rawBody,
        body: JSON.parse(rawBody) as RecordedFcm['body'],
      });
      return new Response(JSON.stringify({ name: 'projects/pane-test/messages/m1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const server = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        dbPath: path.join(dir, 'pane.db'),
        uploadsDir: path.join(dir, 'uploads'),
        isProduction: false,
        fcmAuth: {
          projectId: 'pane-test-proj',
          staticAccessToken: 'test-fcm-bearer',
          fetchImpl: mockFetch,
        },
      },
      { now: () => virtualNow },
    );
    servers.push(server);

    const anna = await registerUser(server, 'anna_audit', 'Anna');
    const erik = await registerUser(server, 'erik_audit', 'Erik');
    await makeFriends(server, anna.tokens.accessToken, erik.user.id, erik.tokens.accessToken);

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        id: 'dev-erik-audit',
        deviceName: 'OnePlus 9',
        platform: 'android',
        osVersion: 'Android 14',
        pushProvider: 'fcm',
        pushToken: 'fcm-erik-audit-token-999999',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    // Seed two valid wallpaper assets owned by Erik to test D-04 baseline refresh
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    const uploadWallpaper = async (token: string, suffix: string) => {
      const boundary = `----pane-audit-${suffix}`;
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="orig-${suffix}.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        tinyPng,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const up = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });
      expect(up.statusCode).toBe(201);
      return (up.json() as { asset: { id: string } }).asset.id;
    };

    const origV1 = await uploadWallpaper(erik.tokens.accessToken, 'v1');
    const origV2 = await uploadWallpaper(erik.tokens.accessToken, 'v2');

    // Erik sets initial original wallpaper v1
    const putV1 = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { assetId: origV1, sharingEnabled: true },
    });
    expect(putV1.statusCode).toBe(200);

    const paneRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${erik.user.id}`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
    });
    const paneId = (paneRes.json() as { pane: { id: string } }).pane.id;

    // 1. Anna sends Pane while Erik is closed (status='pending')
    const send1 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'idem-pending-retry-1' },
    });
    expect(send1.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(1);
    const temp1Id = (
      send1.json() as { result: { devices: Array<{ tempWallpaperId: string }> } }
    ).result.devices[0]!.tempWallpaperId;

    // 2. D-02: Retry EXACT SAME idempotencyKey while delivery is STILL 'pending' ->
    // MUST NOT dispatch a second FCM wakeup!
    const retryPending = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'idem-pending-retry-1' },
    });
    expect(retryPending.statusCode).toBe(200);
    expect(fcmCalls).toHaveLength(1);

    // 3. D-04: Before Erik's device syncs the pending Pane, Erik updates his permanent original to origV2
    const putV2 = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { assetId: origV2, sharingEnabled: true },
    });
    expect(putV2.statusCode).toBe(200);

    // Verify pending-sync now carries Erik's NEW origV2 (version 2), NOT outdated origV1!
    const pendingAfterOrigChange = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-erik-audit/pending-sync',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    expect(pendingAfterOrigChange.statusCode).toBe(200);
    const pendingList = (
      pendingAfterOrigChange.json() as {
        pending: Array<{
          tempWallpaperId: string;
          originalAssetId: string;
          originalWallpaperVersion: number;
        }>;
      }
    ).pending;
    expect(pendingList).toHaveLength(1);
    expect(pendingList[0]!.tempWallpaperId).toBe(temp1Id);
    expect(pendingList[0]!.originalAssetId).toBe(origV2);
    expect(pendingList[0]!.originalWallpaperVersion).toBe(2);

    // 4. D-06: Sending `status: 'superseded'` on /sync-ack transitions temp1 to 'superseded'
    // WITHOUT setting appliedAt or revertAt (zero phantom 24h timer)!
    const supAck = await server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-erik-audit/sync-ack',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 0,
        status: 'superseded',
        tempWallpaperId: temp1Id,
      },
    });
    expect(supAck.statusCode).toBe(200);
    const supRec = (
      supAck.json() as {
        temporaryWallpaper: { status: string; appliedAt: string | null; revertAt: string | null };
      }
    ).temporaryWallpaper;
    expect(supRec.status).toBe('superseded');
    expect(supRec.appliedAt).toBeNull();
    expect(supRec.revertAt).toBeNull();

    // 5. D-03: Send a fresh delivery, then advance server clock by 7 days + 1 minute ->
    // Expired pending delivery MUST NOT appear in pending-sync AND MUST be rejected with 410 on confirm-apply!
    const sendStale = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { Authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'idem-stale-7d' },
    });
    expect(sendStale.statusCode).toBe(200);
    const staleTempId = (
      sendStale.json() as { result: { devices: Array<{ tempWallpaperId: string }> } }
    ).result.devices[0]!.tempWallpaperId;

    virtualNow += 7 * 24 * 60 * 60 * 1000 + 60_000;

    // Direct confirm-apply on expired pending delivery MUST fail with 410 Gone
    const applyExpired = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${staleTempId}/confirm-apply`,
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });
    expect(applyExpired.statusCode).toBe(410);

    // And pending-sync MUST return empty (no phantom permanent fallback!)
    const pendingAfterExpiry = await server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-erik-audit/pending-sync',
      headers: { Authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    expect(pendingAfterExpiry.statusCode).toBe(200);
    expect(
      (pendingAfterExpiry.json() as { pending: unknown[] }).pending,
    ).toHaveLength(0);
  });
});
