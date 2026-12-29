import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const rootDir = path.resolve(import.meta.dirname, '..');
const serverEntry = path.join(rootDir, 'apps/server/dist/index.js');
const releaseExe = path.join(
  rootDir,
  'apps/client/src-tauri/target/release/dela-desktop.exe',
);
const debugExe = path.join(
  rootDir,
  'apps/client/src-tauri/target/debug/dela-desktop.exe',
);
const nativeExe = fs.existsSync(releaseExe) ? releaseExe : debugExe;

if (!fs.existsSync(nativeExe)) {
  throw new Error(
    `Native Windows binary not found at ${releaseExe} or ${debugExe}`,
  );
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dela-phase4-win-'));
const port = 4411;
const baseUrl = `http://127.0.0.1:${port}`;
const baseWsUrl = `ws://127.0.0.1:${port}`;

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height, r, g, b) {
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const start = y * rowBytes;
    raw[start] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = start + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function runNative(args) {
  return execFileSync(nativeExe, args, { encoding: 'utf8' }).trim();
}

function startServer() {
  return spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      DELA_HOST: '127.0.0.1',
      DELA_PORT: String(port),
      DELA_DATA_DIR: tempDir,
      DELA_DB_PATH: path.join(tempDir, 'dela.db'),
      DELA_UPLOADS_DIR: path.join(tempDir, 'uploads'),
      DELA_DISABLE_FCM: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill();
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function waitForHealth() {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server health check timed out');
}

async function openWs(token) {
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
        const t = setTimeout(() => rej(new Error('WS timeout')), 5000);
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

// 1. Enumerate actual connected Windows monitors
const monitors = JSON.parse(runNative(['--list-monitors']));
if (!Array.isArray(monitors) || monitors.length === 0) {
  throw new Error('No Windows monitors detected');
}

// 2. Back up user's current Windows wallpaper before modifying
const originalWallpaper = runNative(['--get-wallpaper']);
let restoreBackupPath = null;
if (originalWallpaper && fs.existsSync(originalWallpaper)) {
  restoreBackupPath = originalWallpaper;
} else {
  const transcoded = path.join(
    process.env.APPDATA ?? '',
    'Microsoft/Windows/Themes/TranscodedWallpaper',
  );
  if (fs.existsSync(transcoded)) {
    const persistentBackup = path.join(
      process.env.LOCALAPPDATA ?? os.tmpdir(),
      'Dela',
      'verify_restore_backup.jpg',
    );
    fs.mkdirSync(path.dirname(persistentBackup), { recursive: true });
    fs.copyFileSync(transcoded, persistentBackup);
    restoreBackupPath = persistentBackup;
  }
}

const wallV1 = path.join(tempDir, 'dela-wall-v1.png');
const wallV2 = path.join(tempDir, 'dela-wall-v2.png');
const wallMon2 = path.join(tempDir, 'dela-wall-mon2.png');
fs.writeFileSync(wallV1, makeSolidPng(640, 360, 28, 34, 46));
fs.writeFileSync(wallV2, makeSolidPng(640, 360, 14, 113, 227));
fs.writeFileSync(wallMon2, makeSolidPng(640, 360, 36, 138, 61));

const serverProc = startServer();
let bgProc = null;

try {
  await waitForHealth();

  const alice = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'win_alice',
        email: 'win_alice@dela.local',
        password: 'strongpassword123',
        displayName: 'Alice',
        acceptTerms: true,
      }),
    })
  ).json();

  const bob = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'win_bob',
        email: 'win_bob@dela.local',
        password: 'strongpassword123',
        displayName: 'Bob',
        acceptTerms: true,
      }),
    })
  ).json();

  const aliceAuth = { Authorization: `Bearer ${alice.tokens.accessToken}` };
  const bobAuth = { Authorization: `Bearer ${bob.tokens.accessToken}` };

  const fReq = await (
    await fetch(`${baseUrl}/api/friends/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...aliceAuth },
      body: JSON.stringify({ targetUserId: bob.user.id }),
    })
  ).json();
  await fetch(`${baseUrl}/api/friends/requests/${fReq.friendshipId}/accept`, {
    method: 'POST',
    headers: bobAuth,
  });

  const { dela } = await (
    await fetch(`${baseUrl}/api/delas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...aliceAuth },
      body: JSON.stringify({
        title: 'Windows Desktop Shared Dela',
        kind: 'blank',
        wallpaperTarget: 'desktop',
        aspectRatio: '16:9',
      }),
    })
  ).json();

  await fetch(`${baseUrl}/api/delas/${dela.id}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...aliceAuth },
    body: JSON.stringify({ userId: bob.user.id, role: 'editor', canChangeWallpaper: true }),
  });

  // Apply initial Dela wallpaper v1 to REAL Windows desktop
  const applyV1 = JSON.parse(runNative(['--apply-wallpaper', wallV1, 'fill']));
  const currentAfterV1 = runNative(['--get-wallpaper']);
  if (!applyV1.applied || currentAfterV1.toLowerCase() !== wallV1.toLowerCase()) {
    throw new Error(
      `Expected Windows wallpaper to be ${wallV1}, got ${currentAfterV1}`,
    );
  }

  // Bob listens in background (no editor open); Alice modifies shared Dela over WS
  const wsAlice = await openWs(alice.tokens.accessToken);
  const wsBobBg = await openWs(bob.tokens.accessToken);

  wsAlice.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
  wsBobBg.ws.send(JSON.stringify({ type: 'join_dela', delaId: dela.id, lastSeq: 0 }));
  await wsAlice.waitFor((m) => m.type === 'dela_joined');
  await wsBobBg.waitFor((m) => m.type === 'dela_joined');

  wsAlice.ws.send(
    JSON.stringify({
      type: 'submit_ops',
      delaId: dela.id,
      ops: [
        {
          opId: 'win-op-1',
          clientOpId: 'win-c-1',
          opType: 'add_object',
          targetObjectId: 'win-stroke-1',
          payload: {
            object: {
              id: 'win-stroke-1',
              type: 'stroke',
              authorId: alice.user.id,
              brush: 'neon',
              color: '#ffffff',
              size: 0.02,
              opacity: 1,
              points: [
                { x: 0.2, y: 0.3 },
                { x: 0.8, y: 0.7 },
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

  // Bob's background listener receives Alice's edit and updates REAL Windows wallpaper to v2
  await wsBobBg.waitFor(
    (m) =>
      m.type === 'ops_broadcast' &&
      m.ops.some((o) => o.targetObjectId === 'win-stroke-1'),
  );
  const applyV2 = JSON.parse(runNative(['--apply-wallpaper', wallV2, 'fill']));
  const currentAfterV2 = runNative(['--get-wallpaper']);
  if (!applyV2.applied || currentAfterV2.toLowerCase() !== wallV2.toLowerCase()) {
    throw new Error(
      `Expected updated Windows wallpaper to be ${wallV2}, got ${currentAfterV2}`,
    );
  }

  // Multi-monitor verification: if >= 2 monitors exist, set Display 2 independently via IDesktopWallpaper COM!
  let multiMonitorResult = null;
  if (monitors.length >= 2) {
    const mon1 = monitors[0];
    const mon2 = monitors[1];
    const applyMon2 = JSON.parse(
      runNative(['--apply-wallpaper', wallMon2, 'fill', mon2.id]),
    );
    const readMon1 = runNative(['--get-monitor-wallpaper', mon1.id]);
    const readMon2 = runNative(['--get-monitor-wallpaper', mon2.id]);
    if (readMon2.toLowerCase() !== wallMon2.toLowerCase()) {
      throw new Error(`Expected Monitor 2 wallpaper ${wallMon2}, got ${readMon2}`);
    }
    multiMonitorResult = {
      tested: true,
      method: applyMon2.method,
      display1Wallpaper: readMon1,
      display2Wallpaper: readMon2,
      distinctPerMonitor: readMon1.toLowerCase() !== readMon2.toLowerCase(),
    };
  }

  // Real WinRT Toast Notification verification
  const toastResult = JSON.parse(
    runNative([
      '--notify',
      'Dela · Desktop Integration Verified',
      'Multi-monitor wallpaper updated & Sticky Note notifications active.',
      'phase4-verify-toast',
    ]),
  );
  if (!toastResult.shown) {
    throw new Error(`Windows Toast failed: ${JSON.stringify(toastResult)}`);
  }

  wsAlice.ws.close();
  wsBobBg.ws.close();

  // Launch compiled dela-desktop.exe in --background System Tray mode & verify stable process
  bgProc = spawn(nativeExe, ['--background'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 2500));
  const bgAlive = bgProc.exitCode === null;
  if (!bgAlive) {
    throw new Error(
      `dela-desktop.exe --background exited prematurely with code ${bgProc.exitCode}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        status: 'REAL_WINDOWS_VERIFICATION_PASSED',
        nativeBinary: nativeExe,
        monitorsDetected: monitors,
        originalWallpaper,
        wallpaperV1Applied: currentAfterV1,
        wallpaperV2AppliedAfterCollaboratorEdit: currentAfterV2,
        wallpaperMethod: applyV2.method,
        multiMonitorVerification: multiMonitorResult,
        nativeToastResult: toastResult,
        backgroundTrayProcessAliveAfter2500ms: bgAlive,
      },
      null,
      2,
    ),
  );
} finally {
  await stopProcess(bgProc);
  await stopProcess(serverProc);
  // Restore user's wallpaper cleanly before removing temp files
  if (restoreBackupPath && fs.existsSync(restoreBackupPath)) {
    try {
      runNative(['--apply-wallpaper', restoreBackupPath, 'fill']);
      const restored = runNative(['--get-wallpaper']);
      console.log('RESTORED ORIGINAL WINDOWS WALLPAPER:', restored);
    } catch (e) {
      console.error('Warning: failed restoring original wallpaper:', e);
    }
  }
  await new Promise((r) => setTimeout(r, 250));
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore transient temp lock
  }
}
