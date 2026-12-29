import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  applyCanvasOp,
  buildRedoOps,
  buildUndoOps,
  createEmptyCanvasState,
  createUndoHistory,
  getVisibleCanvasObjects,
  pushUndoAction,
  reduceCanvasOps,
  type CanvasOp,
  type StrokeObject,
  type WsServerMessage,
} from '@dela/shared';
import { buildApp, type BuiltDelaServer } from '../src/app.js';

interface TestUser {
  id: string;
  username: string;
  accessToken: string;
  refreshToken: string;
}

class WsTestClient {
  public readonly messages: WsServerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: WsServerMessage) => boolean;
    resolve: (msg: WsServerMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(public readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const w = this.waiters[i]!;
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  public send(data: unknown): void {
    this.ws.send(JSON.stringify(data));
  }

  public waitFor(
    predicate: (msg: WsServerMessage) => boolean,
    timeoutMs = 5000,
    startIndex = 0,
  ): Promise<WsServerMessage> {
    for (let i = startIndex; i < this.messages.length; i += 1) {
      const existing = this.messages[i]!;
      if (predicate(existing)) {
        return Promise.resolve(existing);
      }
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for WS message. Received so far: ${JSON.stringify(this.messages)}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  public async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function connectWs(
  baseWsUrl: string,
  token: string,
): Promise<WsTestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseWsUrl}/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const client = new WsTestClient(ws);
    ws.once('open', async () => {
      try {
        await client.waitFor((m) => m.type === 'connected');
        resolve(client);
      } catch (err) {
        reject(err);
      }
    });
    ws.once('error', (err) => reject(err));
  });
}

