import crypto from 'node:crypto';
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
  constantTimeHexEqual,
  generateRefreshToken,
  hashRefreshToken,
  openRefreshRecoveryEnvelope,
  sealRefreshRecoveryEnvelope,
  signAccessTokenWithJti,
  verifyAccessToken,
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

export interface AuthSecurityEvent {
  event:
    | 'auth.refresh_recovery'
    | 'auth.refresh_reuse_detected'
    | 'auth.refresh_device_mismatch';
  userId: string;
  sessionId: string | null;
  deviceId: string | null;
  presentedDeviceId?: string | null;
  oldTokenId: string;
  successorTokenId?: string | null;
  attempt?: number;
  elapsedMs?: number;
  revocationReason?: string | null;
  failureReason?: string;
}

const LOST_RESPONSE_RECOVERY_WINDOW_MS = 20_000;
const MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS = 2;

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
  now?: () => number;
  onAuthSecurityEvent?: (event: AuthSecurityEvent) => void;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthRouteDeps,
): void {
  const nowFn = deps.now ?? (() => Date.now());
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

  function emitAuthSecurityEvent(ev: AuthSecurityEvent): void {
    deps.onAuthSecurityEvent?.(ev);
    if (!process.env.VITEST) {
      console.warn(
        JSON.stringify({
          ts: new Date(nowFn()).toISOString(),
          ...ev,
        }),
      );
    }
  }

  function resolveBindableLoginDeviceId(
    userId: string,
    requestedDeviceId?: string | null,
  ): { effectiveDeviceId: string | null; deviceIdConflict: boolean } {
    if (!requestedDeviceId) {
      return { effectiveDeviceId: null, deviceIdConflict: false };
    }
    const existingDevice = deps.devices?.findRawById(requestedDeviceId) ?? null;
    if (
      existingDevice &&
      (existingDevice.user_id !== userId || existingDevice.revoked_at !== null)
    ) {
      // Never bind a new session's refresh token to a foreign or revoked deviceId.
      // Leave the session temporarily unbound until the client rotates its deviceId
      // and completes POST /api/devices/register (which atomically binds the new deviceId).
      return { effectiveDeviceId: null, deviceIdConflict: true };
    }
    return { effectiveDeviceId: requestedDeviceId, deviceIdConflict: false };
  }

  function issueSession(
    user: UserRow,
    deviceName: string,
    sessionId?: string,
    deviceId?: string | null,
    deviceIdConflict = false,
  ): AuthResponse {
    const rawRefresh = generateRefreshToken();
    const tokenHash = hashRefreshToken(rawRefresh);
    const nowMs = nowFn();
    const expiresAt = new Date(
      nowMs + deps.config.refreshTokenTtlSeconds * 1000,
    ).toISOString();
    const newTokenId = crypto.randomUUID();
    const resolvedSessionId = sessionId ?? newTokenId;

    const { token: accessToken, jti } = signAccessTokenWithJti(
      {
        id: user.id,
        username: user.username,
        tokenVersion: user.token_version,
        sessionId: resolvedSessionId,
      },
      deps.config.jwtSecret,
      deps.config.accessTokenTtlSeconds,
    );

    deps.sessions.create({
      id: newTokenId,
      userId: user.id,
      tokenHash,
      deviceName,
      deviceId: deviceId ?? null,
      expiresAt,
      sessionId: resolvedSessionId,
      issuedAccessJti: jti,
    });

    return {
      user: toUserProfile(user),
      tokens: {
        accessToken,
        refreshToken: rawRefresh,
        expiresInSeconds: deps.config.accessTokenTtlSeconds,
      },
      ...(deviceIdConflict ? { deviceIdConflict: true } : {}),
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

    const { username, email, password, displayName, deviceName, deviceId, acceptTerms } =
      parsed.data;

    if (deps.users.findByUsername(username)) {
      return reply.code(409).send({ error: 'Username is already taken' });
    }
    if (deps.users.findByEmail(email)) {
      return reply.code(409).send({ error: 'An account with that email already exists' });
    }

    const passwordHash = await hashPassword(password);
    const termsAcceptedAt = acceptTerms === true ? new Date().toISOString() : null;
    let response;
    try {
      response = deps.db.transaction(() => {
        if (deps.users.findByUsername(username)) {
          throw new Error('CONFLICT_USERNAME');
        }
        if (deps.users.findByEmail(email)) {
          throw new Error('CONFLICT_EMAIL');
        }
        const user = deps.users.create({
          username,
          email,
          passwordHash,
          displayName,
          termsAcceptedAt,
          termsVersion: termsAcceptedAt ? LEGAL_EFFECTIVE_DATE : null,
        });
        const { effectiveDeviceId, deviceIdConflict } = resolveBindableLoginDeviceId(
          user.id,
          deviceId ?? null,
        );
        return issueSession(
          user,
          deviceName ?? 'Pane Device',
          undefined,
          effectiveDeviceId,
          deviceIdConflict,
        );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'CONFLICT_USERNAME') {
        return reply.code(409).send({ error: 'Username is already taken' });
      }
      if (msg === 'CONFLICT_EMAIL') {
        return reply.code(409).send({ error: 'An account with that email already exists' });
      }
      if (/UNIQUE constraint failed/i.test(msg)) {
        return reply.code(409).send({ error: 'Username or email is already registered' });
      }
      throw err;
    }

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

    const { identifier, password, deviceName, deviceId } = parsed.data;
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

    const response = deps.db.transaction(() => {
      // Re-read user inside transaction after async scrypt so concurrent logout-all
      // (token_version bump) or account deletion never issues a stale JWT or throws FK 500.
      const freshUser = deps.users.findById(user.id);
      if (!freshUser) {
        return null;
      }
      const { effectiveDeviceId, deviceIdConflict } = resolveBindableLoginDeviceId(
        freshUser.id,
        deviceId ?? null,
      );
      return issueSession(
        freshUser,
        deviceName ?? 'Pane Device',
        undefined,
        effectiveDeviceId,
        deviceIdConflict,
      );
    });
    if (!response) {
      return reply.code(401).send({ error: 'Invalid credentials' });
    }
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

    const rawPresentedToken = parsed.data.refreshToken;
    const presentedDeviceId = parsed.data.deviceId ?? null;
    const tokenHash = hashRefreshToken(rawPresentedToken);

    type RefreshTxOutcome =
      | { kind: 'ok'; response: AuthResponse; audit?: AuthSecurityEvent }
      | { kind: 'error'; status: number; error: string; audit?: AuthSecurityEvent }
      | { kind: 'reuse_revoked'; userId: string; audit: AuthSecurityEvent };

    // Execute lookup, expiry check, strict lost-response recovery OR reuse revocation,
    // and single-branch rotation atomically inside ONE `BEGIN IMMEDIATE` transaction.
    const outcome: RefreshTxOutcome = deps.db.transaction(() => {
      const nowMs = nowFn();
      const existing = deps.sessions.findByTokenHash(tokenHash);
      if (!existing) {
        return { kind: 'error', status: 401, error: 'Invalid refresh token' };
      }

      // H-07: Check natural expiry BEFORE reuse detection so retrying an expired refresh
      // token returns a clean 401 without falsely triggering global theft revocation.
      if (Date.parse(existing.expires_at) <= nowMs) {
        if (existing.revoked_at === null) {
          deps.sessions.revokeById(existing.id, 'expired');
        }
        return { kind: 'error', status: 401, error: 'Refresh token expired' };
      }

      // Already-revoked non-expired token: evaluate strictly bounded lost-response recovery
      // before triggering full reuse revocation.
      if (existing.revoked_at !== null) {
        let recoveryFailureReason = 'ineligible';
        const canAttemptRecovery =
          existing.revocation_reason === 'rotated' &&
          existing.device_id !== null &&
          presentedDeviceId !== null &&
          presentedDeviceId === existing.device_id &&
          existing.session_id !== null &&
          existing.replaced_by_token_id !== null &&
          existing.recovery_ciphertext !== null &&
          existing.recovery_expires_at !== null &&
          Date.parse(existing.recovery_expires_at) > nowMs &&
          existing.recovery_attempts < MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS;

        if (canAttemptRecovery) {
          const successor = deps.sessions.findById(existing.replaced_by_token_id!);
          const successorEligible =
            successor !== null &&
            successor.user_id === existing.user_id &&
            successor.session_id === existing.session_id &&
            successor.device_id === existing.device_id &&
            successor.revoked_at === null &&
            Date.parse(successor.expires_at) > nowMs &&
            successor.used_at === null &&
            successor.replaced_by_token_id === null;

          if (!successorEligible) {
            recoveryFailureReason =
              successor?.used_at !== null
                ? 'successor_already_used'
                : 'successor_inactive_or_mismatch';
          } else {
            const user = deps.users.findById(existing.user_id);
            if (!user) {
              recoveryFailureReason = 'user_missing';
            } else {
              const recoveredRawToken = openRefreshRecoveryEnvelope(
                rawPresentedToken,
                deps.config.jwtSecret,
                existing.recovery_ciphertext!,
                {
                  userId: existing.user_id,
                  sessionId: existing.session_id!,
                  deviceId: existing.device_id!,
                  oldTokenId: existing.id,
                  newTokenId: successor.id,
                  recoveryExpiresAt: existing.recovery_expires_at!,
                },
              );

              if (
                recoveredRawToken !== null &&
                constantTimeHexEqual(
                  hashRefreshToken(recoveredRawToken),
                  successor.token_hash,
                )
              ) {
                // Return the EXACT same active unused successor refresh token (never create a parallel branch!)
                const { token: accessToken, jti } = signAccessTokenWithJti(
                  {
                    id: user.id,
                    username: user.username,
                    tokenVersion: user.token_version,
                    sessionId: existing.session_id!,
                  },
                  deps.config.jwtSecret,
                  deps.config.accessTokenTtlSeconds,
                );
                const attempt = deps.sessions.recordRecoveryUse({
                  oldTokenId: existing.id,
                  successorTokenId: successor.id,
                  nextAccessJti: jti,
                  scrubAfterAttempt:
                    existing.recovery_attempts + 1 >= MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS,
                });
                const elapsedMs = Math.max(0, nowMs - Date.parse(existing.revoked_at));
                return {
                  kind: 'ok',
                  response: {
                    user: toUserProfile(user),
                    tokens: {
                      accessToken,
                      refreshToken: recoveredRawToken,
                      expiresInSeconds: deps.config.accessTokenTtlSeconds,
                    },
                  },
                  audit: {
                    event: 'auth.refresh_recovery',
                    userId: existing.user_id,
                    sessionId: existing.session_id,
                    deviceId: existing.device_id,
                    oldTokenId: existing.id,
                    successorTokenId: successor.id,
                    attempt,
                    elapsedMs,
                  },
                };
              }
              recoveryFailureReason = 'envelope_auth_failed';
            }
          }
        } else {
          if (existing.revocation_reason !== 'rotated') {
            recoveryFailureReason = `revoked_${existing.revocation_reason ?? 'unknown'}`;
          } else if (existing.device_id === null || presentedDeviceId !== existing.device_id) {
            recoveryFailureReason = 'device_mismatch_or_missing';
          } else if (
            existing.recovery_ciphertext === null ||
            existing.recovery_expires_at === null
          ) {
            recoveryFailureReason = 'recovery_scrubbed_or_absent';
          } else if (Date.parse(existing.recovery_expires_at) <= nowMs) {
            recoveryFailureReason = 'recovery_window_expired';
          } else if (existing.recovery_attempts >= MAX_LOST_RESPONSE_RECOVERY_ATTEMPTS) {
            recoveryFailureReason = 'recovery_attempts_exhausted';
          }
        }

        // Reuse detection: ONLY replay of a `'rotated'` token outside the strict lost-response
        // recovery window indicates token theft / parallel-chain compromise and triggers global
        // session + push-token revocation. Replaying a `'logout'`-revoked token (e.g. a removed
        // device waking up after `DELETE /api/devices/:id` or a background worker racing logout),
        // or an already-`'reuse_detected'`/`'account_deleted'` token, MUST return plain 401
        // without nuking the user's other healthy devices or enabling a 30-day replay DoS.
        if (existing.revocation_reason !== 'rotated') {
          return {
            kind: 'error',
            status: 401,
            error: 'Refresh token has been revoked',
            audit: {
              event: 'auth.refresh_reuse_detected',
              userId: existing.user_id,
              sessionId: existing.session_id,
              deviceId: existing.device_id,
              presentedDeviceId,
              oldTokenId: existing.id,
              successorTokenId: existing.replaced_by_token_id,
              revocationReason: existing.revocation_reason,
              failureReason: recoveryFailureReason,
            },
          };
        }

        deps.sessions.revokeAllForUser(existing.user_id, 'reuse_detected');
        deps.users.incrementTokenVersion(existing.user_id);
        deps.devices?.clearPushTokensForUser(existing.user_id);
        return {
          kind: 'reuse_revoked',
          userId: existing.user_id,
          audit: {
            event: 'auth.refresh_reuse_detected',
            userId: existing.user_id,
            sessionId: existing.session_id,
            deviceId: existing.device_id,
            presentedDeviceId,
            oldTokenId: existing.id,
            successorTokenId: existing.replaced_by_token_id,
            revocationReason: existing.revocation_reason,
            failureReason: recoveryFailureReason,
          },
        };
      }

      // Active token device-binding enforcement:
      // 1) If the token is bound to a deviceId (`existing.device_id !== null`), `presentedDeviceId`
      //    is STRICTLY REQUIRED and must match `existing.device_id`. Omitting `deviceId` NEVER bypasses binding.
      if (existing.device_id !== null) {
        if (presentedDeviceId === null || presentedDeviceId !== existing.device_id) {
          return {
            kind: 'error',
            status: 401,
            error: 'Refresh token device mismatch',
            audit: {
              event: 'auth.refresh_device_mismatch',
              userId: existing.user_id,
              sessionId: existing.session_id,
              deviceId: existing.device_id,
              presentedDeviceId,
              oldTokenId: existing.id,
              failureReason:
                presentedDeviceId === null ? 'device_id_missing' : 'device_id_mismatch',
            },
          };
        }
        const boundDevice = deps.devices?.findRawById(existing.device_id) ?? null;
        if (
          boundDevice &&
          (boundDevice.user_id !== existing.user_id || boundDevice.revoked_at !== null)
        ) {
          return {
            kind: 'error',
            status: 401,
            error: 'Refresh token device mismatch',
            audit: {
              event: 'auth.refresh_device_mismatch',
              userId: existing.user_id,
              sessionId: existing.session_id,
              deviceId: existing.device_id,
              presentedDeviceId,
              oldTokenId: existing.id,
              failureReason: 'bound_device_revoked_or_foreign',
            },
          };
        }
      } else if (presentedDeviceId !== null) {
        // 2) Unbound session (legacy web or post-account-switch conflict before /devices/register):
        //    only allow one-way upgrade to `presentedDeviceId` if it does not belong to another user or revoked device.
        const presentedDevice = deps.devices?.findRawById(presentedDeviceId) ?? null;
        if (
          presentedDevice &&
          (presentedDevice.user_id !== existing.user_id ||
            presentedDevice.revoked_at !== null)
        ) {
          return {
            kind: 'error',
            status: 401,
            error: 'Refresh token device mismatch',
            audit: {
              event: 'auth.refresh_device_mismatch',
              userId: existing.user_id,
              sessionId: existing.session_id,
              deviceId: existing.device_id,
              presentedDeviceId,
              oldTokenId: existing.id,
              failureReason: 'device_foreign_or_revoked',
            },
          };
        }
      }

      const user = deps.users.findById(existing.user_id);
      if (!user) {
        deps.sessions.revokeById(existing.id, 'account_deleted');
        return { kind: 'error', status: 401, error: 'Account no longer exists' };
      }

      const sessionId = existing.session_id ?? existing.id;
      const effectiveDeviceId = existing.device_id ?? presentedDeviceId;
      const newTokenId = crypto.randomUUID();
      const rawNextRefresh = generateRefreshToken();
      const nextTokenHash = hashRefreshToken(rawNextRefresh);
      const nextExpiresAt = new Date(
        nowMs + deps.config.refreshTokenTtlSeconds * 1000,
      ).toISOString();

      let recoveryCiphertext: string | null = null;
      let recoveryExpiresAt: string | null = null;
      if (effectiveDeviceId !== null) {
        recoveryExpiresAt = new Date(nowMs + LOST_RESPONSE_RECOVERY_WINDOW_MS).toISOString();
        recoveryCiphertext = sealRefreshRecoveryEnvelope(
          rawPresentedToken,
          deps.config.jwtSecret,
          rawNextRefresh,
          {
            userId: user.id,
            sessionId,
            deviceId: effectiveDeviceId,
            oldTokenId: existing.id,
            newTokenId,
            recoveryExpiresAt,
          },
        );
      }

      const rotatedStrict = deps.sessions.markRotatedStrict({
        oldTokenId: existing.id,
        sessionId,
        deviceId: effectiveDeviceId,
        newTokenId,
        recoveryCiphertext,
        recoveryExpiresAt,
      });
      if (!rotatedStrict) {
        throw new Error('Refresh token rotation conflict');
      }

      const { token: accessToken, jti } = signAccessTokenWithJti(
        {
          id: user.id,
          username: user.username,
          tokenVersion: user.token_version,
          sessionId,
        },
        deps.config.jwtSecret,
        deps.config.accessTokenTtlSeconds,
      );

      deps.sessions.create({
        id: newTokenId,
        userId: user.id,
        tokenHash: nextTokenHash,
        deviceName: existing.device_name,
        deviceId: effectiveDeviceId,
        expiresAt: nextExpiresAt,
        sessionId,
        issuedAccessJti: jti,
      });

      return {
        kind: 'ok',
        response: {
          user: toUserProfile(user),
          tokens: {
            accessToken,
            refreshToken: rawNextRefresh,
            expiresInSeconds: deps.config.accessTokenTtlSeconds,
          },
        },
      };
    });

    if (outcome.kind === 'reuse_revoked') {
      emitAuthSecurityEvent(outcome.audit);
      deps.wsTickets?.revokeForUser(outcome.userId);
      deps.wsHub?.disconnectUser(outcome.userId, 'Refresh token reuse detected');
      return reply.code(401).send({
        error:
          'Refresh token reuse detected. All sessions have been revoked for security.',
      });
    }
    if (outcome.kind === 'error') {
      if (outcome.audit) emitAuthSecurityEvent(outcome.audit);
      return reply.code(outcome.status).send({ error: outcome.error });
    }
    if (outcome.audit) {
      emitAuthSecurityEvent(outcome.audit);
    }
    return reply.code(200).send(outcome.response);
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

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    const limit = enforceRateLimit(`logout:${resolveSafeClientIp(request)}`);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return reply.code(429).send({ error: 'Too many logout requests' });
    }

    const parsed = logoutSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid logout payload' });
    }

    // Path 1: Authenticate via valid non-revoked Bearer access token if present.
    let bearerAuth: {
      id: string;
      jti: string;
      sid: string | null;
      exp: number;
    } | null = null;
    let signedBearerSub: string | null = null;
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const signedPayload = verifyAccessToken(token, deps.config.jwtSecret, {
        ignoreExpiration: true,
      });
      if (signedPayload) {
        signedBearerSub = signedPayload.sub;
      }
      const payload = verifyAccessToken(token, deps.config.jwtSecret);
      if (payload) {
        const userRow = deps.users.findById(payload.sub);
        const tokenVersion = payload.ver ?? 1;
        if (
          userRow &&
          tokenVersion === userRow.token_version &&
          !deps.sessions.isAccessTokenRevoked(payload.jti) &&
          (!payload.sid || deps.sessions.hasActiveSession(payload.sub, payload.sid))
        ) {
          bearerAuth = {
            id: payload.sub,
            jti: payload.jti,
            sid: payload.sid ?? null,
            exp: payload.exp,
          };
        }
      }
    }

    // Path 2: If Bearer access token is missing or expired, allow authenticated revocation
    // using the caller's refreshToken (e.g., native Android/Windows logout after access-token
    // expiry or queued offline pending-logout flush on reconnect).
    if (!bearerAuth && !parsed.data.refreshToken) {
      return reply.code(401).send({ error: 'Authentication required' });
    }

    const nowMs = nowFn();
    type LogoutTxOutcome =
      | { kind: 'error'; status: number; error: string }
      | {
          kind: 'all_devices';
          userId: string;
        }
      | {
          kind: 'single_session';
          userId: string;
          tokenJti: string | null;
          sessionId: string | null;
          deviceIdForDisconnect: string | null;
        };

    const outcome: LogoutTxOutcome = deps.db.transaction(() => {
      let userId: string;
      let targetSessionId: string | null = null;
      let tokenJti: string | null = null;
      let tokenExp: number | null = null;
      let refreshRow: RefreshTokenRow | null = null;

      if (parsed.data.refreshToken) {
        const hash = hashRefreshToken(parsed.data.refreshToken);
        refreshRow = deps.sessions.findByTokenHash(hash);
      }

      if (bearerAuth) {
        userId = bearerAuth.id;
        tokenJti = bearerAuth.jti;
        tokenExp = bearerAuth.exp;
        if (refreshRow && refreshRow.user_id !== userId) {
          return {
            kind: 'error',
            status: 403,
            error: 'Refresh token does not belong to authenticated user',
          };
        }
        targetSessionId =
          bearerAuth.sid ?? (refreshRow ? (refreshRow.session_id ?? refreshRow.id) : null);
      } else {
        // Strictly refresh-token-authenticated logout (expired or absent Bearer JWT)
        if (!refreshRow) {
          return { kind: 'error', status: 401, error: 'Invalid refresh token' };
        }
        if (signedBearerSub !== null && signedBearerSub !== refreshRow.user_id) {
          return {
            kind: 'error',
            status: 403,
            error: 'Refresh token does not belong to authenticated user',
          };
        }
        userId = refreshRow.user_id;
        targetSessionId = refreshRow.session_id ?? refreshRow.id;

        // Enforce strict device binding when logging out via a device-bound refresh token
        // (omitting `deviceId` NEVER bypasses device binding, matching `/api/auth/refresh`).
        if (
          refreshRow.device_id !== null &&
          parsed.data.deviceId !== refreshRow.device_id
        ) {
          return { kind: 'error', status: 401, error: 'Refresh token device mismatch' };
        }

        // Prevent expired or stale rotated tokens from triggering global allDevices logout
        if (parsed.data.allDevices) {
          const notExpired = Date.parse(refreshRow.expires_at) > nowMs;
          const withinRecentRotationWindow =
            refreshRow.revocation_reason === 'rotated' &&
            refreshRow.revoked_at !== null &&
            nowMs - Date.parse(refreshRow.revoked_at) <= LOST_RESPONSE_RECOVERY_WINDOW_MS &&
            deps.sessions.hasActiveSession(userId, targetSessionId);
          const sessionStillActive =
            notExpired && (refreshRow.revoked_at === null || withinRecentRotationWindow);
          if (!sessionStillActive) {
            return {
              kind: 'error',
              status: 401,
              error: 'Session is already inactive',
            };
          }
        }
      }

      if (parsed.data.allDevices) {
        deps.sessions.revokeAllForUser(userId, 'logout');
        deps.users.incrementTokenVersion(userId);
        if (tokenJti && tokenExp !== null) {
          deps.sessions.revokeAccessToken(tokenJti, userId, tokenExp);
        }
        deps.devices?.clearPushTokensForUser(userId);
        return { kind: 'all_devices', userId };
      }

      const allowExplicitDeviceTarget =
        Boolean(bearerAuth) ||
        (refreshRow !== null &&
          (refreshRow.device_id !== null ||
            (refreshRow.revoked_at === null && Date.parse(refreshRow.expires_at) > nowMs)));

      let verifiedDeviceId: string | null = null;
      if (allowExplicitDeviceTarget && parsed.data.deviceId && deps.devices) {
        const dev = deps.devices.findActiveRawById(parsed.data.deviceId);
        if (dev && dev.user_id === userId) {
          verifiedDeviceId = dev.id;
        }
      }
      if (!verifiedDeviceId && refreshRow?.device_id && deps.devices) {
        const dev = deps.devices.findActiveRawById(refreshRow.device_id);
        if (dev && dev.user_id === userId) {
          verifiedDeviceId = dev.id;
        }
      }
      if (!verifiedDeviceId && targetSessionId && deps.devices) {
        const boundDeviceId = deps.sessions.findDeviceIdForSession(
          userId,
          targetSessionId,
        );
        if (boundDeviceId) {
          const dev = deps.devices.findActiveRawById(boundDeviceId);
          if (dev && dev.user_id === userId) {
            verifiedDeviceId = dev.id;
          }
        }
      }

      if (refreshRow && refreshRow.user_id === userId) {
        deps.sessions.revokeById(refreshRow.id, 'logout');
      }
      if (targetSessionId) {
        deps.sessions.revokeSession(userId, targetSessionId, 'logout');
      }
      if (tokenJti && tokenExp !== null) {
        deps.sessions.revokeAccessToken(tokenJti, userId, tokenExp);
      }

      // Only clear device push tokens & disconnect sockets by deviceId if NO OTHER active
      // session for this user is currently signed in on that same device (guards against
      // a delayed offline logout retry wiping a subsequent fresh login on the same device).
      const hasNewerActiveSessionOnDevice =
        verifiedDeviceId !== null &&
        deps.sessions.hasOtherActiveSessionForDevice(
          userId,
          verifiedDeviceId,
          targetSessionId,
        );

      if (verifiedDeviceId && !hasNewerActiveSessionOnDevice) {
        deps.devices?.clearPushToken(verifiedDeviceId);
        deps.devices?.clearWidgetPushToken(verifiedDeviceId);
      }

      return {
        kind: 'single_session',
        userId,
        tokenJti,
        sessionId: targetSessionId,
        deviceIdForDisconnect: hasNewerActiveSessionOnDevice ? null : verifiedDeviceId,
      };
    });

    if (outcome.kind === 'error') {
      return reply.code(outcome.status).send({ error: outcome.error });
    }

    if (outcome.kind === 'all_devices') {
      deps.wsTickets?.revokeForUser(outcome.userId);
      deps.wsHub?.disconnectUser(outcome.userId, 'Logged out from all devices');
    } else {
      if (outcome.tokenJti) {
        deps.wsTickets?.revokeForTokenJti(outcome.tokenJti);
      }
      if (outcome.sessionId) {
        deps.wsTickets?.revokeForSession(outcome.userId, outcome.sessionId);
      }
      deps.wsHub?.disconnectSession(
        outcome.userId,
        {
          tokenJti: outcome.tokenJti,
          sessionId: outcome.sessionId,
          deviceId: outcome.deviceIdForDisconnect,
        },
        'Session logged out',
      );
    }

    return reply.code(200).send({ ok: true });
  });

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
      const currentSid = request.authUser!.sid ?? null;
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
        isCurrent:
          (currentHash !== null && row.token_hash === currentHash) ||
          (currentSid !== null &&
            (row.session_id === currentSid || row.id === currentSid)),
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
