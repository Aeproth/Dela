import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

// Valid 1x1 transparent PNG
const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function buildMultipart(
  filename: string,
  contentType: string,
  content: Buffer,
): { payload: Buffer; boundary: string } {
  const boundary = '----DelaTestBoundary7MA4YWxkTrZu0gW';
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { payload: Buffer.concat([header, content, footer]), boundary };
}

describe('Dela Server — Phase 1 Foundation', () => {
  let tempDir: string;
  let server: BuiltDelaServer;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-test-'));
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'dela.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      authRateLimitMax: 50,
    });
  });

  afterEach(async () => {
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves health check with database connected and security headers', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'ok',
      service: 'dela-server',
      database: 'connected',
    });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('registers, logs in, rejects duplicate accounts and invalid credentials', async () => {
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'Alice.Dev',
        email: 'Alice@Example.com',
        password: 'supersecretpassword',
        displayName: 'Alice',
        deviceName: 'Windows Desktop',
      },
    });

    expect(reg.statusCode).toBe(201);
    const body = reg.json();
    expect(body.user.username).toBe('alice.dev');
    expect(body.user.email).toBe('alice@example.com');
    expect(body.tokens.accessToken).toBeTruthy();
    expect(body.tokens.refreshToken).toBeTruthy();

    // Duplicate username rejected (case-insensitive)
    const dupUser = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'ALICE.DEV',
        email: 'other@example.com',
        password: 'supersecretpassword',
        displayName: 'Alice 2',
      },
    });
    expect(dupUser.statusCode).toBe(409);

    // Wrong password rejected
    const badLogin = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'alice.dev', password: 'wrongpassword' },
    });
    expect(badLogin.statusCode).toBe(401);

    // Valid login by email works
    const goodLogin = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'alice@example.com', password: 'supersecretpassword' },
    });
    expect(goodLogin.statusCode).toBe(200);
    expect(goodLogin.json().user.id).toBe(body.user.id);
  });

  it('rotates refresh tokens and revokes all sessions on refresh token reuse', async () => {
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'bob',
        email: 'bob@example.com',
        password: 'password1234',
        displayName: 'Bob',
      },
    });
    const initialRefresh = reg.json().tokens.refreshToken as string;

    // First refresh succeeds and rotates token
    const refreshed = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: initialRefresh },
    });
    expect(refreshed.statusCode).toBe(200);
    const secondRefresh = refreshed.json().tokens.refreshToken as string;
    expect(secondRefresh).not.toBe(initialRefresh);

    // Replaying the old refresh token triggers reuse detection and revokes ALL sessions
    const replay = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: initialRefresh },
    });
    expect(replay.statusCode).toBe(401);

    // Even the rotated secondRefresh must now be revoked
    const afterReuse = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: secondRefresh },
    });
    expect(afterReuse.statusCode).toBe(401);
  });

  it('revokes session on logout and rejects tampered JWTs', async () => {
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'claire',
        email: 'claire@example.com',
        password: 'password1234',
        displayName: 'Claire',
      },
    });
    const { accessToken, refreshToken } = reg.json().tokens as {
      accessToken: string;
      refreshToken: string;
    };

    // Tampered token rejected
    const tampered = `${accessToken.slice(0, -4)}AAAA`;
    const badMe = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(badMe.statusCode).toBe(401);

    // Logout revokes refresh token
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { refreshToken },
    });
    expect(logoutRes.statusCode).toBe(200);

    const refreshAfterLogout = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken },
    });
    expect(refreshAfterLogout.statusCode).toBe(401);
  });

  it('updates profile, validates avatar magic bytes, requires auth for assets, and rejects SVG/script uploads', async () => {
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'diana',
        email: 'diana@example.com',
        password: 'password1234',
        displayName: 'Diana',
      },
    });
    const token = reg.json().tokens.accessToken as string;

    // Update profile
    const patchRes = await server.app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        displayName: 'Diana Prince',
        bio: 'Sharing doodles across devices',
        statusText: 'Drawing now',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().user.displayName).toBe('Diana Prince');
    expect(patchRes.json().user.bio).toBe('Sharing doodles across devices');

    // Reject disguised SVG claiming to be image/png
    const fakeSvg = buildMultipart(
      'evil.png',
      'image/png',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    );
    const badUpload = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': `multipart/form-data; boundary=${fakeSvg.boundary}`,
      },
      payload: fakeSvg.payload,
    });
    expect(badUpload.statusCode).toBe(400);

    // Accept real PNG avatar
    const goodPng = buildMultipart('avatar.png', 'image/png', VALID_1X1_PNG);
    const okUpload = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': `multipart/form-data; boundary=${goodPng.boundary}`,
      },
      payload: goodPng.payload,
    });
    expect(okUpload.statusCode).toBe(200);
    const avatarUrl = okUpload.json().user.avatarUrl as string;
    expect(avatarUrl).toMatch(/^\/api\/assets\/.+/);

    // Unauthenticated fetch to asset MUST be rejected
    const unauthAsset = await server.app.inject({
      method: 'GET',
      url: avatarUrl,
    });
    expect(unauthAsset.statusCode).toBe(401);

    // Authenticated fetch returns original PNG bytes with nosniff
    const authAsset = await server.app.inject({
      method: 'GET',
      url: avatarUrl,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authAsset.statusCode).toBe(200);
    expect(authAsset.headers['content-type']).toBe('image/png');
    expect(authAsset.headers['x-content-type-options']).toBe('nosniff');
    expect(authAsset.rawPayload.equals(VALID_1X1_PNG)).toBe(true);
  });

  it('persists users, profiles, avatars, and sessions across full server restart', async () => {
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'persistent_user',
        email: 'persist@example.com',
        password: 'password1234',
        displayName: 'Before Restart',
      },
    });
    expect(reg.statusCode).toBe(201);
    const { accessToken, refreshToken } = reg.json().tokens as {
      accessToken: string;
      refreshToken: string;
    };

    const patch = await server.app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { displayName: 'After Update', bio: 'Survives restart' },
    });
    expect(patch.statusCode).toBe(200);

    const png = buildMultipart('pic.png', 'image/png', VALID_1X1_PNG);
    const upload = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': `multipart/form-data; boundary=${png.boundary}`,
      },
      payload: png.payload,
    });
    const avatarUrl = upload.json().user.avatarUrl as string;

    // Shut down server completely and start a brand-new instance against same dataDir
    await server.close();
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'dela.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
    });

    // Existing JWT still works because secret persisted, AND profile/avatar survived
    const me = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.displayName).toBe('After Update');
    expect(me.json().user.bio).toBe('Survives restart');
    expect(me.json().user.avatarUrl).toBe(avatarUrl);

    // Refresh token also survived restart
    const refreshed = await server.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);

    // Avatar file still readable
    const assetRes = await server.app.inject({
      method: 'GET',
      url: avatarUrl,
      headers: { authorization: `Bearer ${refreshed.json().tokens.accessToken}` },
    });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.rawPayload.equals(VALID_1X1_PNG)).toBe(true);
  });

  it('enforces rate limiting on auth endpoints', async () => {
    await server.close();
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'dela.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      authRateLimitMax: 3,
      authRateLimitWindowMs: 60_000,
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'nobody', password: 'wrong' },
      });
      expect(res.statusCode).toBe(401);
    }

    const blocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'nobody', password: 'wrong' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeTruthy();
  });
});
