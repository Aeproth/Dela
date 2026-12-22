import type { FastifyInstance } from 'fastify';
import {
  deleteAccountSchema,
  loginSchema,
  logoutSchema,
  refreshSchema,
  registerSchema,
  wsTicketRequestSchema,
  type AuthResponse,
  type SessionInfo,
} from '@pane/shared';
import type { ServerConfig } from '../config.js';
import type { PaneDatabase } from '../db/database.js';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import {
  SessionRepository,
  type RefreshTokenRow,
} from '../repositories/session-repository.js';
import {
  toUserProfile,
  UserRepository,
  type UserRow,
} from '../repositories/user-repository.js';
import { executeAccountDeletion } from '../security/account-deletion.js';
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
} from '../security/jwt.js';
import {
  hashPassword,
  needsPasswordRehash,
  verifyDummyPassword,
  verifyPassword,
} from '../security/password.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import { resolveSafeClientIp } from '../security/trust-proxy.js';
import type { WsTicketStore } from '../security/ws-ticket-store.js';
import type { MediaStorage } from '../storage/media-storage.js';
import { LEGAL_EFFECTIVE_DATE } from './legal.js';

interface AuthRouteDeps {
  db: PaneDatabase;
  config: ServerConfig;
  users: UserRepository;
  assets?: AssetRepository;
  sessions: SessionRepository;
  devices?: DeviceRepository;
  storage?: MediaStorage;
  wsHub?: RealtimeWsHub;
  wsTickets?: WsTicketStore;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthRouteDeps,
): void {
  const rateLimiter = new SlidingWindowRateLimiter(
    deps.config.authRateLimitMax,
    deps.config.authRateLimitWindowMs,
  );
  // F-12: Per-(IP, account) failed login limiter prevents guessing from one IP without locking out
  // legitimate users on other IPs.
  const loginIpAccountLimiter = new SlidingWindowRateLimiter(
    deps.config.loginIpAccountMax,
    deps.config.loginIpAccountWindowMs,
  );
  // F-12: Distributed per-account failure tracker + short pacing window defeats botnet stuffing
  // without allowing attackers to hard-lock a legitimate user out of their account.
  const loginAccountDistributedLimiter = new SlidingWindowRateLimiter(
    deps.config.loginAccountDistributedThreshold,
    deps.config.loginAccountDistributedWindowMs,
  );
  const loginAccountPaceLimiter = new SlidingWindowRateLimiter(
    1,
    deps.config.loginAccountDistributedPaceMs,
  );
  // F-11: Rate limit one-time WS ticket issuance cleanly
  const wsTicketUserLimiter = new SlidingWindowRateLimiter(60, 60_000);
  const wsTicketIpLimiter = new SlidingWindowRateLimiter(120, 60_000);
  // F-09: Rate limit permanent account deletion attempts
  const deleteAccountLimiter = new SlidingWindowRateLimiter(5, 15 * 60_000);

  function issueSession(
    user: UserRow,
    deviceName: string,
    sessionId?: string,
  ): AuthResponse {
    const rawRefresh = generateRefreshToken();
    const tokenHash = hashRefreshToken(rawRefresh);
    const expiresAt = new Date(
      Date.now() + deps.config.refreshTokenTtlSeconds * 1000,
    ).toISOString();

    const refreshRow = deps.sessions.create({
      userId: user.id,
      tokenHash,
      deviceName,
      expiresAt,
      sessionId,
    });

    const resolvedSessionId = refreshRow.session_id ?? refreshRow.id;
    const accessToken = signAccessToken(
      {
        id: user.id,
        username: user.username,
        tokenVersion: user.token_version,
        sessionId: resolvedSessionId,
      },
      deps.config.jwtSecret,
      deps.config.accessTokenTtlSeconds,
    );

    return {
      user: toUserProfile(user),
      tokens: {
        accessToken,
        refreshToken: rawRefresh,
        expiresInSeconds: deps.config.accessTokenTtlSeconds,
      },
    };
  }

  function enforceRateLimit(key: string) {
    return rateLimiter.check(key);
  }

  app.post('/api/auth/register', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    const limit = enforceRateLimit(`register:${resolveSafeClientIp(request)}`);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return reply.code(429).send({ error: 'Too many requests. Try again shortly.' });
    }

    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const { username, email, password, displayName, deviceName, acceptTerms } = parsed.data;

    if (deps.users.findByUsername(username)) {
      return reply.code(409).send({ error: 'Username is already taken' });
    }
    if (deps.users.findByEmail(email)) {
      return reply.code(409).send({ error: 'An account with that email already exists' });
    }

    const passwordHash = await hashPassword(password);
    const termsAcceptedAt = acceptTerms === true ? new Date().toISOString() : null;
    const response = deps.db.transaction(() => {
      const user = deps.users.create({
        username,
        email,
        passwordHash,
        displayName,
        termsAcceptedAt,
        termsVersion: termsAcceptedAt ? LEGAL_EFFECTIVE_DATE : null,
      });
      return issueSession(user, deviceName ?? 'Pane Device');
    });

    return reply.code(201).send(response);
  });

  app.post('/api/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    const clientIp = resolveSafeClientIp(request);
    const limit = enforceRateLimit(`login:${clientIp}`);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return reply.code(429).send({ error: 'Too many login attempts. Try again shortly.' });
    }

    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const { identifier, password, deviceName } = parsed.data;
    const normalizedIdentifier = identifier.trim().toLowerCase();
    const ipAcctKey = `login-ip-acct:${clientIp}:${normalizedIdentifier}`;
    const acctKey = `login-acct:${normalizedIdentifier}`;

    // Tier 2: Per-(IP, account) failed attempt check (never locks out other IPs)
    const ipAcctCheck = loginIpAccountLimiter.peek(ipAcctKey);
    if (!ipAcctCheck.allowed) {
      reply.header('Retry-After', String(ipAcctCheck.retryAfterSeconds));
      return reply.code(429).send({
        error: 'Too many failed login attempts for this account from your network. Try again shortly.',
      });
    }

    // Tier 3: Anti-botnet distributed attack shield on this identifier without locking out clean IPs
    const distributedFailures = loginAccountDistributedLimiter.count(acctKey);
    if (distributedFailures >= deps.config.loginAccountDistributedThreshold) {
      // Any IP that already failed at least once during an active distributed attack is throttled immediately
      if (loginIpAccountLimiter.count(ipAcctKey) >= 1) {
        reply.header('Retry-After', String(Math.ceil(deps.config.loginIpAccountWindowMs / 1000)));
        return reply.code(429).send({
          error: 'Too many failed login attempts. Try again shortly.',
        });
      }
      // Clean IP (including legitimate owner): pace globally to prevent distributed CPU exhaustion
      // while NEVER locking the legitimate user out for an extended window
      const paceCheck = loginAccountPaceLimiter.check(acctKey);
      if (!paceCheck.allowed) {
        reply.header('Retry-After', String(paceCheck.retryAfterSeconds));
        return reply.code(429).send({
          error: 'Login temporarily busy for this account. Please retry in a few seconds.',
        });
      }
    }

    const user = deps.users.findByIdentifier(identifier);

    // Always run full scrypt verification against a dummy hash if user does not exist (F-12 timing parity)
    const valid = user
      ? await verifyPassword(password, user.password_hash)
      : await verifyDummyPassword(password);

    if (!user || !valid) {
      loginIpAccountLimiter.record(ipAcctKey);
      loginAccountDistributedLimiter.record(acctKey);
      return reply.code(401).send({ error: 'Invalid credentials' });
    }

    loginIpAccountLimiter.reset(ipAcctKey);

    // Transparently upgrade legacy N=16384 hashes to N=32768 on successful login
    if (needsPasswordRehash(user.password_hash)) {
      const upgradedHash = await hashPassword(password);
      deps.users.updatePasswordHash(user.id, upgradedHash);
    }

    const response = deps.db.transaction(() =>
      issueSession(user, deviceName ?? 'Pane Device'),
    );
    return reply.code(200).send(response);
  });

  app.post('/api/auth/refresh', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    const limit = enforceRateLimit(`refresh:${resolveSafeClientIp(request)}`);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return reply.code(429).send({ error: 'Too many refresh requests' });
    }

    const parsed = refreshSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid refresh token format' });
    }

    const tokenHash = hashRefreshToken(parsed.data.refreshToken);
    const existing = deps.sessions.findByTokenHash(tokenHash);
    if (!existing) {
      return reply.code(401).send({ error: 'Invalid refresh token' });
    }

    // Reuse detection: if an already-revoked token is replayed, revoke all user sessions
    if (existing.revoked_at !== null) {
      deps.db.transaction(() => {
        deps.sessions.revokeAllForUser(existing.user_id);
        deps.users.incrementTokenVersion(existing.user_id);
        deps.devices?.clearPushTokensForUser(existing.user_id);
      });
      deps.wsTickets?.revokeForUser(existing.user_id);
      deps.wsHub?.disconnectUser(
        existing.user_id,
        'Refresh token reuse detected',
      );
      return reply.code(401).send({
        error: 'Refresh token reuse detected. All sessions have been revoked for security.',
      });
    }

    if (Date.parse(existing.expires_at) <= Date.now()) {
      deps.sessions.revokeById(existing.id);
      return reply.code(401).send({ error: 'Refresh token expired' });
    }

    const user = deps.users.findById(existing.user_id);
    if (!user) {
      deps.sessions.revokeById(existing.id);
      return reply.code(401).send({ error: 'Account no longer exists' });
    }

    const sessionId = existing.session_id ?? existing.id;
    const rotated = deps.db.transaction(() => {
      deps.sessions.revokeById(existing.id);
      return issueSession(user, existing.device_name, sessionId);
    });

    return reply.code(200).send(rotated);
  });

  // F-11: Issue short-lived (30s) single-use opaque WebSocket upgrade ticket so browser & Tauri
  // WebView clients never put long-lived JWTs in WebSocket URL query parameters.
  app.post(
    '/api/auth/ws-ticket',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');

      if (!deps.wsTickets) {
        return reply.code(503).send({ error: 'WebSocket ticket issuance unavailable' });
      }

      const { id: userId, jti, sid, tokenVersion } = request.authUser!;
      const clientIp = resolveSafeClientIp(request);

      const userLimit = wsTicketUserLimiter.check(`ws-ticket-user:${userId}`);
      if (!userLimit.allowed) {
        reply.header('Retry-After', String(userLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many WebSocket ticket requests' });
      }
      const ipLimit = wsTicketIpLimiter.check(`ws-ticket-ip:${clientIp}`);
      if (!ipLimit.allowed) {
        reply.header('Retry-After', String(ipLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many WebSocket ticket requests' });
      }

      const parsed = wsTicketRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid WebSocket ticket request' });
      }

      let verifiedDeviceId: string | null = null;
      if (parsed.data.deviceId && deps.devices) {
        const dev = deps.devices.findActiveRawById(parsed.data.deviceId);
        if (dev && dev.user_id === userId) {
          verifiedDeviceId = dev.id;
        }
      }

      const issued = deps.wsTickets.issue({
        userId,
        tokenJti: jti,
        sessionId: sid,
        tokenVersion,
        deviceId: verifiedDeviceId,
      });

      return reply.code(200).send(issued);
    },
  );

  app.post(
    '/api/auth/logout',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
      const parsed = logoutSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid logout payload' });
      }

      const { id: userId, jti, sid, exp } = request.authUser!;
      if (parsed.data.allDevices) {
        deps.db.transaction(() => {
          deps.sessions.revokeAllForUser(userId);
          deps.users.incrementTokenVersion(userId);
          deps.sessions.revokeAccessToken(jti, userId, exp);
          deps.devices?.clearPushTokensForUser(userId);
        });
        deps.wsTickets?.revokeForUser(userId);
        deps.wsHub?.disconnectUser(userId, 'Logged out from all devices');
      } else {
        let refreshSessionId: string | null = null;
        let verifiedDeviceId: string | null = null;
        if (parsed.data.deviceId && deps.devices) {
          const dev = deps.devices.findActiveRawById(parsed.data.deviceId);
          if (dev && dev.user_id === userId) {
            verifiedDeviceId = dev.id;
          }
        }

        deps.db.transaction(() => {
          if (parsed.data.refreshToken) {
            const hash = hashRefreshToken(parsed.data.refreshToken);
            const row = deps.sessions.findByTokenHash(hash);
            if (row && row.user_id === userId) {
              deps.sessions.revokeById(row.id);
              refreshSessionId = row.session_id ?? row.id;
            }
          }
          const targetSessionId = sid ?? refreshSessionId;
          if (targetSessionId) {
            deps.sessions.revokeSession(userId, targetSessionId);
          }
          deps.sessions.revokeAccessToken(jti, userId, exp);
          if (verifiedDeviceId) {
            deps.devices?.clearPushToken(verifiedDeviceId);
          }
        });

        const resolvedSessionId = sid ?? refreshSessionId;
        deps.wsTickets?.revokeForTokenJti(jti);
        if (resolvedSessionId) {
          deps.wsTickets?.revokeForSession(userId, resolvedSessionId);
        }

        deps.wsHub?.disconnectSession(
          userId,
          {
            tokenJti: jti,
            sessionId: resolvedSessionId,
            deviceId: verifiedDeviceId,
          },
          'Session logged out',
        );
      }

      return reply.code(200).send({ ok: true });
    },
  );

  app.get(
    '/api/auth/me',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const user = deps.users.findById(request.authUser!.id);
      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }
      return reply.code(200).send({ user: toUserProfile(user) });
    },
  );

  app.get(
    '/api/auth/sessions',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const rows = deps.sessions.listActiveByUser(request.authUser!.id);
      const currentRefresh = request.headers['x-pane-refresh-token'];
      const currentHash =
        typeof currentRefresh === 'string' && currentRefresh.length >= 16
          ? hashRefreshToken(currentRefresh)
          : null;

      const sessions: SessionInfo[] = rows.map((row: RefreshTokenRow) => ({
        id: row.id,
        deviceName: row.device_name,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        isCurrent: currentHash !== null && row.token_hash === currentHash,
      }));

      return reply.code(200).send({ sessions });
    },
  );

  // F-09 / GDPR Art. 17: Permanent self-service account & data erasure (requires password re-verification)
  app.delete(
    '/api/account',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');

      const userId = request.authUser!.id;
      const clientIp = resolveSafeClientIp(request);
      const userLimit = deleteAccountLimiter.check(`del-acct-user:${userId}`);
      if (!userLimit.allowed) {
        reply.header('Retry-After', String(userLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many account deletion attempts. Try again later.' });
      }
      const ipLimit = deleteAccountLimiter.check(`del-acct-ip:${clientIp}`);
      if (!ipLimit.allowed) {
        reply.header('Retry-After', String(ipLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many account deletion attempts. Try again later.' });
      }

      const parsed = deleteAccountSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const user = deps.users.findById(userId);
      if (!user) {
        return reply.code(404).send({ error: 'Account not found' });
      }

      const valid = await verifyPassword(parsed.data.password, user.password_hash);
      if (!valid) {
        return reply.code(401).send({ error: 'Incorrect password' });
      }

      const res = await executeAccountDeletion(userId, {
        users: deps.users,
        assets: deps.assets,
        storage: deps.storage,
        wsHub: deps.wsHub,
        wsTickets: deps.wsTickets,
        surfaceDispatcher: deps.surfaceDispatcher,
      });

      return reply.code(200).send({
        ok: true,
        deletedFiles: res.deletedFiles,
      });
    },
  );
}
