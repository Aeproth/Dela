/**
 * Isolated 10-concurrent-user verification load test for Dela.
 * Runs against a completely isolated temporary SQLite DB and ephemeral loopback port.
 * NEVER touches port 4000, apps/server/data, production secrets, or real Firebase FCM.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { buildApp } from '../apps/server/dist/app.js';

const USER_COUNT = 10;
const OPS_PER_USER = 5;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function timedJson(baseUrl, method, urlPath, { token, body } = {}) {
  const t0 = performance.now();
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ms = performance.now() - t0;
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, ms };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-isolated-load10-'));
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  const memStart = process.memoryUsage();

  const server = await buildApp({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmpDir,
    dbPath: path.join(tmpDir, 'dela.db'),
    uploadsDir: path.join(tmpDir, 'uploads'),
    authRateLimitMax: 200,
    sendDelaBurstMax: 100,
    sendDelaWindowMax: 300,
    fcmAuth: { serviceAccount: null, projectId: null, staticAccessToken: null },
  });

  const sockets = [];
  const httpLatencies = [];
  let httpRequests = 0;
  let httpErrors = 0;
  let wsConnected = 0;
  let wsBroadcastsReceived = 0;
  let wsDisconnects = 0;

  try {
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const track = (r, expected) => {
      httpRequests += 1;
      httpLatencies.push(r.ms);
      if (r.status !== expected) httpErrors += 1;
      return r;
    };

    // 1. Register 10 users concurrently
    const users = await Promise.all(
      Array.from({ length: USER_COUNT }, async (_, i) => {
        const u = `loaduser_${i}`;
        const r = track(
          await timedJson(baseUrl, 'POST', '/api/auth/register', {
            body: {
              username: u,
              email: `${u}@dela.test`,
              displayName: `Load User ${i}`,
              password: 'LoadTestPassword123!',
              acceptTerms: true,
            },
          }),
          201,
        );
        return r.json;
      }),
    );

    // 2. Pair users into 5 friend pairs & create 5 shared Delas
    const pairs = [];
    for (let i = 0; i < USER_COUNT; i += 2) {
      const a = users[i];
      const b = users[i + 1];
      const fr = track(
        await timedJson(baseUrl, 'POST', '/api/friends/requests', {
          token: a.tokens.accessToken,
          body: { targetUserId: b.user.id },
        }),
        201,
      );
      track(
        await timedJson(baseUrl, 'POST', `/api/friends/requests/${fr.json.friendshipId}/accept`, {
          token: b.tokens.accessToken,
        }),
        200,
      );
      const delaRes = track(
        await timedJson(baseUrl, 'POST', `/api/delas/with-friend/${b.user.id}`, {
          token: a.tokens.accessToken,
        }),
        200,
      );
      pairs.push({ a, b, delaId: delaRes.json.dela.id });
    }

    // 3. Connect all 10 users via F-11 one-time WS tickets simultaneously and join their shared Delas
    await Promise.all(
      users.map(async (u, idx) => {
        const pair = pairs[Math.floor(idx / 2)];
        const ticketRes = track(
          await timedJson(baseUrl, 'POST', '/api/auth/ws-ticket', {
            token: u.tokens.accessToken,
            body: { deviceId: `dev-load-${idx}` },
          }),
          200,
        );
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticketRes.json.ticket)}&deviceId=dev-load-${idx}`,
        );
        sockets.push(ws);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
          ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'connected') {
              wsConnected += 1;
              ws.send(JSON.stringify({ type: 'join_dela', delaId: pair.delaId, sinceSeq: 0 }));
            } else if (msg.type === 'dela_joined') {
              clearTimeout(timer);
              resolve();
            } else if (msg.type === 'ops_broadcast' || msg.type === 'sticky_note_received') {
              wsBroadcastsReceived += 1;
            }
          });
          ws.on('close', () => {
            wsDisconnects += 1;
          });
          ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      }),
    );

    // 4. All 10 users concurrently submit drawing ops + sticky notes
    await Promise.all(
      users.map(async (u, idx) => {
        const pair = pairs[Math.floor(idx / 2)];
        const peer = idx % 2 === 0 ? pair.b : pair.a;
        for (let k = 0; k < OPS_PER_USER; k += 1) {
          const id = `stroke-${idx}-${k}`;
          track(
            await timedJson(baseUrl, 'POST', `/api/delas/${pair.delaId}/ops`, {
              token: u.tokens.accessToken,
              body: {
                ops: [
                  {
                    opId: `op-${id}`,
                    clientOpId: `op-${id}`,
                    opType: 'add_object',
                    targetObjectId: id,
                    payload: {
                      object: {
                        id,
                        type: 'stroke',
                        authorId: u.user.id,
                        brush: 'pen',
                        color: '#111111',
                        size: 0.014,
                        opacity: 0.85,
                        points: [
                          { x: 0.1 + k * 0.1, y: 0.2 },
                          { x: 0.2 + k * 0.1, y: 0.3 },
                        ],
                        x: 0,
                        y: 0,
                        scale: 1,
                        rotation: 0,
                        deleted: false,
                      },
                    },
                  },
                ],
              },
            }),
            200,
          );
        }

        track(
          await timedJson(baseUrl, 'POST', '/api/sticky-notes', {
            token: u.tokens.accessToken,
            body: {
              recipientId: peer.user.id,
              delaId: pair.delaId,
              textContent: `Load sticky from user ${idx}`,
              colorTheme: 'cream',
              drawingOps: [],
            },
          }),
          201,
        );
      }),
    );

    await new Promise((r) => setTimeout(r, 250));

    // Verify SQLite integrity & row counts
    const integrity = server.db.sqlite.prepare('PRAGMA integrity_check').get();
    const opsCount = server.db.sqlite.prepare('SELECT COUNT(*) as c FROM canvas_ops').get();
    const notesCount = server.db.sqlite.prepare('SELECT COUNT(*) as c FROM sticky_notes').get();
    const dbSizeBytes = fs.statSync(path.join(tmpDir, 'dela.db')).size;

    const wallMs = performance.now() - wallStart;
    const cpuDelta = process.cpuUsage(cpuStart);
    const memEnd = process.memoryUsage();
    const unexpectedDisconnects = wsDisconnects;

    for (const ws of sockets) {
      try {
        ws.close();
      } catch {}
    }

    const report = {
      isolatedPort: port,
      concurrentUsers: USER_COUNT,
      durationMs: Number(wallMs.toFixed(1)),
      httpRequests,
      httpErrors,
      errorRatePct: Number(((httpErrors / Math.max(1, httpRequests)) * 100).toFixed(2)),
      latencyMs: {
        p50: percentile(httpLatencies, 50),
        p95: percentile(httpLatencies, 95),
        max: percentile(httpLatencies, 100),
      },
      websocket: {
        connected: wsConnected,
        unexpectedDisconnects,
        broadcastEventsReceived: wsBroadcastsReceived,
      },
      sqlite: {
        integrity: Object.values(integrity)[0],
        canvasOpsRows: opsCount.c,
        stickyNoteRows: notesCount.c,
        dbSizeBytes,
      },
      processMetrics: {
        cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
        cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
        rssStartMB: Number((memStart.rss / 1024 / 1024).toFixed(2)),
        rssEndMB: Number((memEnd.rss / 1024 / 1024).toFixed(2)),
        heapUsedEndMB: Number((memEnd.heapUsed / 1024 / 1024).toFixed(2)),
      },
    };
    console.log(JSON.stringify(report, null, 2));
    if (httpErrors > 0 || wsConnected !== USER_COUNT || unexpectedDisconnects > 0) {
      process.exitCode = 1;
    }
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {}
    }
    await server.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
