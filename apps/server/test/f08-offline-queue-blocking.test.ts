import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import { DeviceRepository } from '../src/repositories/device-repository.js';
import { StickyNoteRepository } from '../src/repositories/sticky-note-repository.js';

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

async function createServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f08-'));
  tempDirs.push(dir);
  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: path.join(dir, 'pane.db'),
    uploadsDir: path.join(dir, 'uploads'),
    authRateLimitMax: 200,
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port };
}

async function registerUser(
  server: BuiltPaneServer,
  username: string,
  displayName: string,
) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@pane.test`,
      password: 'strongpassword123',
      displayName,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string; displayName: string };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function makeFriends(
  server: BuiltPaneServer,
  tokenA: string,
  userIdB: string,
  tokenB: string,
) {
  const reqRes = await server.app.inject({
    method: 'POST',
    url: '/api/friends/requests',
    headers: { Authorization: `Bearer ${tokenA}` },
    payload: { targetUserId: userIdB },
  });
  expect(reqRes.statusCode).toBe(201);
  const { friendshipId } = reqRes.json() as { friendshipId: string };
  const accRes = await server.app.inject({
    method: 'POST',
    url: `/api/friends/requests/${friendshipId}/accept`,
    headers: { Authorization: `Bearer ${tokenB}` },
  });
  expect(accRes.statusCode).toBe(200);
}

function connectWs(port: number, token: string): Promise<{
  ws: WebSocket;
  inbox: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const inbox: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      inbox.push(msg);
      if (msg.type === 'connected') {
        resolve({ ws, inbox });
      }
    });
    ws.once('error', reject);
  });
}

describe('F-08 — Offline Sticky Note Queue Block Filtering & Delivery Status Privacy', () => {
  it('never delivers previously offline-queued sticky notes from a blocked sender on WS reconnect, inbox fetch, single-note fetch, or after later unblock', async () => {
    const { server, port } = await createServer();
    const victim = await registerUser(server, 'f08_victim', 'Victim');
    const blockedSender = await registerUser(server, 'f08_blocked', 'Blocked Sender');
    const goodFriend = await registerUser(server, 'f08_good', 'Good Friend');

    await makeFriends(
      server,
      blockedSender.tokens.accessToken,
      victim.user.id,
      victim.tokens.accessToken,
    );
    await makeFriends(
      server,
      goodFriend.tokens.accessToken,
      victim.user.id,
      victim.tokens.accessToken,
    );

    const victimAuth = { Authorization: `Bearer ${victim.tokens.accessToken}` };
    const blockedAuth = { Authorization: `Bearer ${blockedSender.tokens.accessToken}` };
    const goodAuth = { Authorization: `Bearer ${goodFriend.tokens.accessToken}` };

    // Both senders send sticky notes while victim is completely OFFLINE
    const badNoteRes = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: blockedAuth,
      payload: {
        recipientId: victim.user.id,
        noteType: 'text',
        textContent: 'Harassment queued offline',
        colorTheme: 'rose',
        deliveryMode: 'notification',
      },
    });
    expect(badNoteRes.statusCode).toBe(201);
    const badNoteId = (badNoteRes.json() as { note: { id: string } }).note.id;

    const goodNoteRes = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: goodAuth,
      payload: {
        recipientId: victim.user.id,
        noteType: 'text',
        textContent: 'Hello from a real friend!',
        colorTheme: 'mint',
        deliveryMode: 'board',
      },
    });
    expect(goodNoteRes.statusCode).toBe(201);
    const goodNoteId = (goodNoteRes.json() as { note: { id: string } }).note.id;

    // Victim blocks blockedSender BEFORE reconnecting WebSocket
    const blockRes = await server.app.inject({
      method: 'POST',
      url: '/api/users/block',
      headers: victimAuth,
      payload: { userId: blockedSender.user.id },
    });
    expect(blockRes.statusCode).toBe(200);

    // Victim reconnects over WebSocket -> MUST receive ONLY goodFriend's note, NEVER blockedSender's!
    const conn = await connectWs(port, victim.tokens.accessToken);
    await new Promise((r) => setTimeout(r, 150));

    const wsStickyNotes = conn.inbox
      .filter((m) => m.type === 'sticky_note_received')
      .map((m) => m.note as { id: string; textContent: string });

    expect(wsStickyNotes).toHaveLength(1);
    expect(wsStickyNotes[0]?.id).toBe(goodNoteId);
    expect(wsStickyNotes[0]?.textContent).toBe('Hello from a real friend!');
    expect(wsStickyNotes.some((n) => n.id === badNoteId)).toBe(false);

    // Authenticated single-note fetch (used by FCM wakeup) MUST return 404 for blocked note
    const singleBad = await server.app.inject({
      method: 'GET',
      url: `/api/sticky-notes/${badNoteId}`,
      headers: victimAuth,
    });
    expect(singleBad.statusCode).toBe(404);

    // Inbox fetch also contains only goodFriend's note
    const inboxRes = await server.app.inject({
      method: 'GET',
      url: '/api/sticky-notes',
      headers: victimAuth,
    });
    expect(inboxRes.statusCode).toBe(200);
    const { inbox } = inboxRes.json() as { inbox: Array<{ id: string }> };
    expect(inbox.map((n) => n.id)).toEqual([goodNoteId]);

    // Blocked sender's sent list NEVER receives a 'delivered' status leak
    const senderSent = (
      await server.app.inject({
        method: 'GET',
        url: '/api/sticky-notes',
        headers: blockedAuth,
      })
    ).json() as { sent: Array<{ id: string; deliveryStatus: string }> };
    expect(senderSent.sent.some((n) => n.id === badNoteId && n.deliveryStatus === 'delivered')).toBe(
      false,
    );

    conn.ws.close();

    // Even if victim unblocks later, previously blocked undelivered spam does NOT suddenly appear
    await server.app.inject({
      method: 'DELETE',
      url: `/api/users/block/${blockedSender.user.id}`,
      headers: victimAuth,
    });
    const connAfterUnblock = await connectWs(port, victim.tokens.accessToken);
    await new Promise((r) => setTimeout(r, 120));
    const notesAfterUnblock = connAfterUnblock.inbox.filter(
      (m) => m.type === 'sticky_note_received',
    );
    expect(notesAfterUnblock).toHaveLength(0);
    connAfterUnblock.ws.close();
  });

  it('defense-in-depth: filters pre-existing undelivered rows from blocked senders in repository SQL without marking delivered_at, and filters blocked pending-sync rows', async () => {
    const { server } = await createServer();
    const victim = await registerUser(server, 'f08_db_victim', 'Victim DB');
    const blocked = await registerUser(server, 'f08_db_blocked', 'Blocked DB');

    // Simulate a legacy pre-existing DB state where both a block row AND an undelivered sticky note exist
    const now = new Date().toISOString();
    server.db.sqlite
      .prepare('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)')
      .run(victim.user.id, blocked.user.id, now);
    server.db.sqlite
      .prepare(
        `INSERT INTO sticky_notes (
           id, sender_id, recipient_id, pane_id, note_type,
           text_content, drawing_ops_json, preview_asset_id, color_theme,
           delivery_mode, is_read, read_at, delivered_at, expires_at, created_at
         ) VALUES (?, ?, ?, NULL, 'text', 'Legacy queued blocked note', NULL, NULL, 'cream', 'board', 0, NULL, NULL, NULL, ?)`,
      )
      .run('legacy-blocked-note-1', blocked.user.id, victim.user.id, now);

    const stickyRepo = new StickyNoteRepository(server.db);

    // 1. markUndeliveredForRecipient returns [] AND leaves delivered_at = NULL
    expect(stickyRepo.markUndeliveredForRecipient(victim.user.id)).toEqual([]);
    const rowAfterWs = server.db.sqlite
      .prepare('SELECT delivered_at FROM sticky_notes WHERE id = ?')
      .get('legacy-blocked-note-1') as { delivered_at: string | null };
    expect(rowAfterWs.delivered_at).toBeNull();

    // 2. listInbox returns [] AND leaves delivered_at = NULL (zero delivery receipt leak!)
    expect(stickyRepo.listInbox(victim.user.id)).toEqual([]);
    const rowAfterInbox = server.db.sqlite
      .prepare('SELECT delivered_at FROM sticky_notes WHERE id = ?')
      .get('legacy-blocked-note-1') as { delivered_at: string | null };
    expect(rowAfterInbox.delivered_at).toBeNull();

    // 3. findByIdForRecipient returns null AND leaves delivered_at = NULL
    expect(stickyRepo.findByIdForRecipient('legacy-blocked-note-1', victim.user.id)).toBeNull();
    const rowAfterSingle = server.db.sqlite
      .prepare('SELECT delivered_at FROM sticky_notes WHERE id = ?')
      .get('legacy-blocked-note-1') as { delivered_at: string | null };
    expect(rowAfterSingle.delivered_at).toBeNull();

    // 4. DeviceRepository.listPendingSyncForDevice also filters blocked pairs at SQL level
    const deviceRepo = new DeviceRepository(server.db);
    deviceRepo.upsertDevice(victim.user.id, {
      id: 'dev-f08-victim',
      deviceName: 'Victim Phone',
      platform: 'android',
      osVersion: 'Android 15',
      pushProvider: 'fcm',
      pushToken: 'fcm-token-f08-victim-1234',
      supportsWallpaper: true,
      supportsLockWallpaper: true,
      supportsHomeWidgets: true,
      debounceMs: 2500,
    });
    server.db.sqlite
      .prepare(
        `INSERT INTO panes (id, owner_id, title, kind, wallpaper_target, aspect_ratio, current_seq, created_at, updated_at)
         VALUES ('pane-f08-blk', ?, 'Legacy Pane', 'blank', 'both', '9:16', 1, ?, ?)`,
      )
      .run(victim.user.id, now, now);
    server.db.sqlite
      .prepare(
        `INSERT INTO device_trust_grants (
           id, owner_user_id, device_id, grantee_user_id, requested_by_user_id,
           status, allow_wallpaper, wallpaper_target, allow_home_stickies,
           linked_pane_id, granted_at, revoked_at, created_at, updated_at
         ) VALUES ('grant-f08-blk', ?, 'dev-f08-victim', ?, ?, 'active', 1, 'both', 1, 'pane-f08-blk', ?, NULL, ?, ?)`,
      )
      .run(victim.user.id, blocked.user.id, blocked.user.id, now, now, now);
    deviceRepo.markPendingSync('dev-f08-victim', 'pane-f08-blk');

    const pending = deviceRepo.listPendingSyncForDevice('dev-f08-victim', victim.user.id);
    expect(pending.ok).toBe(true);
    if (pending.ok) {
      expect(pending.pending).toHaveLength(0);
    }
  });

  it('persists blocked offline sticky purge across full server restart and safely handles concurrent sticky send + block race', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f08-restart-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'pane.db');
    const uploadsDir = path.join(dir, 'uploads');

    const startInstance = async () => {
      const s = await buildApp({
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        dbPath,
        uploadsDir,
        authRateLimitMax: 200,
      });
      await s.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = s.app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      return { s, port };
    };

    const first = await startInstance();
    const victim = await registerUser(first.s, 'f08_rst_victim', 'Victim Restart');
    const attacker = await registerUser(first.s, 'f08_rst_att', 'Attacker Restart');
    await makeFriends(
      first.s,
      attacker.tokens.accessToken,
      victim.user.id,
      victim.tokens.accessToken,
    );

    const victimAuth = { Authorization: `Bearer ${victim.tokens.accessToken}` };
    const attackerAuth = { Authorization: `Bearer ${attacker.tokens.accessToken}` };

    // Race: send offline sticky AND block concurrently
    const [sendRes, blockRes] = await Promise.all([
      first.s.app.inject({
        method: 'POST',
        url: '/api/sticky-notes',
        headers: attackerAuth,
        payload: {
          recipientId: victim.user.id,
          noteType: 'text',
          textContent: 'Concurrent race sticky',
          colorTheme: 'rose',
          deliveryMode: 'notification',
        },
      }),
      first.s.app.inject({
        method: 'POST',
        url: '/api/users/block',
        headers: victimAuth,
        payload: { userId: attacker.user.id },
      }),
    ]);
    expect(blockRes.statusCode).toBe(200);
    expect([201, 403]).toContain(sendRes.statusCode);
    const createdId =
      sendRes.statusCode === 201
        ? (sendRes.json() as { note: { id: string } }).note.id
        : null;

    // Close first server completely and start a brand-new server instance on the same SQLite file
    await first.s.close();

    const second = await startInstance();
    servers.push(second.s);

    // After restart: WS reconnect MUST deliver 0 blocked notes
    const wsAfterRestart = await connectWs(second.port, victim.tokens.accessToken);
    await new Promise((r) => setTimeout(r, 150));
    expect(
      wsAfterRestart.inbox.filter((m) => m.type === 'sticky_note_received'),
    ).toHaveLength(0);
    wsAfterRestart.ws.close();

    // After restart: inbox and single-note endpoint also return 0 / 404
    const inboxAfterRestart = (
      await second.s.app.inject({
        method: 'GET',
        url: '/api/sticky-notes',
        headers: victimAuth,
      })
    ).json() as { inbox: unknown[] };
    expect(inboxAfterRestart.inbox).toHaveLength(0);

    if (createdId) {
      const singleAfterRestart = await second.s.app.inject({
        method: 'GET',
        url: `/api/sticky-notes/${createdId}`,
        headers: victimAuth,
      });
      expect(singleAfterRestart.statusCode).toBe(404);
    }

    // Even after unblocking on the restarted server, blocked undelivered note does not appear
    await second.s.app.inject({
      method: 'DELETE',
      url: `/api/users/block/${attacker.user.id}`,
      headers: victimAuth,
    });
    const wsAfterUnblock = await connectWs(second.port, victim.tokens.accessToken);
    await new Promise((r) => setTimeout(r, 120));
    expect(
      wsAfterUnblock.inbox.filter((m) => m.type === 'sticky_note_received'),
    ).toHaveLength(0);
    wsAfterUnblock.ws.close();
  });
});
