import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SessionRepository } from '../repositories/session-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import { verifyAccessToken } from './jwt.js';

export interface AuthenticatedUser {
  id: string;
  username: string;
  jti: string;
  sid: string | null;
  exp: number;
  tokenVersion: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export interface RequireAuthDeps {
  users: UserRepository;
  sessions: SessionRepository;
}

export function createRequireAuth(jwtSecret: string, deps?: RequireAuthDeps) {
  return async function requireAuth(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      reply.code(401).send({ error: 'Authentication required' });
      return;
    }

    const token = header.slice('Bearer '.length).trim();
    const payload = verifyAccessToken(token, jwtSecret);
    if (!payload) {
      reply.code(401).send({ error: 'Invalid or expired access token' });
      return;
    }

    const tokenVersion = payload.ver ?? 1;
    if (deps) {
      const userRow = deps.users.findById(payload.sub);
      if (!userRow) {
        reply.code(401).send({ error: 'Invalid or expired access token' });
        return;
      }
      if (tokenVersion !== userRow.token_version) {
        reply.code(401).send({ error: 'Session has been revoked' });
        return;
      }
      if (deps.sessions.isAccessTokenRevoked(payload.jti)) {
        reply.code(401).send({ error: 'Access token has been revoked' });
        return;
      }
      if (payload.sid && !deps.sessions.hasActiveSession(payload.sub, payload.sid)) {
        reply.code(401).send({ error: 'Session has been revoked' });
        return;
      }
      // Prove client received any rotated refresh response: marks successor consumed and scrubs parent recovery envelope
      deps.sessions.markAccessJtiUsed(payload.jti);
    }

    request.authUser = {
      id: payload.sub,
      username: payload.username,
      jti: payload.jti,
      sid: payload.sid ?? null,
      exp: payload.exp,
      tokenVersion,
    };
  };
}
