import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import { MultiWindowRateLimiter } from '../src/security/rate-limit.js';

// Valid 1x1 transparent PNG (67 bytes)
const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

/**
 * Generates a real pixel-filled PNG (pure IHDR + IDAT + IEND, zero metadata chunks)
 * whose actual pixel payload is approximately `minBytes` bytes even after EXIF/tEXt stripping.
 */
async function makePixelPngAtLeast(minBytes: number): Promise<Buffer> {
  const side = Math.max(8, Math.ceil(Math.sqrt(minBytes / 3)));
  const raw = Buffer.alloc(side * side * 3);
  for (let i = 0; i < raw.length; i += 1) {
    raw[i] = (i * 73 + 41) & 0xff;
  }
  return sharp(raw, { raw: { width: side, height: side, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

function buildMultipart(
  filename: string,
  contentType: string,
  content: Buffer,
): { payload: Buffer; boundary: string } {
  const boundary = `----PaneF02Boundary${crypto.randomBytes(6).toString('hex')}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { payload: Buffer.concat([header, content, footer]), boundary };
}

interface AuthResult {
  user: { id: string; username: string };
  tokens: { accessToken: string; refreshToken: string };
}

describe('F-02 — Upload & Send Pane Rate Limiting, Truncation Checks, and Race-Safe Storage Quotas', () => {
  const servers: BuiltPaneServer[] = [];
  const tempDirs: string[] = [];

  async function createTestServer(
    overrides: Parameters<typeof buildApp>[0] = {},
  ): Promise<{ server: BuiltPaneServer; uploadsDir: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f02-'));
    tempDirs.push(dir);
    const uploadsDir = path.join(dir, 'uploads');
    const server = await buildApp({
      dataDir: dir,
      dbPath: path.join(dir, 'pane.db'),
      uploadsDir,
      authRateLimitMax: 200,
      ...overrides,
    });
    servers.push(server);
    return { server, uploadsDir };
  }

  async function registerUser(
    server: BuiltPaneServer,
    username: string,
  ): Promise<AuthResult> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username,
        email: `${username}@pane.test`,
        password: 'super-strong-password-123',
        displayName: username,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as AuthResult;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d && fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('defaults to 250 MB per-user storage quota and allows normal image uploads, avatar changes, and downloads', async () => {
    const { server } = await createTestServer();
    expect(server.config.userStorageQuotaBytes).toBe(250 * 1024 * 1024);
    expect(server.config.assetUploadBurstMax).toBe(10);
    expect(server.config.assetUploadWindowMax).toBe(40);
    expect(server.config.avatarUploadRateLimitMax).toBe(5);
    expect(server.config.sendPaneBurstMax).toBe(6);
    expect(server.config.sendPaneWindowMax).toBe(30);

    const alice = await registerUser(server, 'alice');

    for (const kind of ['wallpaper', 'sticker', 'sticky_preview'] as const) {
      const mp = buildMultipart(`${kind}.png`, 'image/png', VALID_1X1_PNG);
      const res = await server.app.inject({
        method: 'POST',
        url: `/api/assets?kind=${kind}`,
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
    }

    const avatarMp = buildMultipart('avatar.png', 'image/png', VALID_1X1_PNG);
    const avatarRes = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${avatarMp.boundary}`,
      },
      payload: avatarMp.payload,
    });
    expect(avatarRes.statusCode).toBe(200);
    expect(avatarRes.json().user.avatarAssetId).toBeTruthy();
  });

  it('enforces per-user burst and sustained rate limits on POST /api/assets with 429 + Retry-After without blocking other users on same IP', async () => {
    const { server } = await createTestServer({
      assetUploadBurstMax: 3,
      assetUploadBurstWindowMs: 60_000,
      assetUploadWindowMax: 10,
      assetUploadWindowMs: 15 * 60_000,
    });

    const alice = await registerUser(server, 'alice');
    const bob = await registerUser(server, 'bob');

    // Alice uses her full burst of 3 uploads
    for (let i = 0; i < 3; i += 1) {
      const mp = buildMultipart(`a-${i}.png`, 'image/png', VALID_1X1_PNG);
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
    }

    // 4th upload from Alice is rejected with 429 and Retry-After
    const blockedMp = buildMultipart('a-4.png', 'image/png', VALID_1X1_PNG);
    const blocked = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${blockedMp.boundary}`,
      },
      payload: blockedMp.payload,
    });
    expect(blocked.statusCode).toBe(429);
    const retryAfter = Number(blocked.headers['retry-after']);
    expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);

    // Bob on the EXACT SAME IP is NOT affected by Alice's per-user limit
    const bobMp = buildMultipart('bob.png', 'image/png', VALID_1X1_PNG);
    const bobRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${bob.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${bobMp.boundary}`,
      },
      payload: bobMp.payload,
    });
    expect(bobRes.statusCode).toBe(201);

    // Verify MultiWindowRateLimiter atomicity: rejecting on sustained window does not consume burst slot
    const multi = new MultiWindowRateLimiter([
      { maxRequests: 5, windowMs: 1000 },
      { maxRequests: 2, windowMs: 60_000 },
    ]);
    expect(multi.check('u1').allowed).toBe(true);
    expect(multi.check('u1').allowed).toBe(true);
    const rejected = multi.check('u1');
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('enforces per-user rate limit on POST /api/profile/avatar with 429 + Retry-After without blocking other users', async () => {
    const { server } = await createTestServer({
      avatarUploadRateLimitMax: 2,
      avatarUploadRateLimitWindowMs: 15 * 60_000,
    });

    const alice = await registerUser(server, 'alice');
    const bob = await registerUser(server, 'bob');

    for (let i = 0; i < 2; i += 1) {
      const mp = buildMultipart(`av-${i}.png`, 'image/png', VALID_1X1_PNG);
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/profile/avatar',
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(200);
    }

    const blockedMp = buildMultipart('av-3.png', 'image/png', VALID_1X1_PNG);
    const blocked = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${blockedMp.boundary}`,
      },
      payload: blockedMp.payload,
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Bob on same IP can still change avatar
    const bobMp = buildMultipart('bob-av.png', 'image/png', VALID_1X1_PNG);
    const bobRes = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${bob.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${bobMp.boundary}`,
      },
      payload: bobMp.payload,
    });
    expect(bobRes.statusCode).toBe(200);
  });

  it('enforces per-user rate limit on POST /api/panes/:id/send with 429 + Retry-After while keeping offline queue & FCM working', async () => {
    const { server } = await createTestServer({
      sendPaneBurstMax: 2,
      sendPaneBurstWindowMs: 60_000,
      sendPaneWindowMax: 10,
      sendPaneWindowMs: 15 * 60_000,
    });

    const alice = await registerUser(server, 'alice');
    const bob = await registerUser(server, 'bob');

    // Become friends
    const frReq = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.user.id },
    });
    expect(frReq.statusCode).toBe(201);
    const frId = frReq.json().friendshipId as string;

    const frAcc = await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${frId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(frAcc.statusCode).toBe(200);

    // Register Bob's offline Android device and grant Alice wallpaper permission
    const bobDeviceId = `dev-${crypto.randomUUID()}`;
    const regDev = await server.app.inject({
      method: 'POST',
      url: '/api/devices/register',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        id: bobDeviceId,
        deviceName: 'Bob Pixel',
        platform: 'android',
        osVersion: 'Android 15',
        supportsWallpaper: true,
        supportsLockWallpaper: true,
        supportsHomeWidgets: true,
      },
    });
    expect(regDev.statusCode).toBe(200);

    const openPane = await server.app.inject({
      method: 'POST',
      url: `/api/panes/with-friend/${bob.user.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(openPane.statusCode).toBe(200);
    const paneId = openPane.json().pane.id as string;

    const directGrant = await server.app.inject({
      method: 'POST',
      url: '/api/trust-grants',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: {
        deviceId: bobDeviceId,
        granteeUserId: alice.user.id,
        allowWallpaper: true,
        wallpaperTarget: 'both',
        allowHomeStickies: true,
        linkedPaneId: paneId,
      },
    });
    expect(directGrant.statusCode).toBe(201);

    // First 2 Send Pane requests succeed and queue cleanly for offline device
    for (let i = 0; i < 2; i += 1) {
      const sendRes = await server.app.inject({
        method: 'POST',
        url: `/api/panes/${paneId}/send`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { recipientUserId: bob.user.id },
      });
      expect(sendRes.statusCode).toBe(200);
      expect(sendRes.json().result.status).toBe('queued_offline');
    }

    // 3rd rapid Send Pane from Alice is rate-limited with 429 + Retry-After
    const spamSend = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientUserId: bob.user.id },
    });
    expect(spamSend.statusCode).toBe(429);
    expect(Number(spamSend.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Offline queue for Bob's device still contains the delivered pending sync cleanly
    const pending = await server.app.inject({
      method: 'GET',
      url: `/api/devices/${bobDeviceId}/pending-sync`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json().pending.length).toBeGreaterThanOrEqual(1);

    // Bob is NOT blocked by Alice's Send Pane rate limit
    const bobSend = await server.app.inject({
      method: 'POST',
      url: `/api/panes/${paneId}/send`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { recipientUserId: alice.user.id },
    });
    expect(bobSend.statusCode).toBe(200);
  });

  it('enforces shared per-user storage quota across assets and avatars with 413 and zero orphan files', async () => {
    const png = await makePixelPngAtLeast(1500);
    const quotaBytes = Math.floor(png.length * 2.5); // fits 2 uploads, blocks 3rd
    const { server, uploadsDir } = await createTestServer({
      userStorageQuotaBytes: quotaBytes,
      assetUploadBurstMax: 20,
      assetUploadWindowMax: 50,
    });

    const alice = await registerUser(server, 'alice');
    const bob = await registerUser(server, 'bob');

    for (let i = 0; i < 2; i += 1) {
      const mp = buildMultipart(`img-${i}.png`, 'image/png', png);
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
    }

    expect(fs.readdirSync(uploadsDir).length).toBe(2);

    // 3rd asset exceeds quota -> 413, no new disk file
    const overAsset = buildMultipart('img-3.png', 'image/png', png);
    const overAssetRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${overAsset.boundary}`,
      },
      payload: overAsset.payload,
    });
    expect(overAssetRes.statusCode).toBe(413);
    expect(overAssetRes.json()).toMatchObject({
      quotaBytes,
      usedBytes: png.length * 2,
    });
    expect(fs.readdirSync(uploadsDir).length).toBe(2);

    // Avatar upload shares the same per-user quota -> also rejected 413, no new disk file
    const overAvatar = buildMultipart('av.png', 'image/png', png);
    const overAvatarRes = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${overAvatar.boundary}`,
      },
      payload: overAvatar.payload,
    });
    expect(overAvatarRes.statusCode).toBe(413);
    expect(fs.readdirSync(uploadsDir).length).toBe(2);

    // Bob has his own independent quota and succeeds
    const bobMp = buildMultipart('bob.png', 'image/png', png);
    const bobRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${bob.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${bobMp.boundary}`,
      },
      payload: bobMp.payload,
    });
    expect(bobRes.statusCode).toBe(201);
    expect(fs.readdirSync(uploadsDir).length).toBe(3);
  });

  it('prevents concurrent uploads from bypassing per-user storage quota via race conditions', async () => {
    const png = await makePixelPngAtLeast(1800);
    const quotaBytes = Math.floor(png.length * 2.5); // Fits at most 2; 3rd exceeds quota
    const { server, uploadsDir } = await createTestServer({
      userStorageQuotaBytes: quotaBytes,
      assetUploadBurstMax: 50,
      assetUploadWindowMax: 100,
      avatarUploadRateLimitMax: 50,
    });

    const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const alice = await registerUser(server, 'alice');

    // Launch 12 genuine concurrent HTTP uploads (10 assets + 2 avatars) simultaneously
    const uploadPromises: Array<Promise<{ status: number }>> = [];
    for (let i = 0; i < 12; i += 1) {
      const isAvatar = i >= 10;
      const mp = buildMultipart(`race-${i}.png`, 'image/png', png);
      const url = isAvatar
        ? `${address}/api/profile/avatar`
        : `${address}/api/assets?kind=wallpaper`;
      uploadPromises.push(
        fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${alice.tokens.accessToken}`,
            'content-type': `multipart/form-data; boundary=${mp.boundary}`,
          },
          body: new Uint8Array(mp.payload),
        }).then((res) => ({ status: res.status })),
      );
    }

    const results = await Promise.all(uploadPromises);
    const succeeded = results.filter((r) => r.status === 201 || r.status === 200);
    const quotaRejected = results.filter((r) => r.status === 413);

    expect(succeeded.length).toBe(2);
    expect(quotaRejected.length).toBe(10);

    // Persisted DB bytes and on-disk files strictly obey quota with zero orphan leaks
    const dbSum = server.db.sqlite
      .prepare(
        'SELECT COALESCE(SUM(byte_size), 0) AS total, COUNT(*) AS cnt FROM assets WHERE owner_id = ?',
      )
      .get(alice.user.id) as { total: number; cnt: number };

    expect(dbSum.cnt).toBe(2);
    expect(dbSum.total).toBe(2 * png.length);
    expect(dbSum.total).toBeLessThanOrEqual(quotaBytes);
    expect(fs.readdirSync(uploadsDir).length).toBe(2);
  });

  it('rejects oversized/truncated multipart files with 413 and invalid files with 400 before saving anything to disk or DB', async () => {
    const { server, uploadsDir } = await createTestServer({
      maxAssetUploadBytes: 2048,
      maxAvatarUploadBytes: 1500,
      assetUploadBurstMax: 20,
      avatarUploadRateLimitMax: 20,
    });

    const alice = await registerUser(server, 'alice');

    // 1. Asset slightly above maxAssetUploadBytes (triggers busboy file.file.truncated!) -> 413
    const truncatedPng = await makePixelPngAtLeast(2600);
    const truncMp = buildMultipart('too-big.png', 'image/png', truncatedPng);
    const truncRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${truncMp.boundary}`,
      },
      payload: truncMp.payload,
    });
    expect(truncRes.statusCode).toBe(413);

    // 2. Oversized Content-Length fast-reject -> 413
    const hugePng = await makePixelPngAtLeast(300 * 1024);
    const hugeMp = buildMultipart('huge.png', 'image/png', hugePng);
    const hugeRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${hugeMp.boundary}`,
        'content-length': String(hugeMp.payload.length),
      },
      payload: hugeMp.payload,
    });
    expect(hugeRes.statusCode).toBe(413);

    // 3. Oversized/truncated avatar (> 1500 bytes) -> 413
    const bigAvatar = await makePixelPngAtLeast(1900);
    const bigAvatarMp = buildMultipart('big-avatar.png', 'image/png', bigAvatar);
    const bigAvatarRes = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${bigAvatarMp.boundary}`,
      },
      payload: bigAvatarMp.payload,
    });
    expect(bigAvatarRes.statusCode).toBe(413);

    // 4. Disguised SVG/HTML -> 400
    const svgMp = buildMultipart(
      'evil.png',
      'image/png',
      Buffer.from('<svg onload="alert(1)"></svg>'),
    );
    const svgRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticker',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${svgMp.boundary}`,
      },
      payload: svgMp.payload,
    });
    expect(svgRes.statusCode).toBe(400);

    // 5. Empty file -> 400
    const emptyMp = buildMultipart('empty.png', 'image/png', Buffer.alloc(0));
    const emptyRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${emptyMp.boundary}`,
      },
      payload: emptyMp.payload,
    });
    expect(emptyRes.statusCode).toBe(400);

    // Verify ZERO files saved on disk and ZERO bytes charged to Alice's quota
    const filesOnDisk = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
    expect(filesOnDisk.length).toBe(0);

    const dbCount = server.db.sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM assets WHERE owner_id = ?')
      .get(alice.user.id) as { cnt: number };
    expect(dbCount.cnt).toBe(0);
  });
});
