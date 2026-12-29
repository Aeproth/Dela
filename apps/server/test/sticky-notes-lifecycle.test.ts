import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

const servers: BuiltDelaServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-sticky-life-'));
  tempDirs.push(dir);
  const server = await buildApp({
    dataDir: dir,
    dbPath: path.join(dir, 'dela.db'),
    uploadsDir: path.join(dir, 'uploads'),
    jwtSecret: 'sticky-lifecycle-secret-0123456789abcdef',
  });
  servers.push(server);
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port };
}

async function reg(server: BuiltDelaServer, username: string) {
  const res = await server.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      username,
      email: `${username}@example.com`,
      password: 'strongpassword123',
      displayName: username,
      acceptTerms: true,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    user: { id: string; username: string };
    tokens: { accessToken: string };
  };
}

describe('DEL 6 — Sticky Notes Full Lifecycle (Create, Edit, Delete Sync, Expiry & Block Enforcement)', () => {
  it('supports editing sent sticky notes with live WS broadcast, blocks unauthorized edits, syncs deletions, and filters expired notes', async () => {
    const { server, port } = await createServer();
    const alice = await reg(server, 'sn_alice');
    const bob = await reg(server, 'sn_bob');
    const aliceAuth = { authorization: `Bearer ${alice.tokens.accessToken}` };
    const bobAuth = { authorization: `Bearer ${bob.tokens.accessToken}` };

    // Become friends
    const fr = await server.app.inject({
      method: 'POST',
      url: '/api/friends/requests',
      headers: aliceAuth,
      payload: { targetUserId: bob.user.id },
    });
    await server.app.inject({
      method: 'POST',
      url: `/api/friends/requests/${(fr.json() as { friendshipId: string }).friendshipId}/accept`,
      headers: bobAuth,
    });

    // Connect Bob over F-11 ticketed WebSocket
    const bobTicket = (
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: bobAuth,
        payload: {},
      })
    ).json() as { ticket: string };

    const receivedEvents: Array<{ type: string; [key: string]: unknown }> = [];
    const wsBob = new WebSocket(
      `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(bobTicket.ticket)}`,
    );
    await new Promise<void>((resolve, reject) => {
      wsBob.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string };
        receivedEvents.push(msg);
        if (msg.type === 'connected') resolve();
      });
      wsBob.once('error', reject);
    });

    // 1. Alice sends a Sticky Note to Bob
    const createRes = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: aliceAuth,
      payload: {
        recipientId: bob.user.id,
        textContent: 'Grab coffee at 3?',
        colorTheme: 'cream',
        deliveryMode: 'widget',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const noteId = (createRes.json() as { note: { id: string } }).note.id;

    // 2. Recipient Bob CANNOT edit Alice's sticky note (403)
    const bobEditRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/sticky-notes/${noteId}`,
      headers: bobAuth,
      payload: { textContent: 'Tampered' },
    });
    expect(bobEditRes.statusCode).toBe(403);

    // 3. Sender Alice edits the sticky note -> persisted + pushed live to Bob via WS `sticky_note_updated`
    const editRes = await server.app.inject({
      method: 'PATCH',
      url: `/api/sticky-notes/${noteId}`,
      headers: aliceAuth,
      payload: {
        textContent: 'Grab coffee at 4 instead!',
        colorTheme: 'sky',
      },
    });
    expect(editRes.statusCode).toBe(200);
    const editedNote = (editRes.json() as { note: { textContent: string; colorTheme: string } }).note;
    expect(editedNote.textContent).toBe('Grab coffee at 4 instead!');
    expect(editedNote.colorTheme).toBe('sky');

    await new Promise((r) => setTimeout(r, 80));
    expect(
      receivedEvents.some(
        (e) =>
          e.type === 'sticky_note_updated' &&
          (e.note as { id: string; textContent: string }).id === noteId &&
          (e.note as { textContent: string }).textContent === 'Grab coffee at 4 instead!',
      ),
    ).toBe(true);

    // 4. Create an expired note directly and confirm expired notes never appear in inbox/sent
    const expCreate = await server.app.inject({
      method: 'POST',
      url: '/api/sticky-notes',
      headers: aliceAuth,
      payload: {
        recipientId: bob.user.id,
        textContent: 'Ephemeral note',
        expiresInHours: 1,
      },
    });
    expect(expCreate.statusCode).toBe(201);
    const expNoteId = (expCreate.json() as { note: { id: string } }).note.id;
    server.db.sqlite
      .prepare('UPDATE sticky_notes SET expires_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', expNoteId);

    const bobList = (
      await server.app.inject({
        method: 'GET',
        url: '/api/sticky-notes',
        headers: bobAuth,
      })
    ).json() as { inbox: Array<{ id: string }> };
    expect(bobList.inbox.some((n) => n.id === expNoteId)).toBe(false);
    expect(bobList.inbox.some((n) => n.id === noteId)).toBe(true);

    // 5. Alice deletes the note -> Bob receives live WS `sticky_note_deleted`
    const delRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/sticky-notes/${noteId}`,
      headers: aliceAuth,
    });
    expect(delRes.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 80));
    expect(
      receivedEvents.some((e) => e.type === 'sticky_note_deleted' && e.noteId === noteId),
    ).toBe(true);

    wsBob.close();
  });
});
