import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltDelaServer } from '../src/app.js';
import {
  isOriginAllowed,
  loadConfig,
  parseAllowedLanOriginPorts,
  parseExplicitCorsOrigins,
} from '../src/config.js';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f13-'));
  tempDirs.push(dir);
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
    ...overrides,
  });
  servers.push(server);
  return server;
}

describe('F-13 — HTTP Security Headers (HSTS, API-CSP) & DELA_ALLOW_LAN_ORIGINS Hardening', () => {
  it('emits strict API-CSP on all responses and emits HSTS strictly on verified HTTPS requests (never spoofed HTTP)', async () => {
    const server = await createIsolatedServer({ trustProxy: 'loopback' });

    // 1. Plain local HTTP request -> API-CSP present, NO HSTS header (avoids breaking local HTTP dev)
    const plainHttp = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
    });
    expect(plainHttp.statusCode).toBe(200);
    expect(plainHttp.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(plainHttp.headers['x-content-type-options']).toBe('nosniff');
    expect(plainHttp.headers['x-frame-options']).toBe('DENY');
    expect(plainHttp.headers['referrer-policy']).toBe('no-referrer');
    expect(plainHttp.headers['strict-transport-security']).toBeUndefined();

    // 2. Spoofed X-Forwarded-Proto: https from untrusted remote IP -> NO HSTS!
    const spoofedHttps = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '198.51.100.77',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(spoofedHttps.statusCode).toBe(200);
    expect(spoofedHttps.headers['strict-transport-security']).toBeUndefined();

    // 3. Verified HTTPS via trusted local proxy (e.g. Cloudflare Tunnel on 127.0.0.1) -> HSTS emitted!
    const verifiedHttps = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.44',
      },
    });
    expect(verifiedHttps.statusCode).toBe(200);
    expect(verifiedHttps.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains',
    );
    expect(verifiedHttps.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );

    // 4. Auth endpoints also set Cache-Control: no-store
    const reg = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-proto': 'https' },
      payload: {
        username: 'f13_header_user',
        email: 'f13@dela.test',
        password: 'strongpassword123',
        displayName: 'Header User',
      },
    });
    expect(reg.statusCode).toBe(201);
    expect(reg.headers['cache-control']).toBe('no-store');
    expect(reg.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });

  it('defaults DELA_ALLOW_LAN_ORIGINS to false in production, locks LAN origins to allowed frontend ports, and rejects arbitrary/malformed origins', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-f13-cfg-'));
    tempDirs.push(tmpDir);

    // 1. Production config: allowPrivateLanOrigins defaults to false, dev localhost ports excluded, Tauri origins kept
    const prodCfg = loadConfig({
      dataDir: tmpDir,
      isProduction: true,
    });
    expect(prodCfg.allowPrivateLanOrigins).toBe(false);
    expect(isOriginAllowed('https://tauri.localhost', prodCfg)).toBe(true);
    expect(isOriginAllowed('http://tauri.localhost', prodCfg)).toBe(true);
    expect(isOriginAllowed('tauri://localhost', prodCfg)).toBe(true);
    expect(isOriginAllowed('http://192.168.3.2:5173', prodCfg)).toBe(false);
    expect(isOriginAllowed('http://localhost:5173', prodCfg)).toBe(false);
    expect(isOriginAllowed('https://evil.example', prodCfg)).toBe(false);

    // 2. Dev config: LAN origins allowed ONLY on canonical RFC1918/localhost + allowed frontend ports (5173, 4173, 1420)
    const devCfg = loadConfig({
      dataDir: tmpDir,
      isProduction: false,
    });
    expect(devCfg.allowPrivateLanOrigins).toBe(true);
    expect(isOriginAllowed('http://192.168.3.2:5173', devCfg)).toBe(true);
    expect(isOriginAllowed('http://10.0.0.5:4173', devCfg)).toBe(true);
    expect(isOriginAllowed('http://172.16.1.9:1420', devCfg)).toBe(true);

    // Arbitrary LAN/localhost ports (e.g. router admin :80, random local service :8080 / :9999) MUST be rejected!
    expect(isOriginAllowed('http://192.168.1.1', devCfg)).toBe(false);
    expect(isOriginAllowed('http://192.168.1.1:80', devCfg)).toBe(false);
    expect(isOriginAllowed('http://192.168.3.2:8080', devCfg)).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1:9999', devCfg)).toBe(false);
    expect(isOriginAllowed('http://localhost:3000', devCfg)).toBe(false);

    // Malformed origins (userinfo, paths, trailing slash, 'null', non-HTTP schemes, public IPs) MUST be rejected!
    expect(isOriginAllowed('http://user:pass@192.168.3.2:5173', devCfg)).toBe(false);
    expect(isOriginAllowed('http://192.168.3.2:5173/evil', devCfg)).toBe(false);
    expect(isOriginAllowed('http://192.168.3.2:5173/', devCfg)).toBe(false);
    expect(isOriginAllowed('null', devCfg)).toBe(false);
    expect(isOriginAllowed('file://localhost', devCfg)).toBe(false);
    expect(isOriginAllowed('http://8.8.8.8:5173', devCfg)).toBe(false);
    expect(isOriginAllowed('https://192.168.3.2.evil.com:5173', devCfg)).toBe(false);

    // 3. Explicit CORS and LAN port parsers reject wildcards & invalid entries
    expect(() => parseExplicitCorsOrigins(['*'])).toThrow(/unsafe/i);
    expect(() => parseExplicitCorsOrigins(['null'])).toThrow(/unsafe/i);
    expect(() => parseExplicitCorsOrigins(['https://dela.example.com/path'])).toThrow();
    expect(() => parseExplicitCorsOrigins(['https://user:pw@dela.example.com'])).toThrow();
    expect(parseExplicitCorsOrigins(['https://dela.example.com'])).toEqual([
      'https://dela.example.com',
    ]);

    expect(() => parseAllowedLanOriginPorts('abc')).toThrow();
    expect(() => parseAllowedLanOriginPorts('70000')).toThrow();
    expect(parseAllowedLanOriginPorts('5173, 4443')).toEqual([5173, 4443]);
  });

  it('enforces production CORS isolation over live HTTP (rejects LAN and localhost dev origins in production)', async () => {
    const server = await createIsolatedServer({
      isProduction: true,
      corsOrigins: ['https://tauri.localhost', 'https://dela.example.com'],
    });

    const allowedTauri = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://tauri.localhost' },
    });
    expect(allowedTauri.headers['access-control-allow-origin']).toBe(
      'https://tauri.localhost',
    );

    const allowedProdWeb = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://dela.example.com' },
    });
    expect(allowedProdWeb.headers['access-control-allow-origin']).toBe(
      'https://dela.example.com',
    );

    const blockedLan = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'http://192.168.3.2:5173' },
    });
    expect(blockedLan.headers['access-control-allow-origin']).toBeUndefined();

    const blockedDevLocalhost = await server.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(blockedDevLocalhost.headers['access-control-allow-origin']).toBeUndefined();
  });
});
