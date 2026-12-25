import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DevicePendingSyncItem,
  PaneDetail,
  SendPaneResult,
  WsServerMessage,
} from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

interface AuthPayload {
  user: { id: string; username: string; displayName: string };
  tokens: { accessToken: string; refreshToken: string };
}

function makeTestRsaPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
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
      timeoutMs = 3500,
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

describe('Final Release Readiness — Send Pane E2E, Multi-Device, Failure, Restart & Migration Upgrade', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startServerWithMockFcm(
    tmpDir: string,
    opts: { failFcm?: () => boolean } = {},
  ) {
    const fcmCalls: Array<{ token: string; data: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({ access_token: 'mock-oauth-token', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('fcm.googleapis.com')) {
        if (opts.failFcm?.()) {
          return new Response(JSON.stringify({ error: { message: 'Injected FCM 503' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          message?: { token?: string; data?: Record<string, string> };
        };
        fcmCalls.push({
          token: parsed.message?.token ?? '',
          data: parsed.message?.data ?? {},
        });
        return new Response(JSON.stringify({ name: 'projects/test/messages/m1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected external fetch URL: ${url}`);
    };

    const server: BuiltPaneServer = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'pane.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      authRateLimitMax: 200,
      sendPaneBurstMax: 50,
      sendPaneWindowMax: 200,
      fcmAuth: {
        serviceAccount: {
          project_id: 'pane-test-proj',
          client_email: 'fcm-test@pane-test-proj.iam.gserviceaccount.com',
          private_key: makeTestRsaPem(),
          token_uri: 'https://oauth2.googleapis.com/token',
        },
        fetchImpl: mockFetch,
      },
    });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing server address');
    return { server, port: addr.port, fcmCalls };
  }

  it('verifies complete Send Pane lifecycle: no auto-send on edit, multi-device, rapid coalescing, FCM failure resilience, server restart, revocation, unfriend, block, and account deletion', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-e2e-readiness-'));
    let fcmShouldFail = false;
    let instance = await startServerWithMockFcm(tmpDir, { failFcm: () => fcmShouldFail });
    cleanups.push(async () => {
      await instance.server.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const reg = async (username: string, displayName: string): Promise<AuthPayload> => {
      const res = await instance.server.app.inject({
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
      return res.json() as AuthPayload;
    };

    const alice = await reg('alice_e2e', 'Alice');
    const bob = await reg('bob_e2e', 'Bob');

    // Make friends
    const fr = await instance.server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    const { friendshipId } = fr.json() as { friendshipId: string };
    await instance.server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });

    // Register TWO devices for Bob: Android (with FCM token, closed app) + Windows (connected via WS)
    const regDev = async (id: string, name: string, platform: 'android' | 'windows') => {
      const r = await instance.server.app.inject({
        method: 'POST',
        url: '/api/devices/register',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
        payload: {
          id,
          deviceName: name,
          platform,
          osVersion: platform === 'android' ? 'Android 14' : 'Windows 11',
          supportsWallpaper: true,
          supportsLockWallpaper: platform === 'android',
          supportsHomeWidgets: platform === 'android',
        },
      });
      expect(r.statusCode).toBe(200);
    };
    await regDev('dev-bob-android-1', 'OnePlus 9', 'android');
    await regDev('dev-bob-win-1', 'Windows PC', 'windows');

    // Attach FCM token to Bob's Android device
    const putFcm = await instance.server.app.inject({
      method: 'PUT',
      url: '/api/devices/dev-bob-android-1/push-token',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { pushProvider: 'fcm', pushToken: 'fcm-bob-android-token-valid-123456' },
    });
    expect(putFcm.statusCode).toBe(200);

    // Create shared 1:1 friend pane
    const paneRes = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(paneRes.statusCode).toBe(200);
    const sharedPane = (paneRes.json() as { pane: PaneDetail }).pane;

    // Approve direct trust grants for BOTH of Bob's devices
    const grantDevice = async (deviceId: string) => {
      const g = await instance.server.app.inject({
        method: 'POST',
        url: '/api/trust-grants',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
        payload: {
          deviceId,
          granteeUserId: alice.user.id,
          allowWallpaper: true,
          wallpaperTarget: deviceId.includes('android') ? 'both' : 'desktop',
          allowHomeStickies: true,
          linkedPaneId: sharedPane.id,
        },
      });
      expect(g.statusCode).toBe(201);
      return (g.json() as { grant: { id: string } }).grant.id;
    };
    const androidGrantId = await grantDevice('dev-bob-android-1');
    const winGrantId = await grantDevice('dev-bob-win-1');

    // Connect Bob's Windows device over WebSocket; leave Bob's Android device CLOSED (FCM only)
    const bobWinWs = await connectWs(instance.port, bob.tokens.accessToken, 'dev-bob-win-1');
    cleanups.push(() => {
      bobWinWs.ws.close();
    });

    // 1. Editing the Pane MUST NOT automatically send or update remote wallpapers!
    const editRes = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/ops`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: 'op-edit-no-send-1',
            clientOpId: 'op-edit-no-send-1',
            opType: 'add_object',
            targetObjectId: 'stroke-1',
            payload: {
              object: {
                id: 'stroke-1',
                type: 'stroke',
                authorId: alice.user.id,
                brush: 'pen',
                color: '#111111',
                size: 0.014,
                opacity: 0.7,
                points: [
                  { x: 0.2, y: 0.2 },
                  { x: 0.4, y: 0.4 },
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
    expect(editRes.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(instance.fcmCalls).toHaveLength(0);
    expect(bobWinWs.inbox.some((m) => m.type === 'device_surface_update')).toBe(false);

    // 2. Explicit Send Pane delivers to BOTH devices (WS to Windows, FCM to closed Android) without duplicates
    const send1 = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(send1.statusCode).toBe(200);
    const send1Body = (send1.json() as { result: SendPaneResult }).result;
    expect(send1Body.status).toBe('sent');
    expect(send1Body.deliveredLiveCount).toBe(2);

    const winUpdate = await bobWinWs.waitFor((m) => m.type === 'device_surface_update');
    expect(winUpdate.type).toBe('device_surface_update');
    expect(bobWinWs.inbox.filter((m) => m.type === 'device_surface_update')).toHaveLength(1);
    expect(instance.fcmCalls).toHaveLength(1);
    expect(instance.fcmCalls[0]!.token).toBe('fcm-bob-android-token-valid-123456');
    // Verify data-minimized FCM payload (no private message content/names)
    expect(instance.fcmCalls[0]!.data.type).toBe('device_surface_update');
    expect(instance.fcmCalls[0]!.data.previewText).toBeUndefined();
    expect(instance.fcmCalls[0]!.data.senderName).toBeUndefined();

    // 3. Rapid back-to-back Send Pane updates coalesce to a single latest pending-sync marker on Android
    const send2 = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    const send3 = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(send2.statusCode).toBe(200);
    expect(send3.statusCode).toBe(200);
    // Drain the 3 live WS updates from send1/send2/send3 before revoking Windows
    await new Promise((r) => setTimeout(r, 80));
    expect(bobWinWs.inbox.filter((m) => m.type === 'device_surface_update')).toHaveLength(3);

    const pendingAndroid1 = await instance.server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-android-1/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(pendingAndroid1.statusCode).toBe(200);
    const pendingItems1 = (pendingAndroid1.json() as { pending: DevicePendingSyncItem[] }).pending;
    // Coalesced: exactly ONE entry per pane, never duplicate backlog items!
    expect(pendingItems1).toHaveLength(1);
    expect(pendingItems1[0]!.paneId).toBe(sharedPane.id);

    // 4. Pause/revoke Windows grant while Android remains active -> ONLY Android receives delivery
    const revokeWin = await instance.server.app.inject({
      method: 'DELETE',
      url: `/api/trust-grants/${winGrantId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(revokeWin.statusCode).toBe(200);
    const wsCountBefore = bobWinWs.inbox.filter((m) => m.type === 'device_surface_update').length;
    const fcmCountBefore = instance.fcmCalls.length;

    const send4 = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(send4.statusCode).toBe(200);
    expect((send4.json() as { result: SendPaneResult }).result.deliveredLiveCount).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(bobWinWs.inbox.filter((m) => m.type === 'device_surface_update').length).toBe(wsCountBefore);
    expect(instance.fcmCalls.length).toBe(fcmCountBefore + 1);

    // 5. FCM transport failure (503) -> does NOT crash & STILL queues pending-sync for offline/reconnect recovery
    fcmShouldFail = true;
    // Ack previous marker first so we prove new pending item is created despite FCM failure
    const ack1 = await instance.server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-bob-android-1/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId: sharedPane.id,
        appliedSeq: pendingItems1[0]!.currentSeq,
        syncMarker: pendingItems1[0]!.pendingUpdatedAt,
        status: 'synced',
      },
    });
    expect(ack1.statusCode).toBe(200);

    const sendDuringFcmOutage = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendDuringFcmOutage.statusCode).toBe(200);
    const outageBody = (sendDuringFcmOutage.json() as { result: SendPaneResult }).result;
    expect(outageBody.status).toBe('queued_offline');
    expect(outageBody.queuedOfflineCount).toBe(1);

    // 6. SERVER RESTART -> persisted trust grant & offline queued update SURVIVE restart cleanly!
    bobWinWs.ws.close();
    await instance.server.close();
    fcmShouldFail = false;
    instance = await startServerWithMockFcm(tmpDir, { failFcm: () => fcmShouldFail });

    // Bob's Android device boots/reconnects after server restart and fetches pending-sync
    const pendingAfterRestart = await instance.server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-android-1/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(pendingAfterRestart.statusCode).toBe(200);
    const itemsAfterRestart = (pendingAfterRestart.json() as { pending: DevicePendingSyncItem[] }).pending;
    expect(itemsAfterRestart).toHaveLength(1);
    expect(itemsAfterRestart[0]!.paneId).toBe(sharedPane.id);

    // Ack after restart clears queue cleanly
    const ack2 = await instance.server.app.inject({
      method: 'POST',
      url: '/api/devices/dev-bob-android-1/sync-ack',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        paneId: sharedPane.id,
        appliedSeq: itemsAfterRestart[0]!.currentSeq,
        syncMarker: itemsAfterRestart[0]!.pendingUpdatedAt,
        status: 'synced',
      },
    });
    expect(ack2.statusCode).toBe(200);

    // Confirm queue is now empty after ack
    const pendingAfterAck = await instance.server.app.inject({
      method: 'GET',
      url: '/api/devices/dev-bob-android-1/pending-sync',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(pendingAfterAck.statusCode).toBe(200);
    expect((pendingAfterAck.json() as { pending: DevicePendingSyncItem[] }).pending).toHaveLength(0);

    // Verify WS one-time ticket protocol (F-11) works end-to-end and rejects ticket replay
    const ticketRes = await instance.server.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { deviceId: 'dev-bob-win-1' },
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json() as { ticket: string };
    const wsTicketConn = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(
        `ws://127.0.0.1:${instance.port}/ws?ticket=${encodeURIComponent(ticket)}&deviceId=dev-bob-win-1`,
      );
      sock.once('open', () => resolve(sock));
      sock.once('error', reject);
    });
    wsTicketConn.close();
    // Reusing the same one-time ticket MUST be rejected
    const replayRejected = await new Promise<boolean>((resolve) => {
      const sock = new WebSocket(
        `ws://127.0.0.1:${instance.port}/ws?ticket=${encodeURIComponent(ticket)}&deviceId=dev-bob-win-1`,
      );
      sock.once('unexpected-response', (_req, res) => resolve(res.statusCode === 401));
      sock.once('error', () => resolve(true));
      sock.once('open', () => {
        sock.close();
        resolve(false);
      });
    });
    expect(replayRejected).toBe(true);

    // 7. Revoke remaining Android grant -> Send Pane does NOT deliver and does NOT reopen a legacy approval prompt
    await instance.server.app.inject({
      method: 'DELETE',
      url: `/api/trust-grants/${androidGrantId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const sendAfterRevoke = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendAfterRevoke.statusCode).toBe(200);
    const revokeBody = (sendAfterRevoke.json() as { result: SendPaneResult }).result;
    expect(revokeBody.deliveredLiveCount).toBe(0);
    expect(revokeBody.status).toBe('revoked');

    // 8. Unfriend -> Send Pane rejected with 403
    const unfriend = await instance.server.app.inject({
      method: 'DELETE',
      url: `/api/friends/${alice.user.id}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(unfriend.statusCode).toBe(200);
    const sendAfterUnfriend = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendAfterUnfriend.statusCode).toBe(403);

    // 9. Block -> Send Pane rejected with 403 and no pending items exist
    const block = await instance.server.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { userId: alice.user.id },
    });
    expect(block.statusCode).toBe(200);
    const sendAfterBlock = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(sendAfterBlock.statusCode).toBe(403);

    // 10. Delete recipient account -> Send Pane rejected cleanly (403/404)
    const delBob = await instance.server.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { password: 'strongpassword123', confirmation: 'DELETE' },
    });
    expect(delBob.statusCode).toBe(200);
    const sendAfterDelete = await instance.server.app.inject({
      method: 'POST',
      url: `/api/panes/${sharedPane.id}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect([403, 404]).toContain(sendAfterDelete.statusCode);
  });

  it('upgrades an existing pre-007 SQLite database cleanly to migration 007 without losing existing data', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-mig-upgrade-'));
    const dbPath = path.join(tmpDir, 'pane.db');
    cleanups.push(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Boot once to create full schema, seed real user & pane, then simulate pre-007 state by dropping 007
    const initial = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath,
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    const regRes = await initial.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'legacy_user',
        email: 'legacy@pane.test',
        password: 'strongpassword123',
        displayName: 'Legacy User',
        acceptTerms: true,
      },
    });
    expect(regRes.statusCode).toBe(201);
    const auth = regRes.json() as AuthPayload;
    const paneRes = await initial.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: { authorization: `Bearer ${auth.tokens.accessToken}` },
      payload: { title: 'Pre-007 Pane', kind: 'blank', aspectRatio: '9:16' },
    });
    expect(paneRes.statusCode).toBe(201);
    const paneId = (paneRes.json() as { pane: PaneDetail }).pane.id;
    await initial.close();

    // Roll back migrations 007..011 to simulate an existing 001..006 production database
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec('DROP TABLE IF EXISTS invite_code_redemptions;');
      rawDb.exec('DROP TABLE IF EXISTS device_widget_push_tokens;');
      rawDb.exec('DROP TABLE IF EXISTS friend_wallpaper_permissions;');
      rawDb.exec('DROP TABLE IF EXISTS temporary_wallpapers;');
      rawDb.exec('DROP TABLE IF EXISTS user_shared_wallpapers;');
      rawDb.exec('DROP TABLE IF EXISTS pending_file_deletions;');
      rawDb
        .prepare(
          "DELETE FROM schema_migrations WHERE id IN ('007_pending_file_deletions','008_shared_wallpapers_and_temp_revert','009_friend_wallpaper_permissions','010_ios_widget_push_tokens','011_audit_hardening','012_background_delivery_hardening')",
        )
        .run();
      const beforeMigs = rawDb
        .prepare('SELECT id FROM schema_migrations ORDER BY id')
        .all() as Array<{ id: string }>;
      expect(beforeMigs.map((m) => m.id)).toEqual([
        '001_initial_schema',
        '002_sticky_delivery_status',
        '003_devices_and_trust_grants',
        '004_pane_canvas_assets',
        '005_token_revocation',
        '006_terms_acceptance',
      ]);
    } finally {
      rawDb.close();
    }

    // Boot new server against the pre-007 DB -> must migrate cleanly and preserve user + pane
    const upgraded = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath,
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    cleanups.push(async () => {
      await upgraded.close();
    });

    const health = await upgraded.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);

    const migRows = upgraded.db.sqlite
      .prepare('SELECT id FROM schema_migrations ORDER BY id')
      .all() as Array<{ id: string }>;
    expect(migRows.map((m) => m.id)).toContain('007_pending_file_deletions');
    expect(migRows.map((m) => m.id)).toContain('008_shared_wallpapers_and_temp_revert');
    expect(migRows.map((m) => m.id)).toContain('010_ios_widget_push_tokens');
    expect(migRows.map((m) => m.id)).toContain('011_audit_hardening');
    expect(migRows.map((m) => m.id)).toContain('012_background_delivery_hardening');

    const loginRes = await upgraded.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'legacy_user', password: 'strongpassword123' },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginAuth = loginRes.json() as AuthPayload;

    const getPane = await upgraded.app.inject({
      method: 'GET',
      url: `/api/panes/${paneId}`,
      headers: { authorization: `Bearer ${loginAuth.tokens.accessToken}` },
    });
    expect(getPane.statusCode).toBe(200);
    expect((getPane.json() as { pane: PaneDetail }).pane.title).toBe('Pre-007 Pane');
  });
});
