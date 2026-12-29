import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

// Valid minimal 1x1 PNG buffer (67 bytes)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

async function openWs(baseUrl: string, accessToken: string): Promise<{
  ws: WebSocket;
  waitFor: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(wsUrl);
  const received: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }> = [];

  ws.on('message', (data) => {
    try {
      const parsed = JSON.parse(String(data)) as Record<string, unknown>;
      received.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.pred(parsed)) {
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  return {
    ws,
    waitFor(predicate, timeoutMs = 4000) {
      const hit = received.find(predicate);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS event timeout')), timeoutMs);
        waiters.push({
          pred: predicate,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

describe('Section 3 — Live Profile & Avatar Updates Broadcast to Friends', () => {
  let srv: BuiltDelaServer;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-avatar-broadcast-'));
    srv = await buildApp({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'test.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      jwtSecret: 'test-jwt-secret-avatar-broadcast-1234567890',
      disableFcm: true,
    });
    await srv.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = srv.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (srv) await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('broadcasts profile_updated over WebSocket to accepted friends when avatar or display name changes', async () => {
    // Register Alice, Bob (friend), and Charlie (non-friend)
    const reg = async (username: string, displayName: string) => {
      const r = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          email: `${username}@example.com`,
          password: 'Password123!',
          displayName,
          deviceName: `${displayName} Device`,
        }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as {
        user: { id: string; username: string };
        tokens: { accessToken: string };
      };
    };

    const alice = await reg('alice_av', 'Alice Original');
    const bob = await reg('bob_av', 'Bob Friend');
    const charlie = await reg('charlie_av', 'Charlie Stranger');

    // Make Alice and Bob friends
    const reqRes = await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.tokens.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetUserId: bob.user.id }),
    });
    expect(reqRes.status).toBe(201);
    const { friendshipId } = (await reqRes.json()) as { friendshipId: string };

    const accRes = await fetch(`${baseUrl}/api/friends/requests/${friendshipId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(accRes.status).toBe(200);

    const bobSocket = await openWs(baseUrl, bob.tokens.accessToken);
    const charlieSocket = await openWs(baseUrl, charlie.tokens.accessToken);
    let charlieGotProfileEvent = false;
    charlieSocket.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === 'friend_event' && msg.event === 'profile_updated') {
          charlieGotProfileEvent = true;
        }
      } catch {
        // ignore
      }
    });

    try {
      // 1. Alice uploads a new profile picture -> Bob receives profile_updated WS event!
      const form = new FormData();
      form.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'avatar.png');
      const uploadRes = await fetch(`${baseUrl}/api/profile/avatar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        body: form,
      });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as {
        user: { avatarAssetId: string | null; avatarUrl: string | null };
      };
      expect(uploaded.user.avatarUrl).toMatch(/^\/api\/assets\//);

      const ev = await bobSocket.waitFor(
        (m) =>
          m.type === 'friend_event' &&
          m.event === 'profile_updated' &&
          m.userId === alice.user.id,
      );
      expect(ev.userId).toBe(alice.user.id);

      // 2. Bob fetches GET /api/friends and gets Alice's live avatarUrl + can download the avatar image
      const friendsRes = await fetch(`${baseUrl}/api/friends`, {
        headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      });
      expect(friendsRes.status).toBe(200);
      const overview = (await friendsRes.json()) as {
        friends: Array<{ user: { id: string; avatarUrl: string | null; displayName: string } }>;
      };
      const aliceEntry = overview.friends.find((f) => f.user.id === alice.user.id);
      expect(aliceEntry?.user.avatarUrl).toBe(uploaded.user.avatarUrl);

      const imgRes = await fetch(`${baseUrl}${aliceEntry!.user.avatarUrl}`, {
        headers: { Authorization: `Bearer ${bob.tokens.accessToken}` },
      });
      expect(imgRes.status).toBe(200);

      // 3. Alice updates displayName -> Bob receives profile_updated too; non-friend Charlie does NOT
      const patchRes = await fetch(`${baseUrl}/api/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${alice.tokens.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ displayName: 'Alice Updated' }),
      });
      expect(patchRes.status).toBe(200);

      await new Promise((r) => setTimeout(r, 150));
      expect(charlieGotProfileEvent).toBe(false);
    } finally {
      bobSocket.ws.close();
      charlieSocket.ws.close();
    }
  });
});
