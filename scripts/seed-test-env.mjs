/**
 * Idempotent local test-data seeder for the isolated Dela test server (port 4100).
 * SAFETY: Strictly refuses port 4000 so it can NEVER touch the active production server.
 */
import fs from 'node:fs';
import path from 'node:path';

const baseUrl = (process.env.DELA_TEST_SERVER_URL || 'http://127.0.0.1:4100').replace(/\/$/, '');
const parsed = new URL(baseUrl);
if (parsed.port === '4000' || (!parsed.port && parsed.hostname === '127.0.0.1')) {
  console.error('SAFETY ABORT: Refusing to seed port 4000 (production server).');
  process.exit(2);
}

const outPath = process.env.DELA_TEST_ACCOUNTS_FILE || '';
const TEST_PASSWORD = process.env.DELA_TEST_DEFAULT_PASSWORD || 'test123';

const ACCOUNTS = [
  { username: 'mobil', email: 'test_android@dela.local', displayName: 'Mobil' },
  { username: 'windows', email: 'test_windows@dela.local', displayName: 'Windows' },
  { username: 'test_delete', email: 'test_delete@dela.local', displayName: 'Test Disposable Account', password: process.env.DELA_TEST_DELETE_PASSWORD || 'DelaTestLocal123!' },
];

async function reqJson(method, urlPath, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function ensureUser(acct) {
  const effectivePassword = acct.password || TEST_PASSWORD;
  const loginFirst = await reqJson('POST', '/api/auth/login', {
    body: { identifier: acct.username, password: effectivePassword },
  });
  if (loginFirst.status === 200) {
    return { ...loginFirst.json, created: false };
  }
  const reg = await reqJson('POST', '/api/auth/register', {
    body: {
      username: acct.username,
      email: acct.email,
      displayName: acct.displayName,
      password: effectivePassword,
      acceptTerms: true,
    },
  });
  if (reg.status === 201) {
    return { ...reg.json, created: true };
  }
  if (reg.status === 409) {
    throw new Error(`Failed signing in existing test account ${acct.username}: HTTP ${loginFirst.status}`);
  }
  throw new Error(`Failed registering ${acct.username}: HTTP ${reg.status} ${JSON.stringify(reg.json)}`);
}

async function ensureFriends(a, b) {
  const overview = await reqJson('GET', '/api/friends', { token: a.tokens.accessToken });
  const alreadyFriends = (overview.json?.friends ?? []).some((f) => f.user.id === b.user.id);
  if (alreadyFriends) return;

  const incoming = (overview.json?.incomingRequests ?? []).find((r) => r.user.id === b.user.id);
  if (incoming) {
    await reqJson('POST', `/api/friends/requests/${incoming.id}/accept`, {
      token: a.tokens.accessToken,
    });
    return;
  }

  const req = await reqJson('POST', '/api/friends/requests', {
    token: a.tokens.accessToken,
    body: { targetUserId: b.user.id },
  });
  if (req.status === 201 && req.json?.friendshipId) {
    await reqJson('POST', `/api/friends/requests/${req.json.friendshipId}/accept`, {
      token: b.tokens.accessToken,
    });
  }
}

async function main() {
  const health = await reqJson('GET', '/api/health');
  if (health.status !== 200 || health.json?.status !== 'ok') {
    throw new Error(`Test server unhealthy at ${baseUrl}: ${JSON.stringify(health)}`);
  }

  const users = {};
  for (const acct of ACCOUNTS) {
    users[acct.username] = await ensureUser(acct);
  }

  const androidUser = users.mobil;
  const winUser = users.windows;
  const delUser = users.test_delete;

  await ensureFriends(androidUser, winUser);
  await ensureFriends(androidUser, delUser);

  // Create shared 1:1 Dela between test_android and test_windows
  const delaRes = await reqJson('POST', `/api/delas/with-friend/${winUser.user.id}`, {
    token: androidUser.tokens.accessToken,
  });
  const sharedDela = delaRes.json?.dela;

  if (sharedDela && (sharedDela.ops?.length ?? 0) === 0) {
    await reqJson('POST', `/api/delas/${sharedDela.id}/ops`, {
      token: winUser.tokens.accessToken,
      body: {
        ops: [
          {
            opId: 'seed-sticky-1',
            clientOpId: 'seed-sticky-1',
            opType: 'add_object',
            targetObjectId: 'seed-sticky-obj-1',
            payload: {
              object: {
                id: 'seed-sticky-obj-1',
                type: 'sticky_note',
                authorId: winUser.user.id,
                title: 'Welcome to Dela Test',
                content: 'Draw back or tap Send Dela to test!',
                colorTheme: 'cream',
                backgroundColor: null,
                textColor: null,
                fontFamily: 'handwritten',
                fontSize: 0.042,
                align: 'left',
                doodleStrokes: [],
                imageAssetId: null,
                pinned: true,
                x: 0.12,
                y: 0.2,
                width: 0.72,
                height: 0.24,
                rotation: -2,
                deleted: false,
              },
            },
          },
        ],
      },
    });
  }

  // Ensure at least one starter Sticky Note exists in test_android's inbox
  const notesRes = await reqJson('GET', '/api/sticky-notes', {
    token: androidUser.tokens.accessToken,
  });
  const existingNotes = notesRes.json?.notes ?? [];
  if (existingNotes.length === 0) {
    await reqJson('POST', '/api/sticky-notes', {
      token: winUser.tokens.accessToken,
      body: {
        recipientId: androidUser.user.id,
        delaId: sharedDela?.id ?? null,
        textContent: 'Starter test sticky note from Test Windows!',
        colorTheme: 'sky',
        drawingOps: [],
      },
    });
  }

  const summary = {
    serverUrl: baseUrl,
    fcmConfigured: Boolean(health.json?.push?.fcmConfigured),
    seededAt: new Date().toISOString(),
    password: TEST_PASSWORD,
    accounts: ACCOUNTS.map((a) => ({
      username: a.username,
      email: a.email,
      displayName: a.displayName,
      userId: users[a.username].user.id,
    })),
    sharedDelaId: sharedDela?.id ?? null,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
