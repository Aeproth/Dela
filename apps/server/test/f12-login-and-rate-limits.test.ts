import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import {
  CURRENT_SCRYPT_N,
  needsPasswordRehash,
  verifyDummyPassword,
  verifyPassword,
} from '../src/security/password.js';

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

async function createIsolatedServer(
  overrides: Parameters<typeof buildApp>[0] = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f12-'));
  tempDirs.push(dir);
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    ...overrides,
  });
  servers.push(server);
  return server;
}

function makeLegacyScrypt16384Hash(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(
      password,
      salt,
      64,
      { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (err, derived) => {
        if (err) reject(err);
        else resolve(`scrypt$16384$8$1$${salt.toString('hex')}$${derived.toString('hex')}`);
      },
    );
  });
}

describe('F-12 — Scrypt N=32768, Dummy-Hash Timing Protection, Anti-Lockout Rate Limits & Search/Invite Hardening', () => {
  it('hashes new passwords with scrypt N=32768, transparently upgrades legacy N=16384 hashes on login, and runs dummy scrypt for unknown users', async () => {
    expect(CURRENT_SCRYPT_N).toBe(32768);
    const server = await createIsolatedServer({ authRateLimitMax: 200 });

    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'f12_scrypt_user',
        email: 'f12_scrypt@dela.test',
        password: 'strongpassword123',
        displayName: 'Scrypt User',
      },
    });
    expect(reg.statusCode).toBe(201);
    const userId = (reg.json() as { user: { id: string } }).user.id;

    // 1. Newly registered password uses scrypt N=32768
    const storedRow = server.db.sqlite
      .prepare('SELECT password_hash FROM users WHERE id = ?')
      .get(userId) as { password_hash: string };
    expect(storedRow.password_hash.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(needsPasswordRehash(storedRow.password_hash)).toBe(false);
    expect(await verifyPassword('strongpassword123', storedRow.password_hash)).toBe(true);

    // 2. Replace stored hash with legacy N=16384 hash -> login STILL works AND auto-upgrades to N=32768!
    const legacyHash = await makeLegacyScrypt16384Hash('strongpassword123');
    expect(needsPasswordRehash(legacyHash)).toBe(true);
    server.db.sqlite
      .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(legacyHash, userId);

    const legacyLogin = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'f12_scrypt_user', password: 'strongpassword123' },
    });
    expect(legacyLogin.statusCode).toBe(200);

    const upgradedRow = server.db.sqlite
      .prepare('SELECT password_hash FROM users WHERE id = ?')
      .get(userId) as { password_hash: string };
    expect(upgradedRow.password_hash.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(needsPasswordRehash(upgradedRow.password_hash)).toBe(false);

    // 3. Unknown user login runs full dummy scrypt N=32768 (does NOT fast-fail in <5ms)
    expect(await verifyDummyPassword('any-password')).toBe(false);

    const tKnownStart = performance.now();
    const knownWrong = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'f12_scrypt_user', password: 'wrongpassword999' },
    });
    const knownElapsedMs = performance.now() - tKnownStart;
    expect(knownWrong.statusCode).toBe(401);

    const tUnknownStart = performance.now();
    const unknownWrong = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'does_not_exist_999', password: 'wrongpassword999' },
    });
    const unknownElapsedMs = performance.now() - tUnknownStart;
    expect(unknownWrong.statusCode).toBe(401);

    // Both paths performed real N=32768 scrypt work (unknown must take at least 25% of known cost, never ~0-1ms)
    expect(unknownElapsedMs).toBeGreaterThanOrEqual(Math.min(10, knownElapsedMs * 0.25));
  });

  it('throttles per-(IP, account) brute-force and distributed botnets WITHOUT locking out the legitimate account owner', async () => {
    const server = await createIsolatedServer({
      trustProxy: 'loopback',
      authRateLimitMax: 100,
      loginIpAccountMax: 3,
      loginIpAccountWindowMs: 60_000,
      loginAccountDistributedThreshold: 4,
      loginAccountDistributedWindowMs: 60_000,
      loginAccountDistributedPaceMs: 1_500,
    });

    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
      payload: {
        username: 'f12_victim',
        email: 'f12_victim@dela.test',
        password: 'correct-horse-battery',
        displayName: 'Legit Owner',
      },
    });
    expect(reg.statusCode).toBe(201);

    // 1. Single-IP attacker fails 3 times against f12_victim -> 4th attempt is blocked (429)
    for (let i = 0; i < 3; i += 1) {
      const fail = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.50' },
        payload: { identifier: 'f12_victim', password: `wrong-guess-${i}` },
      });
      expect(fail.statusCode).toBe(401);
    }

    const attackerBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      payload: { identifier: 'f12_victim', password: 'wrong-guess-4' },
    });
    expect(attackerBlocked.statusCode).toBe(429);
    expect(Number(attackerBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Legitimate owner on a DIFFERENT IP is 100% unaffected and logs in immediately!
    const legitLogin1 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
      payload: { identifier: 'f12_victim', password: 'correct-horse-battery' },
    });
    expect(legitLogin1.statusCode).toBe(200);

    // 2. Distributed botnet from multiple IPs pushes distributed failures past threshold (4)
    const botIps = ['203.0.113.61', '203.0.113.62'];
    for (const botIp of botIps) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': botIp },
        payload: { identifier: 'f12_victim', password: 'botnet-wrong-password' },
      });
      // First bot IP triggers 4th total failure (401); second bot IP runs under distributed shield (401 or 429 paced)
      expect([401, 429]).toContain(res.statusCode);
    }

    // Bot IP that ALREADY failed once (203.0.113.61) is IMMEDIATELY blocked (429) on its 2nd try under shield!
    const botRetry = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.61' },
      payload: { identifier: 'f12_victim', password: 'botnet-second-try' },
    });
    expect(botRetry.statusCode).toBe(429);

    // Legitimate owner on clean IP (0 prior failures) waits past the brief pace window (1.5s)
    // and STILL logs in cleanly with 200 OK — never locked out by the botnet!
    await new Promise((r) => setTimeout(r, 1_600));
    const legitLoginUnderAttack = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
      payload: { identifier: 'f12_victim', password: 'correct-horse-battery' },
    });
    expect(legitLoginUnderAttack.statusCode).toBe(200);
  });

  it('hardens user search against SQL LIKE wildcards/scraping and rate-limits invite creation & redemption with 48-bit codes', async () => {
    const server = await createIsolatedServer({
      authRateLimitMax: 200,
      userSearchRateLimitMax: 4,
      userSearchRateLimitWindowMs: 60_000,
      inviteCreateRateLimitMax: 2,
      inviteCreateRateLimitWindowMs: 60_000,
      inviteRedeemRateLimitMax: 3,
      inviteRedeemRateLimitWindowMs: 60_000,
    });

    const alice = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'f12_search_alice',
          email: 'f12_sa@dela.test',
          password: 'strongpassword123',
          displayName: 'Alice Searchable',
        },
      })
    ).json() as { user: { id: string }; tokens: { accessToken: string } };

    const bob = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'f12_search_bob',
          email: 'f12_sb@dela.test',
          password: 'strongpassword123',
          displayName: 'Bob Searchable',
        },
      })
    ).json() as { user: { id: string }; tokens: { accessToken: string } };

    const aliceAuth = { authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { authorization: `Bearer ${bob.tokens.accessToken}` };

    // 1. SQL LIKE wildcard injection ('%%' / '__') and single-char queries ('b') return empty []
    const wildcardPct = await server.app.inject({
      method: 'GET',
      url: '/api/users/search?q=%25%25',
      headers: aliceAuth,
    });
    expect(wildcardPct.statusCode).toBe(200);
    expect((wildcardPct.json() as { users: unknown[] }).users).toHaveLength(0);

    const wildcardUnderscore = await server.app.inject({
      method: 'GET',
      url: '/api/users/search?q=__',
      headers: aliceAuth,
    });
    expect(wildcardUnderscore.statusCode).toBe(200);
    expect((wildcardUnderscore.json() as { users: unknown[] }).users).toHaveLength(0);

    const singleChar = await server.app.inject({
      method: 'GET',
      url: '/api/users/search?q=f',
      headers: aliceAuth,
    });
    expect(singleChar.statusCode).toBe(200);
    expect((singleChar.json() as { users: unknown[] }).users).toHaveLength(0);

    // Valid 2+ char search succeeds
    const validSearch = await server.app.inject({
      method: 'GET',
      url: '/api/users/search?q=bob',
      headers: aliceAuth,
    });
    expect(validSearch.statusCode).toBe(200);
    expect((validSearch.json() as { users: Array<{ username: string }> }).users[0]?.username).toBe(
      'f12_search_bob',
    );

    // 5th search hits user search rate limit -> 429 with Retry-After
    const searchBlocked = await server.app.inject({
      method: 'GET',
      url: '/api/users/search?q=bob',
      headers: aliceAuth,
    });
    expect(searchBlocked.statusCode).toBe(429);
    expect(Number(searchBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // 2. Invite creation uses 48-bit (12 hex char) entropy AND enforces rate limit
    const inv1 = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites',
      headers: aliceAuth,
      payload: { maxUses: 5, expiresInHours: 24 },
    });
    expect(inv1.statusCode).toBe(201);
    const code1 = (inv1.json() as { invite: { code: string } }).invite.code;
    expect(code1).toMatch(/^DELA-[0-9A-F]{12}$/);

    const inv2 = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites',
      headers: aliceAuth,
      payload: {},
    });
    expect(inv2.statusCode).toBe(201);

    const inv3Blocked = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites',
      headers: aliceAuth,
      payload: {},
    });
    expect(inv3Blocked.statusCode).toBe(429);
    expect(Number(inv3Blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // 3. Invite redemption rate limit blocks brute-force guessing
    for (let i = 0; i < 3; i += 1) {
      const badRedeem = await server.app.inject({
        method: 'POST',
        url: '/api/friends/invites/redeem',
        headers: bobAuth,
        payload: { code: `DELA-00000000000${i}` },
      });
      expect(badRedeem.statusCode).toBe(404);
    }

    const redeemBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/friends/invites/redeem',
      headers: bobAuth,
      payload: { code: code1 },
    });
    expect(redeemBlocked.statusCode).toBe(429);
    expect(Number(redeemBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