async function expectWsRejected(
  baseWsUrl: string,
  token?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${baseWsUrl}/ws`,
      token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
    );
    ws.on('error', () => {
      // Expected handshake rejection error
    });
    ws.once('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      resolve(code);
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error('Expected WebSocket handshake to be rejected'));
    });
  });
}

function makeStroke(
  id: string,
  authorId: string,
  color = '#007aff',
): StrokeObject {
  return {
    id,
    type: 'stroke',
    authorId,
    brush: 'pen',
    color,
    size: 0.014,
    opacity: 1,
    points: [
      { x: 0.1, y: 0.2, pressure: 0.6 },
      { x: 0.4, y: 0.5, pressure: 0.8 },
    ],
    x: 0,
    y: 0,
    scale: 1,
    rotation: 0,
    deleted: false,
  };
}

describe('Dela Server — Phase 3 Social, Real-Time WebSockets, Offline Sync & Sticky Notes', () => {
  let tempDir: string;
  let server: BuiltDelaServer;
  let baseUrl: string;
  let baseWsUrl: string;

  async function bootServer(overrides: Record<string, unknown> = {}) {
    server = await buildApp({
      dataDir: tempDir,
      dbPath: path.join(tempDir, 'dela.db'),
      uploadsDir: path.join(tempDir, 'uploads'),
      authRateLimitMax: 200,
      ...overrides,
    });
    const addr = await server.app.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = addr;
    baseWsUrl = addr.replace(/^http/, 'ws');
  }

  async function register(
    username: string,
    email: string,
    displayName: string,
  ): Promise<TestUser> {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        email,
        password: 'strongpassword123',
        displayName,
      }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as {
      user: { id: string; username: string };
      tokens: { accessToken: string; refreshToken: string };
    };
    return {
      id: data.user.id,
      username: data.user.username,
      accessToken: data.tokens.accessToken,
      refreshToken: data.tokens.refreshToken,
    };
  }

  async function makeFriends(a: TestUser, b: TestUser) {
    const reqRes = await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${a.accessToken}`,
      },
      body: JSON.stringify({ targetUserId: b.id }),
    });
    expect(reqRes.status).toBe(201);
    const { friendshipId } = (await reqRes.json()) as { friendshipId: string };

    const accRes = await fetch(
      `${baseUrl}/api/friends/requests/${friendshipId}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${b.accessToken}` },
      },
    );
    expect(accRes.status).toBe(200);
  }

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-phase3-'));
    await bootServer();
  });

  afterEach(async () => {
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects unauthenticated and tampered WebSocket handshakes and enforces WS rate limits & payload caps', async () => {
    const alice = await register('alice_sec', 'alice_sec@dela.test', 'Alice');

    expect(await expectWsRejected(baseWsUrl)).toBe(401);
    expect(await expectWsRejected(baseWsUrl, 'not.a.valid.jwt')).toBe(401);
    expect(
      await expectWsRejected(baseWsUrl, `${alice.accessToken.slice(0, -4)}ZZZZ`),
    ).toBe(401);

    // Boot a tight-limit instance to verify WS rate limit and maxPayload enforcement
    await server.close();
    await bootServer({ wsRateLimitMaxPer10s: 3, wsMaxPayloadBytes: 2048 });

    const client = await connectWs(baseWsUrl, alice.accessToken);
    try {
      client.send({ type: 'ping' });
      client.send({ type: 'ping' });
      client.send({ type: 'ping' });
      client.send({ type: 'ping' }); // 4th within 10s -> RATE_LIMITED

      const rateErr = await client.waitFor(
        (m) => m.type === 'error' && m.code === 'RATE_LIMITED',
      );
      expect(rateErr.type).toBe('error');

      // Oversized frame (> 2048 bytes) MUST close the socket cleanly
      const closePromise = new Promise<number>((resolve) => {
        client.ws.once('close', (code) => resolve(code));
      });
      client.ws.send('x'.repeat(4096));
      const closeCode = await closePromise;
      expect(closeCode).toBe(1009); // Message Too Big
    } finally {
      await client.close();
    }
  });

  it('supports friend search, requests, decline/resend, invite codes, removal, blocking, and reporting', async () => {
    const alice = await register('alice', 'alice@dela.test', 'Alice Wonder');
    const bob = await register('bob', 'bob@dela.test', 'Bob Builder');
    const charlie = await register('charlie', 'charlie@dela.test', 'Charlie');

    // Search finds Bob
    const searchRes = await fetch(`${baseUrl}/api/users/search?q=bob`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` },
    });
    expect(searchRes.status).toBe(200);
    const searchData = (await searchRes.json()) as {
      users: Array<{ id: string; relationship: string }>;
    };
    expect(searchData.users.some((u) => u.id === bob.id && u.relationship === 'none')).toBe(
      true,
    );

    // Alice sends request -> Bob declines -> Alice re-sends -> Bob accepts
    const req1 = await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ targetUserId: bob.id }),
    });
    expect(req1.status).toBe(201);
    const { friendshipId: f1 } = (await req1.json()) as { friendshipId: string };

    // Alice cannot accept her own outgoing request!
    const selfAccept = await fetch(
      `${baseUrl}/api/friends/requests/${f1}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${alice.accessToken}` },
      },
    );
    expect(selfAccept.status).toBe(403);

    const decline = await fetch(
      `${baseUrl}/api/friends/requests/${f1}/decline`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bob.accessToken}` },
      },
    );
    expect(decline.status).toBe(200);

    await makeFriends(alice, bob);

    // Invite code connects Alice and Charlie
    const invRes = await fetch(`${baseUrl}/api/friends/invites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ maxUses: 2, expiresInHours: 24 }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { code: string } };

    const redeemRes = await fetch(`${baseUrl}/api/friends/invites/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${charlie.accessToken}`,
      },
      body: JSON.stringify({ code: invite.code }),
    });
    expect(redeemRes.status).toBe(200);

    // Report Charlie
    const reportRes = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({
        reportedUserId: charlie.id,
        targetType: 'user',
        targetId: charlie.id,
        reason: 'spam',
        details: 'Test report',
      }),
    });
    expect(reportRes.status).toBe(201);

    // Block Charlie -> Charlie disappears from search and cannot friend-request Alice
    const blockRes = await fetch(`${baseUrl}/api/users/block`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ userId: charlie.id }),
    });
    expect(blockRes.status).toBe(200);

    const blockedReq = await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${charlie.accessToken}`,
      },
      body: JSON.stringify({ targetUserId: alice.id }),
    });
    expect(blockedReq.status).toBe(403);

    const searchBlocked = await fetch(`${baseUrl}/api/users/search?q=alice`, {
      headers: { Authorization: `Bearer ${charlie.accessToken}` },
    });
    expect((await searchBlocked.json()).users).toHaveLength(0);

    // Remove friend Bob
    const remRes = await fetch(`${baseUrl}/api/friends/${bob.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${alice.accessToken}` },
    });
    expect(remRes.status).toBe(200);

    const overview = await fetch(`${baseUrl}/api/friends`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` },
    });
    const ovData = (await overview.json()) as {
      friends: unknown[];
      blocked: Array<{ user: { id: string } }>;
    };
    expect(ovData.friends).toHaveLength(0);
    expect(ovData.blocked.map((b) => b.user.id)).toEqual([charlie.id]);
  });

  it('synchronizes real-time drawings, presence, simultaneous edits, collaborator-safe undo/redo, and server-side permission revocation across two simultaneous WebSocket clients', async () => {
    const alice = await register('alice_rt', 'alice_rt@dela.test', 'Alice');
    const bob = await register('bob_rt', 'bob_rt@dela.test', 'Bob');
    const charlie = await register('charlie_rt', 'charlie_rt@dela.test', 'Charlie');

    // Alice creates a private dela
    const createDela = await fetch(`${baseUrl}/api/delas`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ title: 'Shared Wall', kind: 'blank', aspectRatio: '9:16' }),
    });
    const { dela } = (await createDela.json()) as { dela: { id: string } };

    // Alice CANNOT invite Bob before they are friends!
    const nonFriendInvite = await fetch(`${baseUrl}/api/delas/${dela.id}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ userId: bob.id, role: 'editor', canChangeWallpaper: false }),
    });
    expect(nonFriendInvite.status).toBe(403);

    // Become friends and invite Bob as editor
    await makeFriends(alice, bob);
    const inviteBob = await fetch(`${baseUrl}/api/delas/${dela.id}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ userId: bob.id, role: 'editor', canChangeWallpaper: false }),
    });
    expect(inviteBob.status).toBe(201);

    // Connect Alice, Bob, AND unauthorized outsider Charlie over real WebSockets simultaneously
    const wsAlice = await connectWs(baseWsUrl, alice.accessToken);
    const wsBob = await connectWs(baseWsUrl, bob.accessToken);
    const wsCharlie = await connectWs(baseWsUrl, charlie.accessToken);

    try {
      // Unauthorized Charlie MUST be blocked from joining or editing Alice's dela
      wsCharlie.send({ type: 'join_dela', delaId: dela.id, lastSeq: 0 });
      const charlieJoinErr = await wsCharlie.waitFor(
        (m) => m.type === 'error' && m.code === 'FORBIDDEN',
      );
      expect(charlieJoinErr.type).toBe('error');

      wsCharlie.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'charlie-op',
            clientOpId: 'charlie-c-1',
            opType: 'add_object',
            targetObjectId: 'charlie-s',
            payload: { object: makeStroke('charlie-s', charlie.id) },
          },
        ],
      });
      const charlieSubmitErr = await wsCharlie.waitFor(
        (m) => m.type === 'error' && m.code === 'FORBIDDEN',
        5000,
        wsCharlie.messages.length,
      );
      expect(charlieSubmitErr.type).toBe('error');

      // Alice and Bob join the same Dela room simultaneously
      wsAlice.send({ type: 'join_dela', delaId: dela.id, lastSeq: 0 });
      await wsAlice.waitFor((m) => m.type === 'dela_joined');

      wsBob.send({ type: 'join_dela', delaId: dela.id, lastSeq: 0 });
      const bobJoined = await wsBob.waitFor((m) => m.type === 'dela_joined');
      if (bobJoined.type !== 'dela_joined') throw new Error('Expected dela_joined');
      expect(bobJoined.presence.map((p) => p.userId).sort()).toEqual(
        [alice.id, bob.id].sort(),
      );

      // Presence broadcast reaches Alice
      const alicePres = await wsAlice.waitFor(
        (m) => m.type === 'presence_update' && m.presence.length === 2,
      );
      expect(alicePres.type).toBe('presence_update');

      // Alice sends live_stroke preview -> Bob sees it in real time!
      const strokeA = makeStroke('stroke-a1', alice.id, '#ff2d55');
      wsAlice.send({ type: 'live_stroke', delaId: dela.id, stroke: strokeA });
      const bobLivePreview = await wsBob.waitFor(
        (m) => m.type === 'live_stroke_update' && m.userId === alice.id,
      );
      expect(bobLivePreview.type).toBe('live_stroke_update');

      // Simultaneous edits: Alice submits stroke A1 and Bob submits stroke B1 concurrently!
      const strokeB = makeStroke('stroke-b1', bob.id, '#34c759');
      let histA = createUndoHistory();
      let histB = createUndoHistory();

      wsAlice.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'op-a1',
            clientOpId: 'c-a1',
            opType: 'add_object',
            targetObjectId: strokeA.id,
            payload: { object: strokeA },
          },
        ],
      });
      histA = pushUndoAction(histA, { kind: 'add_object', objectId: strokeA.id });

      wsBob.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'op-b1',
            clientOpId: 'c-b1',
            opType: 'add_object',
            targetObjectId: strokeB.id,
            payload: { object: strokeB },
          },
        ],
      });
      histB = pushUndoAction(histB, { kind: 'add_object', objectId: strokeB.id });

      // Wait until BOTH Alice and Bob receive BOTH ops
      await wsBob.waitFor(
        (m) =>
          m.type === 'ops_broadcast' &&
          m.ops.some((o) => o.targetObjectId === strokeA.id),
      );
      await wsAlice.waitFor(
        (m) =>
          m.type === 'ops_broadcast' &&
          m.ops.some((o) => o.targetObjectId === strokeB.id),
      );

      // Collaborator-safe Undo: Alice undoes stroke A1 -> Bob sees A1 removed while B1 stays!
      let idN = 0;
      const undoA = buildUndoOps(histA, {
        delaId: dela.id,
        actorId: alice.id,
        createId: () => `undo-a-${++idN}`,
      });
      histA = undoA.nextHistory;

      wsAlice.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: undoA.ops.map((o) => ({
          opId: o.opId,
          clientOpId: o.clientOpId,
          opType: o.opType,
          targetObjectId: o.targetObjectId,
          payload: o.payload,
        })),
      });

      await wsBob.waitFor(
        (m) =>
          m.type === 'ops_broadcast' &&
          m.ops.some((o) => o.opType === 'delete_object' && o.targetObjectId === strokeA.id),
      );

      // Verify state in server DB: ONLY stroke-b1 visible
      const stateAfterUndo = await fetch(`${baseUrl}/api/delas/${dela.id}`, {
        headers: { Authorization: `Bearer ${bob.accessToken}` },
      });
      const reducedAfterUndo = reduceCanvasOps(
        dela.id,
        (await stateAfterUndo.json()).dela.ops as CanvasOp[],
      );
      expect(getVisibleCanvasObjects(reducedAfterUndo).map((o) => o.id)).toEqual([
        strokeB.id,
      ]);

      // Alice redoes stroke A1 -> Bob receives restore_object and BOTH strokes are visible!
      const redoA = buildRedoOps(histA, {
        delaId: dela.id,
        actorId: alice.id,
        createId: () => `redo-a-${++idN}`,
      });
      wsAlice.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: redoA.ops.map((o) => ({
          opId: o.opId,
          clientOpId: o.clientOpId,
          opType: o.opType,
          targetObjectId: o.targetObjectId,
          payload: o.payload,
        })),
      });
      await wsBob.waitFor(
        (m) =>
          m.type === 'ops_broadcast' &&
          m.ops.some((o) => o.opType === 'restore_object' && o.targetObjectId === strokeA.id),
      );

      // Permission downgrade live enforcement: Alice downgrades Bob from editor -> viewer
      const downgradeRes = await fetch(
        `${baseUrl}/api/delas/${dela.id}/members/${bob.id}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${alice.accessToken}`,
          },
          body: JSON.stringify({ role: 'viewer' }),
        },
      );
      expect(downgradeRes.status).toBe(200);

      const permUpdate = await wsBob.waitFor((m) => m.type === 'permission_updated');
      expect(permUpdate).toMatchObject({
        type: 'permission_updated',
        delaId: dela.id,
        role: 'viewer',
      });

      // Bob (now viewer) attempts to draw over WS AND REST -> BOTH MUST BE REJECTED!
      const prevBobLen = wsBob.messages.length;
      wsBob.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'bob-denied-op',
            clientOpId: 'bob-denied-c1',
            opType: 'add_object',
            targetObjectId: 'bob-denied-s',
            payload: { object: makeStroke('bob-denied-s', bob.id) },
          },
        ],
      });
      const bobDeniedWs = await wsBob.waitFor(
        (m) => m.type === 'error' && m.code === 'FORBIDDEN',
        5000,
        prevBobLen,
      );
      expect(bobDeniedWs.type).toBe('error');

      const bobDeniedRest = await fetch(`${baseUrl}/api/delas/${dela.id}/ops`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bob.accessToken}`,
        },
        body: JSON.stringify({
          ops: [
            {
              opId: 'bob-denied-rest',
              clientOpId: 'bob-denied-c2',
              opType: 'add_object',
              targetObjectId: 'bob-denied-s2',
              payload: { object: makeStroke('bob-denied-s2', bob.id) },
            },
          ],
        }),
      });
      expect(bobDeniedRest.status).toBe(403);

      // Blocking Bob immediately revokes Bob's live room membership with permission_revoked!
      const blockBob = await fetch(`${baseUrl}/api/users/block`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.accessToken}`,
        },
        body: JSON.stringify({ userId: bob.id }),
      });
      expect(blockBob.status).toBe(200);

      const revoked = await wsBob.waitFor((m) => m.type === 'permission_revoked');
      expect(revoked).toMatchObject({
        type: 'permission_revoked',
        delaId: dela.id,
      });

      // Avoid unused var warning
      expect(histB.undoStack.length).toBe(1);
    } finally {
      await wsAlice.close();
      await wsBob.close();
      await wsCharlie.close();
    }
  });

  it('recovers cleanly from offline disconnection, syncs missed ops, deduplicates retries, and persists across server restart', async () => {
    const alice = await register('alice_off', 'alice_off@dela.test', 'Alice');
    const bob = await register('bob_off', 'bob_off@dela.test', 'Bob');
    await makeFriends(alice, bob);

    const createDela = await fetch(`${baseUrl}/api/delas`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ title: 'Offline Sync Dela', kind: 'blank' }),
    });
    const { dela } = (await createDela.json()) as { dela: { id: string } };

    await fetch(`${baseUrl}/api/delas/${dela.id}/members`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ userId: bob.id, role: 'editor', canChangeWallpaper: false }),
    });

    const wsAlice = await connectWs(baseWsUrl, alice.accessToken);
    let wsBob = await connectWs(baseWsUrl, bob.accessToken);

    try {
      wsAlice.send({ type: 'join_dela', delaId: dela.id, lastSeq: 0 });
      await wsAlice.waitFor((m) => m.type === 'dela_joined');
      wsBob.send({ type: 'join_dela', delaId: dela.id, lastSeq: 0 });
      await wsBob.waitFor((m) => m.type === 'dela_joined');

      // Initial op seq 1 synced to both
      const s1 = makeStroke('s1', alice.id);
      wsAlice.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'op-1',
            clientOpId: 'c-1',
            opType: 'add_object',
            targetObjectId: s1.id,
            payload: { object: s1 },
          },
        ],
      });
      const bobSaw1 = await wsBob.waitFor((m) => m.type === 'ops_broadcast');
      if (bobSaw1.type !== 'ops_broadcast') throw new Error('expected ops_broadcast');
      const bobLastSeq = bobSaw1.currentSeq;

      // Bob goes OFFLINE (socket closed)
      await wsBob.close();

      // While Bob is offline, Alice submits op 2 & op 3
      const s2 = makeStroke('s2', alice.id);
      const s3 = makeStroke('s3', alice.id);
      wsAlice.send({
        type: 'submit_ops',
        delaId: dela.id,
        ops: [
          {
            opId: 'op-2',
            clientOpId: 'c-2',
            opType: 'add_object',
            targetObjectId: s2.id,
            payload: { object: s2 },
          },
          {
            opId: 'op-3',
            clientOpId: 'c-3',
            opType: 'add_object',
            targetObjectId: s3.id,
            payload: { object: s3 },
          },
        ],
      });
      await wsAlice.waitFor(
        (m) => m.type === 'ops_broadcast' && m.ops.some((o) => o.targetObjectId === 's3'),
      );

      // Bob reconnects with his stale bobLastSeq -> receives Alice's missed ops [s2, s3] immediately!
      wsBob = await connectWs(baseWsUrl, bob.accessToken);
      wsBob.send({ type: 'join_dela', delaId: dela.id, lastSeq: bobLastSeq });
      const rejoined = await wsBob.waitFor((m) => m.type === 'dela_joined');
      if (rejoined.type !== 'dela_joined') throw new Error('expected dela_joined');
      expect(rejoined.missedOps.map((o) => o.targetObjectId)).toEqual(['s2', 's3']);

      // Bob flushes his offline queued op (s4) TWICE (simulating network duplicate retry!)
      const s4 = makeStroke('s4', bob.id);
      const offlineOp = {
        opId: 'op-b-offline',
        clientOpId: 'bob-offline-dedup-key',
        opType: 'add_object' as const,
        targetObjectId: s4.id,
        payload: { object: s4 },
      };
      wsBob.send({ type: 'submit_ops', delaId: dela.id, ops: [offlineOp] });
      const aliceGotS4 = await wsAlice.waitFor(
        (m) => m.type === 'ops_broadcast' && m.ops.some((o) => o.targetObjectId === 's4'),
      );
      if (aliceGotS4.type !== 'ops_broadcast') throw new Error('expected ops_broadcast');
      const seqAfterFirstFlush = aliceGotS4.currentSeq;

      // Duplicate submission with SAME clientOpId MUST NOT increment seq or duplicate op
      const bobLenBeforeDup = wsBob.messages.length;
      wsBob.send({ type: 'submit_ops', delaId: dela.id, ops: [offlineOp] });
      const dupAck = await wsBob.waitFor(
        (m) => m.type === 'ops_broadcast',
        5000,
        bobLenBeforeDup,
      );
      if (dupAck.type !== 'ops_broadcast') throw new Error('expected ops_broadcast');
      expect(dupAck.currentSeq).toBe(seqAfterFirstFlush);

      await wsAlice.close();
      await wsBob.close();

      // Restart entire server process & verify all 4 unique ops persisted cleanly
      await server.close();
      await bootServer();

      const afterRestart = await fetch(`${baseUrl}/api/delas/${dela.id}`, {
        headers: { Authorization: `Bearer ${alice.accessToken}` },
      });
      const restoredOps = (await afterRestart.json()).dela.ops as CanvasOp[];
      expect(restoredOps).toHaveLength(4);

      const finalState = restoredOps.reduce(
        applyCanvasOp,
        createEmptyCanvasState(dela.id),
      );
      expect(getVisibleCanvasObjects(finalState).map((o) => o.id)).toEqual([
        's1',
        's2',
        's3',
        's4',
      ]);
    } finally {
      await wsAlice.close();
      await wsBob.close();
    }
  });

  it('delivers Sticky Notes with permissions, offline queuing, real-time WS push, and read receipts without modifying wallpapers', async () => {
    const alice = await register('alice_sn', 'alice_sn@dela.test', 'Alice');
    const bob = await register('bob_sn', 'bob_sn@dela.test', 'Bob');
    const stranger = await register('stranger_sn', 'stranger_sn@dela.test', 'Stranger');

    // Stranger CANNOT send a sticky note to Bob!
    const deniedNote = await fetch(`${baseUrl}/api/sticky-notes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${stranger.accessToken}`,
      },
      body: JSON.stringify({
        recipientId: bob.id,
        noteType: 'text',
        textContent: 'Uninvited note',
        colorTheme: 'cream',
        deliveryMode: 'board',
      }),
    });
    expect(deniedNote.status).toBe(403);

    await makeFriends(alice, bob);

    // 1. Alice sends a doodle + text sticky note while Bob is OFFLINE -> status 'queued'
    const offlineNoteRes = await fetch(`${baseUrl}/api/sticky-notes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({
        recipientId: bob.id,
        noteType: 'mixed',
        textContent: 'Coffee at 3? ☕',
        drawingOps: [makeStroke('sn-doodle-1', alice.id)],
        colorTheme: 'cream',
        deliveryMode: 'widget',
      }),
    });
    expect(offlineNoteRes.status).toBe(201);
    const { note: queuedNote } = (await offlineNoteRes.json()) as {
      note: { id: string; deliveryStatus: string; noteType: string };
    };
    expect(queuedNote.deliveryStatus).toBe('queued');
    expect(queuedNote.noteType).toBe('mixed');

    // 2. Bob connects over WebSocket -> queued sticky note is immediately pushed!
    const wsAlice = await connectWs(baseWsUrl, alice.accessToken);
    const wsBob = await connectWs(baseWsUrl, bob.accessToken);

    try {
      const pushedQueued = await wsBob.waitFor(
        (m) => m.type === 'sticky_note_received' && m.note.id === queuedNote.id,
      );
      expect(pushedQueued.type).toBe('sticky_note_received');
      if (pushedQueued.type === 'sticky_note_received') {
        expect(pushedQueued.note.deliveryStatus).toBe('delivered');
        expect(pushedQueued.note.drawingOps).toHaveLength(1);
      }

      // 3. Alice sends a second note while Bob is ONLINE -> immediately 'delivered'
      const onlineNoteRes = await fetch(`${baseUrl}/api/sticky-notes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.accessToken}`,
        },
        body: JSON.stringify({
          recipientId: bob.id,
          noteType: 'text',
          textContent: 'See you soon! ✨',
          colorTheme: 'sky',
          deliveryMode: 'notification',
        }),
      });
      expect(onlineNoteRes.status).toBe(201);
      const { note: liveNote } = (await onlineNoteRes.json()) as {
        note: { id: string; deliveryStatus: string };
      };
      expect(liveNote.deliveryStatus).toBe('delivered');

      await wsBob.waitFor(
        (m) => m.type === 'sticky_note_received' && m.note.id === liveNote.id,
      );

      // Stranger CANNOT mark Bob's note read
      const strangerRead = await fetch(
        `${baseUrl}/api/sticky-notes/${liveNote.id}/read`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${stranger.accessToken}` },
        },
      );
      expect(strangerRead.status).toBe(403);

      // 4. Bob marks liveNote as read -> Alice gets live sticky_note_read receipt over WS!
      const bobRead = await fetch(
        `${baseUrl}/api/sticky-notes/${liveNote.id}/read`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${bob.accessToken}` },
        },
      );
      expect(bobRead.status).toBe(200);
      expect((await bobRead.json()).note.deliveryStatus).toBe('read');

      const readReceipt = await wsAlice.waitFor(
        (m) => m.type === 'sticky_note_read' && m.noteId === liveNote.id,
      );
      expect(readReceipt.type).toBe('sticky_note_read');
    } finally {
      await wsAlice.close();
      await wsBob.close();
    }
  });
});
