import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import { isOriginAllowed, isPrivateLanIpv4, loadConfig } from '../src/config.js';

describe('Pane Server — Safe LAN Binding, CORS & WebSocket Origins', () => {
  let tmpDir: string;
  let server: BuiltPaneServer;
  let port: number;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-lan-test-'));
    server = await buildApp({
      host: '0.0.0.0',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'pane.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      authRateLimitMax: 200,
    });
    await server.app.listen({ host: '0.0.0.0', port: 0 });
    const addr = server.app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed resolving ephemeral port');
    }
    port = addr.port;
  });

  afterAll(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults server host to 0.0.0.0 and validates private RFC 1918 IPv4 addresses strictly', () => {
    const cfg = loadConfig({ dataDir: tmpDir });
    expect(cfg.host).toBe('0.0.0.0');
    expect(cfg.allowPrivateLanOrigins).toBe(true);

    // Valid private RFC 1918 LAN IPv4 addresses
    expect(isPrivateLanIpv4('10.0.0.1')).toBe(true);
    expect(isPrivateLanIpv4('172.16.0.5')).toBe(true);
    expect(isPrivateLanIpv4('172.31.255.254')).toBe(true);
    expect(isPrivateLanIpv4('192.168.3.2')).toBe(true);

    // Public IPs and invalid addresses must be rejected
    expect(isPrivateLanIpv4('8.8.8.8')).toBe(false);
    expect(isPrivateLanIpv4('172.15.0.1')).toBe(false);
    expect(isPrivateLanIpv4('172.32.0.1')).toBe(false);
    expect(isPrivateLanIpv4('192.169.1.1')).toBe(false);
    expect(isPrivateLanIpv4('192.168.01.2')).toBe(false);
    expect(isPrivateLanIpv4('192.168.1.999')).toBe(false);
    expect(isPrivateLanIpv4('evil.example.com')).toBe(false);

    // Origin policy allows private LAN & Tauri, rejects public internet
    expect(isOriginAllowed('http://192.168.3.2:5173', cfg)).toBe(true);
    expect(isOriginAllowed('http://10.0.0.42:4173', cfg)).toBe(true);
    expect(isOriginAllowed('http://tauri.localhost', cfg)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:5173', cfg)).toBe(true);
    expect(isOriginAllowed('https://evil.example', cfg)).toBe(false);
    expect(isOriginAllowed('http://8.8.8.8:5173', cfg)).toBe(false);
    expect(isOriginAllowed('null', cfg)).toBe(false);
  });

  it('enforces safe LAN CORS headers over live HTTP and preserves localhost access', async () => {
    // Private LAN origin allowed
    const lanRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'http://192.168.3.2:5173' },
    });
    expect(lanRes.status).toBe(200);
    expect(lanRes.headers.get('access-control-allow-origin')).toBe(
      'http://192.168.3.2:5173',
    );

    // Tauri desktop origin allowed
    const tauriRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'http://tauri.localhost' },
    });
    expect(tauriRes.status).toBe(200);
    expect(tauriRes.headers.get('access-control-allow-origin')).toBe(
      'http://tauri.localhost',
    );

    // Public internet origin blocked
    const evilRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(evilRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allows authenticated LAN & Tauri WebSockets while rejecting public-origin and unauthenticated upgrades', async () => {
    const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://192.168.3.2:5173',
      },
      body: JSON.stringify({
        username: 'lan_user_a',
        email: 'lan_a@pane.local',
        displayName: 'LAN Alice',
        password: 'strongpassword123',
      }),
    });
    expect(reg.status).toBe(201);
    const { tokens } = (await reg.json()) as { tokens: { accessToken: string } };

    // 1. Authenticated LAN origin connects cleanly (via one-time WS ticket)
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.accessToken}`,
        Origin: 'http://192.168.3.2:5173',
      },
      body: JSON.stringify({}),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`,
        { headers: { Origin: 'http://192.168.3.2:5173' } },
      );
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type: string };
        if (msg.type === 'connected') {
          ws.close();
          resolve();
        }
      });
      ws.on('error', reject);
    });

    // 2. Public internet origin is rejected with 403 even with valid Authorization Bearer JWT
    const evilStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          Origin: 'https://evil.example',
        },
      });
      ws.on('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('Expected public-origin WS to be rejected'));
      });
      ws.on('error', () => {});
    });
    expect(evilStatus).toBe(403);

    // 3. Unauthenticated LAN origin is still rejected with 401
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: 'http://192.168.3.2:5173' },
      });
      ws.on('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('Expected unauthenticated WS to be rejected'));
      });
      ws.on('error', () => {});
    });
    expect(unauthStatus).toBe(401);
  });
});
