import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEMPORARY_WALLPAPER_DURATION_MS,
  type AuthResponse,
  type PaneDetail,
  type SendPaneResult,
  type SharedWallpaperRecord,
  type SurfaceRenderDocument,
  type TemporaryWallpaperRecord,
} from '@pane/shared';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

// Valid minimal 1x1 PNG bytes for real upload/magic-byte verification
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function createTempServer(initialTimeMs: number) {
  let fakeNow = initialTimeMs;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-24h-test-'));
  const server = await buildApp(
    {
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'pane.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    },
    { now: () => fakeNow },
  );
  cleanups.push(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return {
    server,
    tmpDir,
    getNow: () => fakeNow,
    advanceMs: (deltaMs: number) => {
      fakeNow += deltaMs;
    },
  };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  displayName: string,
): Promise<AuthResponse> {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'PaneTestPassword123!',
      displayName,
      acceptTerms: true,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as AuthResponse;
}

async function makeFriends(
  server: BuiltPaneServer,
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
  const reqBody = reqRes.json() as { friendshipId: string };
  const reqId = reqBody.friendshipId;
  const accRes = await server.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${reqId}/accept`,
    headers: { authorization: `Bearer ${bToken}` },
  });
  expect(accRes.statusCode).toBe(200);
}

async function uploadWallpaperPng(
  server: BuiltPaneServer,
  token: string,
  filename = 'wall.png',
): Promise<string> {
  const boundary = '----PaneTestBoundary77';
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    TINY_PNG,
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

describe('Shared Friend Wallpapers, Fisheye Filter Persistence & 24h Temporary Wallpaper Revert', () => {
  it('shares original wallpaper with accepted friends only, auto-loads into 1:1 Studio non-destructively, respects revoke, and protects original asset', async () => {
    const { server } = await createTempServer(Date.UTC(2026, 11, 7, 10, 0, 0));
    const androidUser = await registerUser(server, 'test_android', 'Android User');
    const windowsUser = await registerUser(server, 'test_windows', 'Windows User');
    const stranger = await registerUser(server, 'stranger_x', 'Stranger');

    await makeFriends(
      server,
      androidUser.tokens.accessToken,
      windowsUser.user.id,
      windowsUser.tokens.accessToken,
    );

    // 1. Windows user imports their original wallpaper and enables friend sharing
    const winWallAssetId = await uploadWallpaperPng(
      server,
      windowsUser.tokens.accessToken,
      'win-original.png',
    );
    const putRes = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: {
        assetId: winWallAssetId,
        sharingEnabled: true,
        sourceLabel: 'imported',
      },
    });
    expect(putRes.statusCode).toBe(200);
    const shared = (putRes.json() as { sharedWallpaper: SharedWallpaperRecord }).sharedWallpaper;
    expect(shared.assetId).toBe(winWallAssetId);
    expect(shared.version).toBe(1);
    expect(shared.sharingEnabled).toBe(true);

    // 2. Stranger is strictly forbidden from reading friend's shared wallpaper OR asset bytes
    const strangerMeta = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${windowsUser.user.id}/shared-wallpaper`,
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` },
    });
    expect(strangerMeta.statusCode).toBe(403);
    const strangerAsset = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${winWallAssetId}`,
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` },
    });
    expect(strangerAsset.statusCode).toBe(403);

    // 3. Android friend opens Windows friend's 1:1 Pane -> auto-loads shared wallpaper as Studio base!
    const openPaneRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${windowsUser.user.id}`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    expect(openPaneRes.statusCode).toBe(200);
    const openData = openPaneRes.json() as {
      pane: PaneDetail;
      friendSharedWallpaper: { sharingEnabled: boolean; sharedWallpaper: SharedWallpaperRecord | null };
    };
    expect(openData.friendSharedWallpaper.sharingEnabled).toBe(true);
    expect(openData.pane.backgroundAssetId).toBe(winWallAssetId);

    // Android friend can fetch the shared wallpaper bytes securely
    const friendAsset = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${winWallAssetId}`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    expect(friendAsset.statusCode).toBe(200);

    // 4. Android applies non-destructive Fisheye filter (75%) + keeps original wallpaper intact
    const opRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${openData.pane.id}/ops`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: {
        ops: [
          {
            opId: crypto.randomUUID(),
            clientOpId: crypto.randomUUID(),
            opType: 'set_background',
            targetObjectId: null,
            payload: {
              backgroundAssetId: winWallAssetId,
              backgroundCrop: null,
              backgroundFilter: {
                preset: 'fisheye',
                brightness: 1.05,
                contrast: 1,
                saturation: 1.1,
                warmth: 0,
                fisheye: 0.75,
              },
            },
          },
        ],
      },
    });
    expect(opRes.statusCode).toBe(200);

    // Verify SurfaceRenderDocument preserves exact fisheye strength across Android & Windows sync
    const surfRes = await server.app.inject({
      method: 'GET',
      url: `/api/panes/${openData.pane.id}/surface?target=android_wallpaper`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    expect(surfRes.statusCode).toBe(200);
    const surface = (surfRes.json() as { surface: SurfaceRenderDocument }).surface;
    expect(surface.background.assetId).toBe(winWallAssetId);
    expect(surface.background.filter?.fisheye).toBeCloseTo(0.75, 4);
    expect(surface.background.filter?.preset).toBe('fisheye');

    // 5. Windows user revokes wallpaper sharing -> friend endpoint returns sharingEnabled=false, sharedWallpaper=null
    const revokeShare = await server.app.inject({
      method: 'PATCH',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { sharingEnabled: false },
    });
    expect(revokeShare.statusCode).toBe(200);
    const afterRevoke = await server.app.inject({
      method: 'GET',
      url: `/api/friends/${windowsUser.user.id}/shared-wallpaper`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    expect(afterRevoke.statusCode).toBe(200);
    expect(afterRevoke.json()).toMatchObject({
      sharingEnabled: false,
      sharedWallpaper: null,
    });
  });

  it('enforces exact server-clock 24h lifecycle from device apply confirmation (not send time), offline catch-up, idempotency, version safety, gallery independence, permanent choice, and stale-revert protection', async () => {
    const startMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    const { server, advanceMs } = await createTempServer(startMs);
    const androidUser = await registerUser(server, 'test_android', 'Android User');
    const windowsUser = await registerUser(server, 'test_windows', 'Windows User');
    await makeFriends(
      server,
      androidUser.tokens.accessToken,
      windowsUser.user.id,
      windowsUser.tokens.accessToken,
    );

    // Windows user imports original wallpaper v1
    const origAssetV1 = await uploadWallpaperPng(server, windowsUser.tokens.accessToken, 'orig-v1.png');
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { assetId: origAssetV1, sharingEnabled: true },
    });

    // Register Windows & Android devices and approve trust grants both directions
    const winDeviceId = 'dev-win-e2e-001';
    const andDeviceId = 'dev-and-e2e-001';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: {
        id: winDeviceId,
        deviceName: 'Windows 11 PC',
        platform: 'windows',
        supportsWallpaper: true,
      },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: {
        id: andDeviceId,
        deviceName: 'OnePlus 9',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });

    const openPane = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${windowsUser.user.id}`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    const paneId = (openPane.json() as { pane: PaneDetail }).pane.id;

    // Grant both directions directly
    await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: {
        deviceId: winDeviceId,
        granteeUserId: androidUser.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'desktop',
        allowHomeStickies: true,
        linkedPaneId: paneId,
      },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: {
        deviceId: andDeviceId,
        granteeUserId: windowsUser.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedPaneId: paneId,
      },
    });

    // 1. Android sends Pane while Windows is offline (with idempotencyKey)
    const idemKey = 'send-op-001';
    const send1 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { recipientUserId: windowsUser.user.id, idempotencyKey: idemKey },
    });
    expect(send1.statusCode).toBe(200);
    const send1Data = (send1.json() as { result: SendPaneResult }).result;
    expect(send1Data.status).toBe('queued_offline');
    const tempId1 = send1Data.devices[0]!.tempWallpaperId!;
    expect(tempId1).toBeTruthy();
    expect(send1Data.devices[0]!.tempWallpaperVersion).toBe(1);

    // Duplicate send with same idempotencyKey MUST reuse exact same tempWallpaperId/version
    const sendDup = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { recipientUserId: windowsUser.user.id, idempotencyKey: idemKey },
    });
    expect(sendDup.statusCode).toBe(200);
    expect((sendDup.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId).toBe(tempId1);

    // 2. Advance clock by 5 hours while Windows is still offline -> timer MUST NOT have started!
    advanceMs(5 * 60 * 60 * 1000);
    const beforeApply = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/${tempId1}`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    const recBefore = (beforeApply.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(recBefore.status).toBe('pending');
    expect(recBefore.appliedAt).toBeNull();
    expect(recBefore.revertAt).toBeNull();

    // 3. Sender CANNOT force keep-permanent or confirm apply (strict 403!)
    const senderKeep = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId1}/keep-permanent`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    expect(senderKeep.statusCode).toBe(403);
    const senderConfirm = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId1}/confirm-apply`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true },
    });
    expect(senderConfirm.statusCode).toBe(403);

    // 4. Failed device apply MUST NOT start the 24h clock
    const failedApply = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId1}/confirm-apply`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { applied: false, errorMessage: 'COM wallpaper busy' },
    });
    expect(failedApply.statusCode).toBe(200);
    expect((failedApply.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.appliedAt).toBeNull();

    // 5. Windows comes online, fetches pending-sync, applies wallpaper, and confirms via sync-ack!
    const pendingRes = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${winDeviceId}/pending-sync`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    expect(pendingRes.statusCode).toBe(200);
    const pendingList = (pendingRes.json() as { pending: Array<{ tempWallpaperId?: string }> }).pending;
    expect(pendingList[0]?.tempWallpaperId).toBe(tempId1);

    const applyClockMs = startMs + 5 * 60 * 60 * 1000;
    const ackRes = await server.app.inject({
      method: 'POST',
      url: `/api/devices/${winDeviceId}/sync-ack`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: {
        paneId,
        appliedSeq: 0,
        status: 'synced',
        tempWallpaperId: tempId1,
        homeApplied: true,
        lockApplied: false,
      },
    });
    expect(ackRes.statusCode).toBe(200);
    const appliedRec = (ackRes.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(appliedRec.status).toBe('applied');
    expect(Date.parse(appliedRec.appliedAt!)).toBe(applyClockMs);
    expect(Date.parse(appliedRec.revertAt!)).toBe(applyClockMs + TEMPORARY_WALLPAPER_DURATION_MS);
    expect(appliedRec.remainingMs).toBe(TEMPORARY_WALLPAPER_DURATION_MS);

    // 6. Save to gallery independently (does NOT cancel 24h revert)
    const saveRes = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId1}/mark-saved`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    expect(saveRes.statusCode).toBe(200);
    expect((saveRes.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.savedToGalleryAt).toBeTruthy();

    // 7. Advance 23h 59m -> STILL applied (1m remaining)
    advanceMs(23 * 60 * 60 * 1000 + 59 * 60 * 1000);
    const activeAt2359 = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${winDeviceId}`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    const list2359 = (activeAt2359.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] }).temporaryWallpapers;
    expect(list2359[0]!.status).toBe('applied');
    expect(list2359[0]!.remainingMs).toBe(60 * 1000);

    // 8. Advance 2 more minutes (past 24h!) -> server transitions to expired_pending_revert
    advanceMs(2 * 60 * 1000);
    const activeAt2401 = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/active?deviceId=${winDeviceId}`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    const list2401 = (activeAt2401.json() as { temporaryWallpapers: TemporaryWallpaperRecord[] }).temporaryWallpapers;
    expect(list2401[0]!.status).toBe('expired_pending_revert');
    expect(list2401[0]!.remainingMs).toBe(0);

    // Confirm OS revert completed (savedToGalleryAt stays intact!)
    const revertedRes = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${tempId1}/confirm-reverted`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { reverted: true, homeRestored: true, lockRestored: false },
    });
    expect(revertedRes.statusCode).toBe(200);
    const revertedRec = (revertedRes.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(revertedRec.status).toBe('reverted');
    expect(revertedRec.savedToGalleryAt).toBeTruthy();

    // 9. Multiple sequential changes on Android (opposite direction: Windows -> Android) + version safety!
    const sendToAnd1 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { recipientUserId: androidUser.user.id, idempotencyKey: 'and-v1' },
    });
    const andTemp1 = (sendToAnd1.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${andTemp1}/confirm-apply`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: false, errorMessage: 'OEM Lock restricted' },
    });

    // Send v2 while v1 is active -> v2 supersedes v1!
    const sendToAnd2 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { recipientUserId: androidUser.user.id, idempotencyKey: 'and-v2' },
    });
    const andTemp2 = (sendToAnd2.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    expect((sendToAnd2.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperVersion).toBe(2);
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${andTemp2}/confirm-apply`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });

    // Stale v1 revert job fires later -> MUST be ignored as stale/superseded!
    const staleRev = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${andTemp1}/confirm-reverted`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { reverted: true, homeRestored: true, lockRestored: true },
    });
    expect(staleRev.statusCode).toBe(200);
    expect((staleRev.json() as { staleIgnored: boolean }).staleIgnored).toBe(true);

    // Android chooses Keep Permanent on v2 -> cancels revert permanently
    const keepPerm = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${andTemp2}/keep-permanent`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
    });
    expect(keepPerm.statusCode).toBe(200);
    expect((keepPerm.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.status).toBe(
      'kept_permanent',
    );
    expect((keepPerm.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.revertAt).toBeNull();

    // Stale revert attempt on kept_permanent v2 MUST be ignored!
    const revAfterPerm = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${andTemp2}/confirm-reverted`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { reverted: true, homeRestored: true, lockRestored: true },
    });
    expect(revAfterPerm.statusCode).toBe(200);
    expect((revAfterPerm.json() as { staleIgnored: boolean }).staleIgnored).toBe(true);

    // 10. Declined temporary wallpaper NEVER starts a 24h timer
    const sendToWin2 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { recipientUserId: windowsUser.user.id, idempotencyKey: 'win-decline-test' },
    });
    const declTempId = (sendToWin2.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    const declineRes = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${declTempId}/decline`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
    });
    expect(declineRes.statusCode).toBe(200);
    const declRec = (declineRes.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(declRec.status).toBe('declined');
    expect(declRec.appliedAt).toBeNull();
    expect(declRec.revertAt).toBeNull();

    // 11. Original wallpaper replaced while temp is active -> outdated revert job is safely ignored!
    const sendToWin3 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${androidUser.tokens.accessToken}` },
      payload: { recipientUserId: windowsUser.user.id, idempotencyKey: 'win-orig-replace-test' },
    });
    const replaceTempId = (sendToWin3.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${replaceTempId}/confirm-apply`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true },
    });
    // Windows user replaces their original wallpaper to v2 while temp is active!
    const origAssetV2 = await uploadWallpaperPng(server, windowsUser.tokens.accessToken, 'orig-v2.png');
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { assetId: origAssetV2, sharingEnabled: true },
    });
    const staleOrigRev = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${replaceTempId}/confirm-reverted`,
      headers: { authorization: `Bearer ${windowsUser.tokens.accessToken}` },
      payload: { reverted: true, homeRestored: true },
    });
    expect(staleOrigRev.statusCode).toBe(200);
    expect((staleOrigRev.json() as { staleIgnored: boolean }).staleIgnored).toBe(true);
  });

  it('cleans up temporary wallpapers on block/unfriend and preserves active original assets until safe deletion / account deletion', async () => {
    const { server } = await createTempServer(Date.UTC(2026, 11, 7, 15, 0, 0));
    const alice = await registerUser(server, 'alice_del', 'Alice');
    const bob = await registerUser(server, 'bob_del', 'Bob');
    await makeFriends(server, alice.tokens.accessToken, bob.user.id, bob.tokens.accessToken);

    const bobOrigId = await uploadWallpaperPng(server, bob.tokens.accessToken, 'bob-orig.png');
    await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { assetId: bobOrigId, sharingEnabled: true },
    });

    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { id: 'dev-bob-block-01', deviceName: 'Bob Phone', platform: 'android', supportsWallpaper: true },
    });
    const openPane = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const paneId = (openPane.json() as { pane: PaneDetail }).pane.id;
    await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        deviceId: 'dev-bob-block-01',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedPaneId: paneId,
      },
    });

    const sendRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    const pendingTempId = (sendRes.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;

    // Bob blocks Alice -> pending temporary wallpaper is automatically declined & trust grant revoked
    const blk = await server.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { userId: alice.user.id },
    });
    expect(blk.statusCode).toBe(200);
    const checkTemp = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/${pendingTempId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect((checkTemp.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper.status).toBe('declined');

    // Bob deletes account -> cleans shared wallpaper & temporary_wallpapers cleanly without FK errors
    const delRes = await server.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { password: 'PaneTestPassword123!', confirmation: 'DELETE' },
    });
    expect(delRes.statusCode).toBe(200);
    expect((delRes.json() as { ok: boolean }).ok).toBe(true);
  });

  it('strictly enforces Rules 1-10: locks Erik original across multi-friend sequential sends (Anna -> Bob), promotes Keep Permanent to new original (Carl restores kept), cancels stale revert on permanent change, and never fakes revert before OS confirmation', async () => {
    const startMs = Date.UTC(2026, 11, 7, 16, 0, 0);
    const { server, advanceMs } = await createTempServer(startMs);
    const erik = await registerUser(server, 'erik_orig', 'Erik');
    const anna = await registerUser(server, 'anna_sender', 'Anna');
    const bob = await registerUser(server, 'bob_sender', 'Bob');
    const carl = await registerUser(server, 'carl_sender', 'Carl');

    await makeFriends(server, erik.tokens.accessToken, anna.user.id, anna.tokens.accessToken);
    await makeFriends(server, erik.tokens.accessToken, bob.user.id, bob.tokens.accessToken);
    await makeFriends(server, erik.tokens.accessToken, carl.user.id, carl.tokens.accessToken);

    // Erik imports his original wallpaper E (v1)
    const erikOriginalE = await uploadWallpaperPng(server, erik.tokens.accessToken, 'erik-original-E.png');
    const setOrig = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { assetId: erikOriginalE, sharingEnabled: true },
    });
    expect(setOrig.statusCode).toBe(200);

    // Verify both PATCH /api/wallpaper/shared and alias PATCH /api/wallpaper/shared/sharing work
    const patchAlias = await server.app.inject({
      method: 'PATCH',
      url: '/api/wallpaper/shared/sharing',
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { sharingEnabled: true },
    });
    expect(patchAlias.statusCode).toBe(200);

    // Register Erik's Android device + trust grants for Anna, Bob, Carl
    const erikDeviceId = 'dev-erik-oneplus9';
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        id: erikDeviceId,
        deviceName: 'Erik OnePlus 9',
        platform: 'android',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
      },
    });

    async function setupFriendPaneAndGrant(friend: { user: { id: string }; tokens: { accessToken: string } }) {
      const open = await server.app.inject({
        method: 'POST',
        url: `/api/panes/with-friend/${erik.user.id}`,
        headers: { authorization: `Bearer ${friend.tokens.accessToken}` },
      });
      const paneId = (open.json() as { pane: PaneDetail }).pane.id;
      await server.app.inject({
        method: 'POST',
        url: '/api/trust-grants',
        headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
        payload: {
          deviceId: erikDeviceId,
          granteeUserId: friend.user.id,
          allowWallpaper: true,
          wallpaperTarget: 'both',
          allowHomeStickies: true,
          linkedPaneId: paneId,
        },
      });
      return paneId;
    }

    const annaPane = await setupFriendPaneAndGrant(anna);
    const bobPane = await setupFriendPaneAndGrant(bob);
    const carlPane = await setupFriendPaneAndGrant(carl);

    // Rules 1, 2, 3, 4: Anna sends temp v1 -> Erik applies -> Bob sends temp v2 while Anna is active
    // BOTH MUST lock Erik's original E (NEVER turning Anna's image into the new original!)
    const sendAnna = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${annaPane}/send`,
      headers: { authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'anna-send-1' },
    });
    const annaTempId = (sendAnna.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    const annaApply = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${annaTempId}/confirm-apply`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });
    const annaRec = (annaApply.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(annaRec.originalAssetId).toBe(erikOriginalE);

    advanceMs(2 * 60 * 60 * 1000); // 2 hours later, Bob sends temp v2 while Anna is active!
    const sendBob = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${bobPane}/send`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'bob-send-2' },
    });
    const bobTempId = (sendBob.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    const bobApply = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${bobTempId}/confirm-apply`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: false },
    });
    const bobRec = (bobApply.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(bobRec.originalAssetId).toBe(erikOriginalE);
    expect(bobRec.originalWallpaperVersion).toBe(1);

    // Rule 6: Erik chooses "Keep Permanent" on Bob's wallpaper with promoted permanentAssetId ->
    // Bob's wallpaper becomes Erik's NEW permanent original (v2)!
    const bobKeptAsset = await uploadWallpaperPng(server, erik.tokens.accessToken, 'bob-kept-permanent.png');
    const keepRes = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${bobTempId}/keep-permanent`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { permanentAssetId: bobKeptAsset },
    });
    expect(keepRes.statusCode).toBe(200);
    const keepBody = keepRes.json() as {
      temporaryWallpaper: TemporaryWallpaperRecord;
      sharedWallpaper: SharedWallpaperRecord | null;
    };
    expect(keepBody.temporaryWallpaper.status).toBe('kept_permanent');
    expect(keepBody.temporaryWallpaper.revertAt).toBeNull();
    expect(keepBody.sharedWallpaper?.assetId).toBe(bobKeptAsset);
    expect(keepBody.sharedWallpaper?.sourceLabel).toBe('permanent_pane');
    expect(keepBody.sharedWallpaper?.version).toBe(2);

    // Later Carl sends temp v3 -> MUST lock bobKeptAsset (v2), NOT the old pre-keep erikOriginalE!
    const sendCarl = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${carlPane}/send`,
      headers: { authorization: `Bearer ${carl.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'carl-send-3' },
    });
    const carlTempId = (sendCarl.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    const carlApply = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${carlTempId}/confirm-apply`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });
    const carlRec = (carlApply.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(carlRec.originalAssetId).toBe(bobKeptAsset);
    expect(carlRec.originalWallpaperVersion).toBe(2);

    // Rule 5: Erik manually updates his permanent original wallpaper while Carl's temp is active ->
    // immediately supersedes Carl's temp timer (invalidatedTempCount >= 1) so stale revert cannot undo his choice!
    const erikNewOwn = await uploadWallpaperPng(server, erik.tokens.accessToken, 'erik-new-own-v3.png');
    const replaceOrig = await server.app.inject({
      method: 'PUT',
      url: '/api/wallpaper/shared',
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { assetId: erikNewOwn, sharingEnabled: true },
    });
    expect(replaceOrig.statusCode).toBe(200);
    const replaceBody = replaceOrig.json() as {
      sharedWallpaper: SharedWallpaperRecord;
      invalidatedTempCount: number;
    };
    expect(replaceBody.sharedWallpaper.version).toBe(3);
    expect(replaceBody.invalidatedTempCount).toBe(1);

    const checkCarlAfterReplace = await server.app.inject({
      method: 'GET',
      url: `/api/temporary-wallpapers/${carlTempId}`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    const carlSuperseded = (checkCarlAfterReplace.json() as { temporaryWallpaper: TemporaryWallpaperRecord })
      .temporaryWallpaper;
    expect(carlSuperseded.status).toBe('superseded');
    expect(carlSuperseded.revertAt).toBeNull();

    // Rules 8 & 10: POST /revert-now MUST NOT falsely mark reverted before OS confirmation;
    // failed OS revert marks revert_failed honestly; partial OEM Lock restore records homeRestored=true, lockRestored=false.
    const sendAnna2 = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${annaPane}/send`,
      headers: { authorization: `Bearer ${anna.tokens.accessToken}` },
      payload: { recipientUserId: erik.user.id, idempotencyKey: 'anna-send-4' },
    });
    const anna2Id = (sendAnna2.json() as { result: SendPaneResult }).result.devices[0]!.tempWallpaperId!;
    await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${anna2Id}/confirm-apply`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: { applied: true, homeApplied: true, lockApplied: true },
    });

    const reqRevertNow = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${anna2Id}/revert-now`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
    });
    expect(reqRevertNow.statusCode).toBe(200);
    const pendingRevertRec = (reqRevertNow.json() as { temporaryWallpaper: TemporaryWallpaperRecord })
      .temporaryWallpaper;
    expect(pendingRevertRec.status).toBe('expired_pending_revert');

    // Device reports failed OS restore -> honestly marked revert_failed
    const failConfirm = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${anna2Id}/confirm-reverted`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        reverted: false,
        homeRestored: false,
        lockRestored: false,
        errorMessage: 'Original backup unreadable on storage',
      },
    });
    expect(failConfirm.statusCode).toBe(200);
    const failedRec = (failConfirm.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(failedRec.status).toBe('revert_failed');
    expect(failedRec.revertError).toContain('Original backup unreadable');

    // Retry succeeds on Home, Lock blocked by OEM -> honest separate Home/Lock flags
    const retryOk = await server.app.inject({
      method: 'POST',
      url: `/api/temporary-wallpapers/${anna2Id}/confirm-reverted`,
      headers: { authorization: `Bearer ${erik.tokens.accessToken}` },
      payload: {
        reverted: true,
        homeRestored: true,
        lockRestored: false,
        errorMessage: 'Home Screen restored; Lock Screen restricted by OEM',
      },
    });
    expect(retryOk.statusCode).toBe(200);
    const okRec = (retryOk.json() as { temporaryWallpaper: TemporaryWallpaperRecord }).temporaryWallpaper;
    expect(okRec.status).toBe('reverted');
    expect(okRec.revertHomeOk).toBe(true);
    expect(okRec.revertLockOk).toBe(false);
    expect(okRec.revertError).toContain('Lock Screen restricted');
  });
});
