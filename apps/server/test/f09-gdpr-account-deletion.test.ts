import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltPaneServer } from '../src/app.js';

const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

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

function buildMultipart(filename: string, content: Buffer) {
  const boundary = '----PaneF09Boundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    payload: body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function createIsolatedServer() {
  const fcmCalls: Array<{ token: string; data: Record<string, string> }> = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f09-'));
  tempDirs.push(dir);
  const uploadsDir = path.join(dir, 'uploads');

  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as {
      message?: { token?: string; data?: Record<string, string> };
    };
    fcmCalls.push({
      token: parsed.message?.token ?? '',
      data: parsed.message?.data ?? {},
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
    uploadsDir,
    authRateLimitMax: 200,
    fcmAuth: {
      projectId: 'pane-test-proj',
      staticAccessToken: 'test-fcm-bearer',
      fetchImpl: mockFetch,
    },
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing server address');

  return { server, port: addr.port, uploadsDir, fcmCalls };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  acceptTerms = true,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'strongpassword123',
      displayName: username,
      acceptTerms,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

describe('F-09 — GDPR Complete Account Erasure, Uploads Cleanup, Legal Endpoints & UGC Terms', () => {
  it('permanently deletes account, all DB records, physical uploads, sessions, WS tickets, and notifies friend devices while preserving unrelated user data', async () => {
    const { server, port, uploadsDir, fcmCalls } = await createIsolatedServer();
    const alice = await registerUser(server, 'f09_alice');
    const bob = await registerUser(server, 'f09_bob');
    const aliceAuth = { authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { authorization: `Bearer ${bob.tokens.accessToken}` };

    // Verify terms acceptance timestamp persisted on registration
    const aliceRow = server.db.sqlite
      .prepare('SELECT terms_accepted_at, terms_version FROM users WHERE id = ?')
      .get(alice.user.id) as { terms_accepted_at: string | null; terms_version: string | null };
    expect(aliceRow.terms_accepted_at).toBeTruthy();
    expect(aliceRow.terms_version).toBeTruthy();

    // Reject explicit acceptTerms: false
    const rejectTerms = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'f09_no_terms',
        email: 'noterms@pane.test',
        password: 'strongpassword123',
        displayName: 'No Terms',
        acceptTerms: false,
      },
    });
    expect(rejectTerms.statusCode).toBe(400);

    // Become friends
    const fr = (
      await server.app.inject({
        method: 'POST',
        url: '/api/friends/requests',
        headers: aliceAuth,
        payload: { targetUserId: bob.user.id },
      })
    ).json() as { friendshipId: string };
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${fr.friendshipId}/accept`,
      headers: bobAuth,
    });

    // Both Alice and Bob upload files (avatar + wallpaper)
    const upAliceAvatar = buildMultipart('alice-av.png', VALID_1X1_PNG);
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/profile/avatar',
          headers: { ...aliceAuth, ...upAliceAvatar.headers },
          payload: upAliceAvatar.payload,
        })
      ).statusCode,
    ).toBe(200);

    const upAliceWall = buildMultipart('alice-wall.png', VALID_1X1_PNG);
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/assets?kind=wallpaper',
          headers: { ...aliceAuth, ...upAliceWall.headers },
          payload: upAliceWall.payload,
        })
      ).statusCode,
    ).toBe(201);

    const upBobWall = buildMultipart('bob-wall.png', VALID_1X1_PNG);
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/assets?kind=wallpaper',
          headers: { ...bobAuth, ...upBobWall.headers },
          payload: upBobWall.payload,
        })
      ).statusCode,
    ).toBe(201);

    const filesBefore = fs.readdirSync(uploadsDir);
    expect(filesBefore).toHaveLength(3); // 2 Alice + 1 Bob

    // Alice owns a Pane shared with Bob; Bob owns a Pane where Alice is a member AND test FK `pane_members.added_by = alice`
    const alicePaneId = (
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/panes',
          headers: aliceAuth,
          payload: { title: 'Alice Owned Pane' },
        })
      ).json() as { pane: { id: string } }
    ).pane.id;
    await server.app.inject({
      method: 'POST',
      url: `/api/panes/${alicePaneId}/members`,
      headers: aliceAuth,
      payload: { userId: bob.user.id, role: 'editor', canChangeWallpaper: true },
    });

    const bobPaneId = (
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/panes',
          headers: bobAuth,
          payload: { title: 'Bob Owned Pane' },
        })
      ).json() as { pane: { id: string } }
    ).pane.id;
    await server.app.inject({
      method: 'POST',
      url: `/api/panes/${bobPaneId}/members`,
      headers: bobAuth,
      payload: { userId: alice.user.id, role: 'editor', canChangeWallpaper: true },
    });
    // Simulate a surviving pane_members row with added_by = alice.user.id to verify FK safety!
    server.db.sqlite
      .prepare('UPDATE pane_members SET added_by = ? WHERE pane_id = ? AND user_id = ?')
      .run(alice.user.id, bobPaneId, bob.user.id);

    // Sticky notes in both directions + invite code + Bob's closed Android device + active trust grant
    await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: aliceAuth,
      payload: { recipientId: bob.user.id, textContent: 'Bye from Alice' },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites',
      headers: aliceAuth,
      payload: {},
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: bobAuth,
      payload: {
        id: 'dev-f09-bob-phone',
        deviceName: 'Bob Android',
        platform: 'android',
        pushProvider: 'fcm',
        pushToken: 'fcm-tok-f09-bob-9999',
        supportsWallpaper: true,
      },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: bobAuth,
      payload: {
        deviceId: 'dev-f09-bob-phone',
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedPaneId: bobPaneId,
      },
    });

    // Open Alice WebSocket + issue pending ticket
    const tick1 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: aliceAuth,
        payload: {},
      })
    ).json() as { ticket: string };
    const tick2 = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: aliceAuth,
        payload: {},
      })
    ).json() as { ticket: string };

    const wsAlice = new WebSocket(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tick1.ticket)}`,
    );
    const closePromise = new Promise<number>((res) => {
      wsAlice.once('close', (code) => res(code));
    });
    await new Promise<void>((res, rej) => {
      wsAlice.on('message', (raw) => {
        if (JSON.parse(String(raw)).type === 'connected') res();
      });
      wsAlice.once('error', rej);
    });

    // Wrong password or wrong confirmation -> rejected, account stays intact
    expect(
      (
        await server.app.inject({
          method: 'DELETE',
          url: '/api/account',
          headers: aliceAuth,
          payload: { password: 'wrong-password', confirmation: 'DELETE' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await server.app.inject({
          method: 'DELETE',
          url: '/api/account',
          headers: aliceAuth,
          payload: { password: 'strongpassword123', confirmation: 'YES' },
        })
      ).statusCode,
    ).toBe(400);

    // Valid DELETE /api/account -> erases everything cleanly!
    fcmCalls.length = 0;
    const delRes = await server.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: aliceAuth,
      payload: { password: 'strongpassword123', confirmation: 'DELETE' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, deletedFiles: 2 });

    // Alice's live WS immediately closed with 4001 & pending ticket rejected
    expect(await closePromise).toBe(4001);
    const pendingTicketStatus = await new Promise<number>((res) => {
      const ws2 = new WebSocket(
        `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(tick2.ticket)}`,
      );
      ws2.once('unexpected-response', (_r, resp) => {
        resp.resume();
        ws2.terminate();
        res(resp.statusCode ?? 0);
      });
      ws2.on('error', () => {});
    });
    expect(pendingTicketStatus).toBe(401);

    // Bob's closed Android received FCM trust_grant_revoked
    expect(fcmCalls.some((c) => c.data.type === 'trust_grant_revoked')).toBe(true);

    // Physical uploads: ONLY Bob's 1 file remains on disk; Alice's 2 files physically deleted!
    const filesAfter = fs.readdirSync(uploadsDir);
    expect(filesAfter).toHaveLength(1);

    // Zero residual DB rows for Alice across all tables
    const count = (sql: string, ...params: string[]) =>
      Number((server.db.sqlite.prepare(sql).get(...params) as { c: number }).c);
    expect(count('SELECT COUNT(*) AS c FROM users WHERE id = ?', alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM assets WHERE owner_id = ?', alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM panes WHERE owner_id = ?', alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pane_members WHERE user_id = ?', alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM sticky_notes WHERE sender_id = ? OR recipient_id = ?', alice.user.id, alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM friendships WHERE requester_id = ? OR addressee_id = ?', alice.user.id, alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM device_trust_grants WHERE owner_user_id = ? OR grantee_user_id = ?', alice.user.id, alice.user.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM refresh_tokens WHERE user_id = ?', alice.user.id)).toBe(0);

    // Bob's account and Bob's own Pane & asset remain 100% intact!
    const bobPaneGet = await server.app.inject({
      method: 'GET',
      url: `/api/panes/${bobPaneId}`,
      headers: bobAuth,
    });
    expect(bobPaneGet.statusCode).toBe(200);
  });

  it('serves public privacy policy, terms of service, and working web account deletion page (Google Play dual-path compliance)', async () => {
    const { server, uploadsDir } = await createIsolatedServer();
    const carol = await registerUser(server, 'f09_web_carol');

    // Upload a file for Carol
    const up = buildMultipart('carol.png', VALID_1X1_PNG);
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/assets?kind=wallpaper',
          headers: { authorization: `Bearer ${carol.tokens.accessToken}`, ...up.headers },
          payload: up.payload,
        })
      ).statusCode,
    ).toBe(201);
    expect(fs.readdirSync(uploadsDir)).toHaveLength(1);

    // Public legal endpoints return HTML with strict script-free CSP
    for (const url of ['/privacy', '/privacy/sv', '/privacy/en', '/terms', '/terms/sv', '/terms/en', '/delete-account']) {
      const res = await server.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['content-security-policy']).not.toContain('script-src');
    }

    // Wrong password via web form -> 401 and Carol remains
    const badWeb = await server.app.inject({
      method: 'POST',
      url: '/delete-account',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'identifier=f09_web_carol&password=wrongpassword&confirmation=DELETE',
    });
    expect(badWeb.statusCode).toBe(401);

    // Valid web deletion form -> 200, account + physical file deleted!
    const okWeb = await server.app.inject({
      method: 'POST',
      url: '/delete-account',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'identifier=f09_web_carol&password=strongpassword123&confirmation=DELETE',
    });
    expect(okWeb.statusCode).toBe(200);
    expect(okWeb.body).toContain('permanently deleted');
    expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

    // Carol can no longer access /api/auth/me (401)
    const afterMe = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
    });
    expect(afterMe.statusCode).toBe(401);
  });

  it('DEL 8: preserves shared assets on surviving users Panes when uploader deletes account, cleans them once unreferenced, and recovers interrupted deletions', async () => {
    const { server, uploadsDir } = await createIsolatedServer();
    const dataDir = server.config.dataDir;
    const dbPath = server.config.dbPath;
    const alice = await registerUser(server, 'del8_alice');
    const bob = await registerUser(server, 'del8_bob');
    const aliceAuth = { authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { authorization: `Bearer ${bob.tokens.accessToken}` };

    // Become friends
    const fr = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: aliceAuth,
      payload: { targetUserId: bob.user.id },
    });
    expect(fr.statusCode).toBe(201);
    const acceptRes = await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${(fr.json() as { friendshipId: string }).friendshipId}/accept`,
      headers: bobAuth,
    });
    expect(acceptRes.statusCode).toBe(200);

    // Bob creates a Pane and shares it with Alice (editor + canChangeWallpaper)
    const bobPaneRes = await server.app.inject({
      method: 'POST',
      url: '/api/panes',
      headers: bobAuth,
      payload: { title: 'Bob Shared Canvas', kind: 'wallpaper' },
    });
    const bobPaneId = (bobPaneRes.json() as { pane: { id: string } }).pane.id;
    const memberRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${bobPaneId}/members`,
      headers: bobAuth,
      payload: { userId: alice.user.id, role: 'editor', canChangeWallpaper: true },
    });
    expect(memberRes.statusCode).toBe(201);

    // Alice uploads 3 files:
    //  1) private avatar (must be deleted when Alice deletes account)
    //  2) shared background photo placed on Bob's Pane (must SURVIVE for Bob!)
    //  3) shared independent image object placed on Bob's Pane (must SURVIVE for Bob!)
    const avUp = buildMultipart('alice-avatar.png', VALID_1X1_PNG);
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/profile/avatar',
          headers: { ...aliceAuth, ...avUp.headers },
          payload: avUp.payload,
        })
      ).statusCode,
    ).toBe(200);

    const bgUp = buildMultipart('shared-bg.png', VALID_1X1_PNG);
    const sharedBgId = (
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/assets?kind=wallpaper',
          headers: { ...aliceAuth, ...bgUp.headers },
          payload: bgUp.payload,
        })
      ).json() as { asset: { id: string } }
    ).asset.id;

    const imgUp = buildMultipart('shared-obj.png', VALID_1X1_PNG);
    const sharedObjAssetId = (
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/assets?kind=wallpaper',
          headers: { ...aliceAuth, ...imgUp.headers },
          payload: imgUp.payload,
        })
      ).json() as { asset: { id: string } }
    ).asset.id;

    // Alice applies shared background & places independent ImageCanvasObject onto Bob's Pane
    const opsRes = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${bobPaneId}/ops`,
      headers: aliceAuth,
      payload: {
        ops: [
          {
            opId: 'op-del8-bg',
            clientOpId: 'c-del8-bg',
            opType: 'set_background',
            targetObjectId: null,
            payload: { backgroundAssetId: sharedBgId, backgroundCrop: null },
          },
          {
            opId: 'op-del8-img',
            clientOpId: 'c-del8-img',
            opType: 'add_object',
            targetObjectId: 'img-shared-1',
            payload: {
              object: {
                id: 'img-shared-1',
                type: 'image',
                authorId: alice.user.id,
                assetId: sharedObjAssetId,
                fit: 'cover',
                borderRadius: 0.08,
                opacity: 1,
                x: 0.2,
                y: 0.2,
                width: 0.4,
                height: 0.3,
                rotation: 0,
                deleted: false,
              },
            },
          },
        ],
      },
    });
    expect(opsRes.statusCode).toBe(200);
    expect(fs.readdirSync(uploadsDir)).toHaveLength(3);

    // Alice deletes her account -> ONLY Alice's private avatar is removed (1 file);
    // the 2 shared assets referenced by Bob's surviving Pane stay intact on disk & in DB!
    const delAlice = await server.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: aliceAuth,
      payload: { password: 'strongpassword123', confirmation: 'DELETE' },
    });
    expect(delAlice.statusCode).toBe(200);
    expect(delAlice.json()).toEqual({ ok: true, deletedFiles: 1 });
    expect(fs.readdirSync(uploadsDir)).toHaveLength(2);

    // Bob can still load his Pane, its surface document, AND download both shared image assets (200 OK)!
    const bobPaneAfter = await server.app.inject({
      method: 'GET',
      url: `/api/panes/${bobPaneId}`,
      headers: bobAuth,
    });
    expect(bobPaneAfter.statusCode).toBe(200);
    expect((bobPaneAfter.json() as { pane: { backgroundAssetId: string } }).pane.backgroundAssetId).toBe(sharedBgId);

    const bgDownload = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${sharedBgId}`,
      headers: bobAuth,
    });
    expect(bgDownload.statusCode).toBe(200);

    const objDownload = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${sharedObjAssetId}`,
      headers: bobAuth,
    });
    expect(objDownload.statusCode).toBe(200);

    // Zero residual rows referencing Alice's user ID exist anywhere
    const aliceCount = Number(
      (
        server.db.sqlite
          .prepare('SELECT COUNT(*) AS c FROM users WHERE id = ?')
          .get(alice.user.id) as { c: number }
      ).c,
    );
    expect(aliceCount).toBe(0);

    // Once Bob deletes his Pane, those 2 previously-shared assets now have 0 references and ARE cleaned from disk!
    const delBobPane = await server.app.inject({
      method: 'DELETE',
      url: `/api/panes/${bobPaneId}`,
      headers: bobAuth,
    });
    expect(delBobPane.statusCode).toBe(200);
    expect(fs.readdirSync(uploadsDir)).toHaveLength(0);

    // Crash-interruption consistency test:
    // Simulate a file queued in `pending_file_deletions` before an interrupted shutdown ->
    // restarting the server against the same DB/uploadsDir drains it cleanly!
    const orphanKey = '11111111-1111-1111-1111-111111111111.png';
    fs.writeFileSync(path.join(uploadsDir, orphanKey), VALID_1X1_PNG);
    server.db.sqlite
      .prepare('INSERT INTO pending_file_deletions (storage_key, created_at) VALUES (?, ?)')
      .run(orphanKey, new Date().toISOString());
    expect(fs.existsSync(path.join(uploadsDir, orphanKey))).toBe(true);

    // Pop server from cleanup list before closing so afterEach doesn't double-close
    const idx = servers.indexOf(server);
    if (idx >= 0) servers.splice(idx, 1);
    await server.close();

    const restarted = await buildApp({
      dataDir,
      dbPath,
      uploadsDir,
      jwtSecret: 'f09-test-secret-0123456789abcdef',
    });
    servers.push(restarted);
    expect(fs.existsSync(path.join(uploadsDir, orphanKey))).toBe(false);
    const pendingCount = Number(
      (
        restarted.db.sqlite
          .prepare('SELECT COUNT(*) AS c FROM pending_file_deletions')
          .get() as { c: number }
      ).c,
    );
    expect(pendingCount).toBe(0);
  });
});
