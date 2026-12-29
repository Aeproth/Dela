import type { FastifyInstance } from 'fastify';
import type { AssetInfo, AssetKind } from '@dela/shared';
import type { ServerConfig } from '../config.js';
import type { DelaDatabase } from '../db/database.js';
import type { AssetRepository, AssetRow } from '../repositories/asset-repository.js';
import {
  ImageTooLargeError,
  sanitizeAndValidateImage,
} from '../security/image-sanitizer.js';
import { MultiWindowRateLimiter } from '../security/rate-limit.js';
import {
  readSingleMultipartUpload,
  StorageQuotaExceededError,
  type UserStorageQuotaGuard,
} from '../security/storage-quota.js';
import { ImageValidationError } from '../security/upload.js';
import type { MediaStorage } from '../storage/media-storage.js';

const ALLOWED_UPLOAD_KINDS = new Set<AssetKind>([
  'wallpaper',
  'sticker',
  'sticky_preview',
]);

function toAssetInfo(row: AssetRow): AssetInfo {
  return {
    id: row.id,
    ownerId: row.owner_id,
    kind: row.kind,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    url: `/api/assets/${row.id}`,
    sha256: row.sha256,
    createdAt: row.created_at,
  };
}

interface AssetRouteDeps {
  db: DelaDatabase;
  config: ServerConfig;
  assets: AssetRepository;
  storage: MediaStorage;
  storageQuota: UserStorageQuotaGuard;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerAssetRoutes(
  app: FastifyInstance,
  deps: AssetRouteDeps,
): void {
  const uploadLimiter = new MultiWindowRateLimiter([
    {
      maxRequests: deps.config.assetUploadBurstMax,
      windowMs: deps.config.assetUploadBurstWindowMs,
    },
    {
      maxRequests: deps.config.assetUploadWindowMax,
      windowMs: deps.config.assetUploadWindowMs,
    },
  ]);

  app.post(
    '/api/assets',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const limit = uploadLimiter.check(`asset-upload:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({
          error: 'Too many image uploads. Please try again shortly.',
          retryAfterSeconds: limit.retryAfterSeconds,
        });
      }

      const query = request.query as { kind?: string };
      const requestedKind = (query.kind ?? 'wallpaper') as AssetKind;
      if (!ALLOWED_UPLOAD_KINDS.has(requestedKind)) {
        return reply.code(400).send({ error: 'Invalid asset kind' });
      }

      const upload = await readSingleMultipartUpload(
        request,
        deps.config.maxAssetUploadBytes,
        'Image',
      );
      if (!upload.ok) {
        return reply.code(upload.status).send({ error: upload.error });
      }

      let sanitized;
      try {
        sanitized = await sanitizeAndValidateImage(
          upload.buffer,
          deps.config.maxAssetUploadBytes,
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
        const asset = deps.db.transaction(() => {
          deps.storageQuota.assertPersistedCapacityInsideTransaction(
            userId,
            sanitized.byteSize,
          );
          return deps.assets.create({
            ownerId: userId,
            kind: requestedKind,
            mimeType: sanitized.mimeType,
            byteSize: sanitized.byteSize,
            width: sanitized.width,
            height: sanitized.height,
            storageKey: committedKey,
            sha256: sanitized.sha256,
          });
        });

        return reply.code(201).send({ asset: toAssetInfo(asset) });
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
}
