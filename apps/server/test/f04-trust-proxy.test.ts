import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { WsServerMessage } from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import { parseTrustedProxyList } from '../src/security/trust-proxy.js';

describe('F-04 — Strict trustProxy Restriction (Anti-Spoofing, Cloudflare Tunnel, LAN & WSS)', () => {
  const servers: BuiltDelaServer[] = [];
  const tempDirs: string[] = [];

  async function createTestServer(
    overrides: Parameters<typeof buildApp>[0] = {},
  ): Promise<BuiltDelaServer> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f04-'));
    tempDirs.push(dir);
    const server = await buildApp({
      dataDir: dir,
      dbPath: path.join(dir, 'dela.db'),
      uploadsDir: path.join(dir, 'uploads'),
      authRateLimitMax: 3,
      authRateLimitWindowMs: 60_000,
      ...overrides,
    });
    servers.push(server);
    return server;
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

  it('disables proxy trust by default and prevents X-Forwarded-For spoofing on direct connections even from 127.0.0.1', async () => {
    const server = await createTestServer({ trustProxy: false });
    expect(server.config.trustedProxies).toEqual([]);
    expect(server.config.trustProxy).toBe(false);

    // Direct client rotating fake X-Forwarded-For headers hits rate limit after 3 attempts
    for (let i = 1; i <= 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: {
          'x-forwarded-for': `198.51.100.${i}`,
          'cf-connecting-ip': `198.51.100.${i}`,
        },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(res.statusCode).toBe(401);
    }

    const blocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': '203.0.113.250',
        'cf-connecting-ip': '203.0.113.250',
      },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('blocks spoofed X-Forwarded-For from direct LAN and external connections even when trustProxy=true (loopback-only)', async () => {
    const server = await createTestServer({ trustProxy: true });
    expect(server.config.trustedProxies).toEqual(['127.0.0.1', '::1']);
    expect(server.config.trustProxyHops).toBe(1);

    // 1. Direct LAN client (192.168.3.88 and dual-stack ::ffff:192.168.3.88) spoofing X-Forwarded-For
    const lanRemotes = ['192.168.3.88', '::ffff:192.168.3.88', '192.168.3.88'];
    for (let i = 0; i < 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: lanRemotes[i]!,
        headers: {
          'x-forwarded-for': `10.10.10.${i + 1}`,
          'cf-connecting-ip': `10.10.10.${i + 1}`,
        },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(res.statusCode).toBe(401);
    }

    const lanBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '192.168.3.88',
      headers: {
        'x-forwarded-for': '203.0.113.77',
        'cf-connecting-ip': '203.0.113.77',
      },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(lanBlocked.statusCode).toBe(429);
    expect(Number(lanBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // 2. Direct external attacker (198.51.100.77) spoofing X-Forwarded-For directly to port 4000
    for (let i = 1; i <= 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '198.51.100.77',
        headers: {
          'x-forwarded-for': `198.51.100.${i}`,
        },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(res.statusCode).toBe(401);
    }

    const extBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.77',
      headers: {
        'x-forwarded-for': '203.0.113.99',
      },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(extBlocked.statusCode).toBe(429);

    // 3. Another legitimate LAN client (192.168.3.99) is unaffected and works directly without proxy
    const otherLan = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      remoteAddress: '192.168.3.99',
      headers: { origin: 'http://192.168.3.99:5173' },
      payload: {
        username: 'lanuser',
        email: 'lan@dela.test',
        password: 'super-strong-password-123',
        displayName: 'LAN User',
      },
    });
    expect(otherLan.statusCode).toBe(201);
    expect(otherLan.headers['access-control-allow-origin']).toBe(
      'http://192.168.3.99:5173',
    );
  });

  it('trusts single-hop local Cloudflare Tunnel proxy (127.0.0.1 / ::1) while defeating attacker-prepended X-Forwarded-For spoofing', async () => {
    const server = await createTestServer({ trustProxy: 'loopback' });

    // Attacker behind Cloudflare (real IP 203.0.113.10) prepends rotating fake IPs in X-Forwarded-For.
    // Cloudflare appends real IP at the rightmost position: "<spoofed>, 203.0.113.10".
    const proxyPeers = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
    for (let i = 0; i < 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: proxyPeers[i]!,
        headers: {
          'x-forwarded-for': `1.2.3.${i + 1}, 127.0.0.1, 203.0.113.10`,
          'cf-connecting-ip': '203.0.113.10',
          'x-forwarded-proto': 'https',
          'cf-ray': `8f0000000000000${i}-ARN`,
        },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(res.statusCode).toBe(401);
    }

    // 4th attempt with another forged leftmost X-Forwarded-For STILL maps to 203.0.113.10 -> 429!
    const cfAttackerBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': '9.9.9.9, 203.0.113.10',
        'cf-connecting-ip': '203.0.113.10',
        'x-forwarded-proto': 'https',
      },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(cfAttackerBlocked.statusCode).toBe(429);
    expect(Number(cfAttackerBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Legitimate second user through the SAME Cloudflare Tunnel (203.0.113.20) is NOT rate-limited!
    const cfUser2 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': '203.0.113.20',
        'cf-connecting-ip': '203.0.113.20',
        'x-forwarded-proto': 'https',
        'cf-ray': '8f00000000000099-ARN',
      },
      payload: {
        username: 'cfuser',
        email: 'cfuser@dela.test',
        password: 'super-strong-password-123',
        displayName: 'Cloudflare User',
      },
    });
    expect(cfUser2.statusCode).toBe(201);

    // Malformed non-IP X-Forwarded-For values fall back safely to peer IP instead of bypassing rate limit
    for (let i = 0; i < 3; i += 1) {
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: {
          'x-forwarded-for': `garbage-not-ip-${i}`,
        },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(res.statusCode).toBe(401);
    }
    const garbageBlocked = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': 'another-invalid-token',
      },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(garbageBlocked.statusCode).toBe(429);
  });

  it('preserves WebSocket/WSS upgrades through Cloudflare Tunnel and LAN while enforcing Origin and F-01 revocation', async () => {
    const server = await createTestServer({
      trustProxy: true,
      authRateLimitMax: 50,
    });
    const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = address.replace(/^http/, 'ws');

    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': '203.0.113.55',
        'x-forwarded-proto': 'https',
      },
      payload: {
        username: 'wsuser',
        email: 'wsuser@dela.test',
        password: 'super-strong-password-123',
        displayName: 'WS User',
      },
    });
    expect(reg.statusCode).toBe(201);
    const { accessToken, refreshToken } = reg.json().tokens as {
      accessToken: string;
      refreshToken: string;
    };

    // 1. Proxied Cloudflare Tunnel WSS upgrade (arriving on loopback with Cloudflare headers + Tauri origin)
    const ws = new WebSocket(`${wsBase}/ws`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        origin: 'http://tauri.localhost',
        'x-forwarded-for': '203.0.113.55',
        'cf-connecting-ip': '203.0.113.55',
        'x-forwarded-proto': 'https',
        'cf-ray': '8f1234567890abcd-ARN',
      },
    });

    const connectedMsg = await new Promise<WsServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
        if (msg.type === 'connected') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(connectedMsg.type).toBe('connected');

    // Ping/pong works cleanly over tunnelled WS
    const pongMsg = await new Promise<WsServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS pong timeout')), 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
        if (msg.type === 'pong') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      ws.send(JSON.stringify({ type: 'ping' }));
    });
    expect(pongMsg.type).toBe('pong');

    // 2. Disallowed external Origin on WS upgrade is still rejected with 403
    const evilStatus = await new Promise<number>((resolve, reject) => {
      const evilWs = new WebSocket(
        `${wsBase}/ws`,
        {
          headers: {
            authorization: `Bearer ${accessToken}`,
            origin: 'https://evil-attacker.example',
          },
        },
      );
      evilWs.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      evilWs.once('open', () => {
        evilWs.close();
        reject(new Error('Expected 403 for disallowed origin'));
      });
      evilWs.once('error', () => {});
    });
    expect(evilStatus).toBe(403);

    // 3. F-01 immediate revocation still closes the proxied WS with 4001 on logout
    const closeCodePromise = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    const logoutRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      remoteAddress: '127.0.0.1',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-forwarded-for': '203.0.113.55',
        'x-forwarded-proto': 'https',
      },
      payload: { refreshToken, allDevices: false },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(await closeCodePromise).toBe(4001);
  });

  it('supports explicit CIDR proxy allowlists and rejects unsafe wildcard proxy configurations', async () => {
    // Rejects wildcards and /0 CIDRs
    expect(() => parseTrustedProxyList('*')).toThrow(/not allowed/i);
    expect(() => parseTrustedProxyList('all')).toThrow(/not allowed/i);
    expect(() => parseTrustedProxyList('0.0.0.0/0')).toThrow(/unsafe|out-of-range/i);
    expect(() => parseTrustedProxyList('::/0')).toThrow(/unsafe|out-of-range/i);
    expect(() => parseTrustedProxyList('not-an-ip')).toThrow(/invalid/i);

    // Supports explicit Docker/reverse-proxy CIDR + loopback
    const server = await createTestServer({
      trustProxy: 'loopback,172.18.0.0/16',
      authRateLimitMax: 2,
    });
    expect(server.config.trustedProxies).toEqual([
      '127.0.0.1',
      '::1',
      '172.18.0.0/16',
    ]);

    // Proxy inside 172.18.0.0/16 IS trusted for X-Forwarded-For (two clients isolated)
    for (let i = 0; i < 2; i += 1) {
      const r = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '172.18.0.5',
        headers: { 'x-forwarded-for': '203.0.113.101' },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(r.statusCode).toBe(401);
    }
    const blocked101 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '172.18.0.5',
      headers: { 'x-forwarded-for': '203.0.113.101' },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(blocked101.statusCode).toBe(429);

    const allowed102 = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '172.18.0.5',
      headers: { 'x-forwarded-for': '203.0.113.102' },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(allowed102.statusCode).toBe(401); // Not 429!

    // Untrusted peer 172.19.0.5 OUTSIDE CIDR cannot spoof X-Forwarded-For
    for (let i = 1; i <= 2; i += 1) {
      const r = await server.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '172.19.0.5',
        headers: { 'x-forwarded-for': `203.0.113.${200 + i}` },
        payload: { identifier: 'nobody', password: 'wrongpassword' },
      });
      expect(r.statusCode).toBe(401);
    }
    const blockedUntrusted = await server.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '172.19.0.5',
      headers: { 'x-forwarded-for': '203.0.113.240' },
      payload: { identifier: 'nobody', password: 'wrongpassword' },
    });
    expect(blockedUntrusted.statusCode).toBe(429);
  });
});
