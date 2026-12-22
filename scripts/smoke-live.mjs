import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverEntry = path.resolve(import.meta.dirname, '../apps/server/dist/index.js');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-live-smoke-'));
const port = 4399;
const baseUrl = `http://127.0.0.1:${port}`;
const baseWsUrl = `ws://127.0.0.1:${port}`;

const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function startServer() {
  return spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PANE_HOST: '127.0.0.1',
      PANE_PORT: String(port),
      PANE_DATA_DIR: tempDir,
      PANE_DB_PATH: path.join(tempDir, 'pane.db'),
      PANE_UPLOADS_DIR: path.join(tempDir, 'uploads'),
      PANE_DISABLE_FCM: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for Pane server /api/health');
}

async function stopServer(proc) {
  if (proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function openLiveWs(token) {
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({}),
  });
  if (!ticketRes.ok) {
    throw new Error(`Failed requesting WS ticket: HTTP ${ticketRes.status}`);
  }
  const { ticket } = await ticketRes.json();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseWsUrl}/ws?ticket=${encodeURIComponent(ticket)}`);
    const inbox = [];
    const waiters = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].t);
          waiters[i].res(msg);
          waiters.splice(i, 1);
        }
      }
    });
    const waitFor = (pred) => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('WS smoke timeout')), 5000);
        waiters.push({ pred, res, t });
      });
    };
    ws.addEventListener('open', async () => {
      try {
        await waitFor((m) => m.type === 'connected');
        resolve({ ws, waitFor });
      } catch (e) {
        reject(e);
      }
    });
    ws.addEventListener('error', (e) => reject(e));
  });
}

let proc = startServer();
try {
  const health1 = await waitForHealth();
  if (health1.status !== 'ok' || health1.database !== 'connected') {
    throw new Error(`Unexpected health response: ${JSON.stringify(health1)}`);
  }

  // Register two genuinely separate users: Alice and Bob
  const regAlice = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'live_alice',
        email: 'alice@pane.local',
        password: 'strongpassword123',
        displayName: 'Live Alice',
        acceptTerms: true,
      }),
    })
  ).json();

  const regBob = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'live_bob',
        email: 'bob@pane.local',
        password: 'strongpassword123',
        displayName: 'Live Bob',
        acceptTerms: true,
      }),
    })
  ).json();

  const aliceAuth = { Authorization: `Bearer ${regAlice.tokens.accessToken}` };
  const bobAuth = { Authorization: `Bearer ${regBob.tokens.accessToken}` };

  // Phase 1 profile update
  await fetch(`${baseUrl}/api/profile`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...aliceAuth },
    body: JSON.stringify({ bio: 'Verified over live HTTP + WS across restart' }),
  });

  // Phase 3: Friend request & accept
  const fReq = await (
    await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...aliceAuth },
      body: JSON.stringify({ targetUserId: regBob.user.id }),
    })
  ).json();
  await fetch(`${baseUrl}/api/friends/requests/${fReq.friendshipId}/accept`, {
    method: 'POST',
    headers: bobAuth,
  });

  // Phase 2: Upload real PNG + create shared pane + invite Bob as editor
  const form = new FormData();
  form.append('file', new Blob([VALID_1X1_PNG], { type: 'image/png' }), 'wall.png');
  const { asset } = await (
    await fetch(`${baseUrl}/api/assets?kind=wallpaper`, {
      method: 'POST',
      headers: aliceAuth,
      body: form,
    })
  ).json();

  const { pane } = await (
    await fetch(`${baseUrl}/api/panes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...aliceAuth },
      body: JSON.stringify({
        title: 'Live Shared Pane',
        kind: 'wallpaper',
        wallpaperTarget: 'desktop',
        aspectRatio: '16:9',
        backgroundAssetId: asset.id,
      }),
    })
  ).json();

  await fetch(`${baseUrl}/api/panes/${pane.id}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...aliceAuth },
    body: JSON.stringify({ userId: regBob.user.id, role: 'editor', canChangeWallpaper: false }),
  });

  // Phase 3: Two live WebSocket clients draw and sync in real time + Sticky Note delivery
  const wsAlice = await openLiveWs(regAlice.tokens.accessToken);
  const wsBob = await openLiveWs(regBob.tokens.accessToken);

  wsAlice.ws.send(JSON.stringify({ type: 'join_pane', paneId: pane.id, lastSeq: 0 }));
  wsBob.ws.send(JSON.stringify({ type: 'join_pane', paneId: pane.id, lastSeq: 0 }));
  await wsAlice.waitFor((m) => m.type === 'pane_joined');
  await wsBob.waitFor((m) => m.type === 'pane_joined');

  wsAlice.ws.send(
    JSON.stringify({
      type: 'submit_ops',
      paneId: pane.id,
      ops: [
        {
          opId: 'live-ws-op-1',
          clientOpId: 'live-ws-c-1',
          opType: 'add_object',
          targetObjectId: 'live-stroke-1',
          payload: {
            object: {
              id: 'live-stroke-1',
              type: 'stroke',
              authorId: regAlice.user.id,
              brush: 'calligraphy',
              color: '#007aff',
              size: 0.015,
              opacity: 1,
              points: [
                { x: 0.1, y: 0.2, pressure: 0.7 },
                { x: 0.5, y: 0.6, pressure: 0.9 },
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
    }),
  );

  // Confirm Bob receives Alice's drawing over live WebSocket!
  await wsBob.waitFor(
    (m) =>
      m.type === 'ops_broadcast' &&
      m.ops.some((o) => o.targetObjectId === 'live-stroke-1'),
  );

  // Confirm live Sticky Note push over WebSocket!
  await fetch(`${baseUrl}/api/sticky-notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...aliceAuth },
    body: JSON.stringify({
      recipientId: regBob.user.id,
      noteType: 'text',
      textContent: 'Live smoke sticky note!',
      colorTheme: 'cream',
      deliveryMode: 'board',
    }),
  });
  await wsBob.waitFor((m) => m.type === 'sticky_note_received');

  wsAlice.ws.close();
  wsBob.ws.close();

  // Restart compiled server process against same SQLite DB & verify persistence
  await stopServer(proc);
  proc = startServer();
  await waitForHealth();

  const restored = await (
    await fetch(`${baseUrl}/api/panes/${pane.id}`, { headers: bobAuth })
  ).json();
  const bobNotes = await (
    await fetch(`${baseUrl}/api/sticky-notes`, { headers: bobAuth })
  ).json();

  if (restored.pane.ops.length !== 1 || bobNotes.inbox.length !== 1) {
    throw new Error('Restart persistence check failed');
  }

  console.log('LIVE SMOKE TEST PASSED (Phases 1 + 2 + 3 Two-User Live WS):', {
    paneId: restored.pane.id,
    persistedOps: restored.pane.ops.length,
    persistedStickyNotes: bobNotes.inbox.length,
    realtimeTwoClientSyncVerified: true,
    persistedAcrossRestart: true,
  });
} finally {
  await stopServer(proc);
  fs.rmSync(tempDir, { recursive: true, force: true });
}
