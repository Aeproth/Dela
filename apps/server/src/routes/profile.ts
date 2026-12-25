import type { FastifyInstance } from 'fastify';
import { updateProfileSchema } from '@pane/shared';
import type { ServerConfig } from '../config.js';
import type { PaneDatabase } from '../db/database.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import {
  toUserProfile,
  type UserRepository,
} from '../repositories/user-repository.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import {
  ImageTooLargeError,
  sanitizeAndValidateImage,
} from '../security/image-sanitizer.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import {
  readSingleMultipartUpload,
  StorageQuotaExceededError,
  type UserStorageQuotaGuard,
} from '../security/storage-quota.js';
import { ImageValidationError } from '../security/upload.js';
import type { MediaStorage } from '../storage/media-storage.js';

interface ProfileRouteDeps {
  db: PaneDatabase;
  config: ServerConfig;
  users: UserRepository;
  assets: AssetRepository;
  friends?: FriendRepository;
  wsHub?: RealtimeWsHub;
  storage: MediaStorage;
  storageQuota: UserStorageQuotaGuard;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

function broadcastProfileUpdate(deps: ProfileRouteDeps, userId: string): void {
  if (!deps.wsHub) return;
  const friendIds = deps.friends
    ? deps.friends.getOverview(userId).friends.map((entry) => entry.user.id)
    : [];
  const recipients = Array.from(new Set([userId, ...friendIds]));
  for (const recipientId of recipients) {
    deps.wsHub.notifyFriendEvent(recipientId, 'profile_updated', userId);
  }
}

export function registerProfileRoutes(
  app: FastifyInstance,
  deps: ProfileRouteDeps,
): void {
  const avatarLimiter = new SlidingWindowRateLimiter(
    deps.config.avatarUploadRateLimitMax,
    deps.config.avatarUploadRateLimitWindowMs,
  );
  app.get(
    '/api/profile',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const user = deps.users.findById(request.authUser!.id);
      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }
      return reply.code(200).send({ user: toUserProfile(user) });
    },
  );

  app.patch(
    '/api/profile',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const parsed = updateProfileSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const userId = request.authUser!.id;
      const patch = parsed.data;

      if (patch.username !== undefined) {
        const existing = deps.users.findByUsername(patch.username);
        if (existing && existing.id !== userId) {
          return reply.code(409).send({ error: 'Username is already taken' });
        }
      }

      const updated = deps.users.updateProfile(userId, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'User not found' });
      }

      broadcastProfileUpdate(deps, userId);

      return reply.code(200).send({ user: toUserProfile(updated) });
    },
  );

  app.post(
    '/api/profile/avatar',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const limit = avatarLimiter.check(`avatar-upload:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({
          error: 'Too many avatar uploads. Please try again shortly.',
          retryAfterSeconds: limit.retryAfterSeconds,
        });
      }

      const upload = await readSingleMultipartUpload(
        request,
        deps.config.maxAvatarUploadBytes,
        'Avatar image',
      );
      if (!upload.ok) {
        return reply.code(upload.status).send({ error: upload.error });
      }

      let sanitized;
      try {
        sanitized = await sanitizeAndValidateImage(
          upload.buffer,
          deps.config.maxAvatarUploadBytes,
        );
      } catch (err) {
        if (err instanceof ImageTooLargeError) {
          return reply.code(413).send({ error: err.message });
        }
        if (err instanceof ImageValidationError) {
          return reply.code(400).send({ error: err.message });
        }
        throw err;
      }

      let releaseQuota: (() => void) | null = null;
      try {
        releaseQuota = deps.storageQuota.reserve(userId, sanitized.byteSize);
      } catch (err) {
        if (err instanceof StorageQuotaExceededError) {
          return reply.code(413).send({
            error: err.message,
            quotaBytes: err.quotaBytes,
            usedBytes: err.usedBytes,
          });
        }
        throw err;
      }

      let storageKey: string | null = null;
      try {
        storageKey = await deps.storage.put(
          sanitized.buffer,
          sanitized.extension,
        );
        const committedKey = storageKey;
        const previousAvatarAssetId = deps.users.findById(userId)?.avatar_asset_id ?? null;
        const updatedUser = deps.db.transaction(() => {
          deps.storageQuota.assertPersistedCapacityInsideTransaction(
            userId,
            sanitized.byteSize,
          );
          const asset = deps.assets.create({
            ownerId: userId,
            kind: 'avatar',
            mimeType: sanitized.mimeType,
            byteSize: sanitized.byteSize,
            width: sanitized.width,
            height: sanitized.height,
            storageKey: committedKey,
            sha256: sanitized.sha256,
          });
          return deps.users.updateProfile(userId, { avatarAssetId: asset.id });
        });

        if (!updatedUser) {
          await deps.storage.delete(committedKey);
          return reply.code(404).send({ error: 'User not found' });
        }

        // M-06: Reclaim storage quota & disk file of replaced avatar immediately
        if (previousAvatarAssetId && previousAvatarAssetId !== updatedUser.avatar_asset_id) {
          deps.assets.purgeUnreferencedAssets([previousAvatarAssetId]);
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }

        broadcastProfileUpdate(deps, userId);

        return reply.code(200).send({ user: toUserProfile(updatedUser) });
      } catch (err) {
        if (storageKey) {
          await deps.storage.delete(storageKey);
        }
        if (err instanceof StorageQuotaExceededError) {
          return reply.code(413).send({
            error: err.message,
            quotaBytes: err.quotaBytes,
            usedBytes: err.usedBytes,
          });
        }
        throw err;
      } finally {
        releaseQuota();
      }
    },
  );

  app.get(
    '/api/assets/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const asset = deps.assets.findById(id);
      if (!asset) {
        return reply.code(404).send({ error: 'Asset not found' });
      }

      if (!deps.assets.canUserAccessAsset(asset, request.authUser!.id)) {
        return reply.code(403).send({ error: 'Access denied' });
      }

      const etag = `"${asset.sha256}"`;
      if (request.headers['if-none-match'] === etag) {
        return reply.code(304).send();
      }

      const bytes = await deps.storage.get(asset.storage_key);
      if (!bytes) {
        return reply.code(404).send({ error: 'Asset content missing' });
      }

      reply
        .header('Content-Type', asset.mime_type)
        .header('Content-Length', String(bytes.length))
        .header('Content-Disposition', 'inline')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=3600')
        .header('ETag', etag);

      return reply.code(200).send(bytes);
    },
  );
}
