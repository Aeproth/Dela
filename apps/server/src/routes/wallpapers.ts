import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import {
  confirmTempWallpaperApplySchema,
  confirmTempWallpaperRevertSchema,
  keepTempWallpaperPermanentSchema,
  updateSharedWallpaperSharingSchema,
  upsertSharedWallpaperSchema,
} from '@dela/shared';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import type { WallpaperLifecycleRepository } from '../repositories/wallpaper-lifecycle-repository.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import type { MediaStorage } from '../storage/media-storage.js';

interface WallpaperRouteDeps {
  wallpapers: WallpaperLifecycleRepository;
  assets: AssetRepository;
  friends: FriendRepository;
  devices?: DeviceRepository;
  surfaceDispatcher?: SurfacePushDispatcher;
  wsHub: RealtimeWsHub;
  storage?: MediaStorage;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerWallpaperRoutes(
  app: FastifyInstance,
  deps: WallpaperRouteDeps,
): void {
  const limiter = new SlidingWindowRateLimiter(60, 60_000);

  function notifyFriendsOfSharedWallpaper(
    ownerUserId: string,
    sharingEnabled: boolean,
    version: number,
    assetId: string | null,
  ): void {
    const overview = deps.friends.getOverview(ownerUserId);
    const friendIds = overview.friends.map((f) => f.user.id);
    deps.wsHub.notifySharedWallpaperUpdated([ownerUserId, ...friendIds], {
      ownerUserId,
      sharingEnabled,
      version,
      assetId: sharingEnabled ? assetId : null,
    });
  }

  // --- Shared Original Wallpaper Management ---

  app.get(
    '/api/wallpaper/shared',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const sharedWallpaper = deps.wallpapers.getSharedWallpaper(userId);
      return reply.code(200).send({
        sharedWallpaper,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.put(
    '/api/wallpaper/shared',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const limit = limiter.check(`shared-wall:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many shared wallpaper updates' });
      }

      const parsed = upsertSharedWallpaperSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const asset = deps.assets.findById(parsed.data.assetId);
      if (!asset || asset.owner_id !== userId) {
        return reply.code(403).send({
          error: 'Wallpaper asset not found or not owned by you',
        });
      }
      if (asset.kind !== 'wallpaper') {
        return reply.code(400).send({
          error: 'Shared wallpaper must be uploaded with kind=wallpaper',
        });
      }

      const {
        record,
        previousAssetId,
        invalidatedTempIds,
        requeuedPendingCount,
        requeuedDeliveries,
      } = deps.wallpapers.upsertSharedWallpaper(userId, {
        assetId: parsed.data.assetId,
        sharingEnabled: parsed.data.sharingEnabled,
        sourceLabel: parsed.data.sourceLabel,
      });

      // Notify recipient devices immediately for any invalidated active temp timers
      const serverTime = deps.wallpapers.nowIso();
      for (const tempId of invalidatedTempIds) {
        const inv = deps.wallpapers.findById(tempId);
        if (inv) {
          deps.wsHub.notifyTempWallpaperUpdated(inv, serverTime);
        }
      }

      // Wake up recipient devices for any pending deliveries that were held waiting for an
      // original wallpaper backup so they download and apply automatically (WS or FCM).
      if (requeuedDeliveries.length > 0 && deps.devices && deps.surfaceDispatcher) {
        for (const item of requeuedDeliveries) {
          const deviceRow = deps.devices.findActiveRawById(item.deviceId);
          if (!deviceRow || deviceRow.user_id !== userId) continue;
          await deps.surfaceDispatcher
            .dispatchToTarget({
              device: deviceRow,
              ownerUserId: userId,
              grantId: item.grantId ?? '',
              delaId: item.delaId,
              seq: item.delaSeq,
              actorId: item.senderUserId ?? userId,
              reason: 'manual_sync',
              debounceMs: 0,
              deliveryId: item.id,
              tempWallpaperId: item.id,
              tempWallpaperVersion: item.version,
              originalAssetId: item.originalAssetId,
              originalWallpaperVersion: item.originalWallpaperVersion,
              durationMs: item.durationMs,
              expiresAt: item.expiresAt,
            })
            .catch(() => {});
        }
      }

      // Safely purge replaced asset ONLY if no active temporary wallpaper revert or Dela references it
      if (previousAssetId) {
        deps.assets.purgeUnreferencedAssets([previousAssetId]);
        if (deps.storage) {
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }
      }

      notifyFriendsOfSharedWallpaper(
        userId,
        record.sharingEnabled,
        record.version,
        record.assetId,
      );

      return reply.code(200).send({
        sharedWallpaper: record,
        invalidatedTempCount: invalidatedTempIds.length,
        requeuedPendingCount,
        serverTime,
      });
    },
  );

  const handleUpdateSharing = async (
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const userId = request.authUser!.id;
    const parsed = updateSharedWallpaperSharingSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const updated = deps.wallpapers.setSharingEnabled(
      userId,
      parsed.data.sharingEnabled,
    );
    if (!updated) {
      return reply.code(404).send({
        error: 'No imported wallpaper found. Import your wallpaper first.',
      });
    }

    notifyFriendsOfSharedWallpaper(
      userId,
      updated.sharingEnabled,
      updated.version,
      updated.assetId,
    );

    return reply.code(200).send({
      sharedWallpaper: updated,
      serverTime: deps.wallpapers.nowIso(),
    });
  };

  app.patch(
    '/api/wallpaper/shared',
    { preHandler: deps.requireAuth },
    handleUpdateSharing,
  );
  app.patch(
    '/api/wallpaper/shared/sharing',
    { preHandler: deps.requireAuth },
    handleUpdateSharing,
  );

  app.delete(
    '/api/wallpaper/shared',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const existing = deps.wallpapers.getSharedWallpaper(userId);
      const { deleted, previousAssetId } = deps.wallpapers.deleteSharedWallpaper(userId);
      if (!deleted) {
        return reply.code(200).send({ ok: true, deleted: false });
      }

      if (previousAssetId) {
        deps.assets.purgeUnreferencedAssets([previousAssetId]);
        if (deps.storage) {
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }
      }

      notifyFriendsOfSharedWallpaper(
        userId,
        false,
        (existing?.version ?? 0) + 1,
        null,
      );

      return reply.code(200).send({ ok: true, deleted: true });
    },
  );

  app.get(
    '/api/friends/:friendUserId/shared-wallpaper',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };
      if (friendUserId === userId) {
        const mine = deps.wallpapers.getSharedWallpaper(userId);
        return reply.code(200).send({
          ownerUserId: userId,
          sharingEnabled: mine?.sharingEnabled ?? false,
          sharedWallpaper: mine,
        });
      }

      const result = deps.wallpapers.getFriendSharedWallpaper(userId, friendUserId);
      if (!result) {
        return reply.code(403).send({
          error: 'You can only view shared wallpapers of accepted friends',
        });
      }

      return reply.code(200).send(result);
    },
  );

  // Optimized circular-avatar wallpaper thumbnail strictly restricted to accepted friends
  const thumbCache = new Map<string, Buffer>();
  const MAX_THUMB_CACHE = 200;

  app.get(
    '/api/friends/:friendUserId/wallpaper-thumbnail',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const requesterId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };
      const query = request.query as { size?: string };

      if (friendUserId !== requesterId && !deps.friends.areFriends(requesterId, friendUserId)) {
        return reply.code(403).send({
          error: 'Only accepted friends may access wallpaper thumbnails',
        });
      }

      const latest = deps.wallpapers.resolveLatestActiveWallpaperAsset(
        friendUserId,
        requesterId,
      );
      if (!latest) {
        return reply.code(404).send({ error: 'No wallpaper available' });
      }

      const asset = deps.assets.findById(latest.assetId);
      if (!asset || !deps.storage) {
        return reply.code(404).send({ error: 'Wallpaper asset not found' });
      }

      const rawSize = Number.parseInt(query.size ?? '160', 10);
      const size = Number.isFinite(rawSize)
        ? Math.max(48, Math.min(256, rawSize))
        : 160;
      const cacheKey = `${latest.sha256}:${size}`;
      const etag = `"wthumb-${latest.sha256.slice(0, 16)}-${size}"`;

      if (request.headers['if-none-match'] === etag) {
        return reply.code(304).send();
      }

      let thumbBytes = thumbCache.get(cacheKey);
      if (!thumbBytes) {
        const rawBytes = await deps.storage.get(asset.storage_key);
        if (!rawBytes) {
          return reply.code(404).send({ error: 'Wallpaper content missing' });
        }
        try {
          thumbBytes = await sharp(rawBytes, { limitInputPixels: 8192 * 8192 })
            .rotate()
            .resize(size, size, { fit: 'cover', position: 'centre' })
            .webp({ quality: 78 })
            .toBuffer();
        } catch {
          return reply.code(404).send({ error: 'Unable to generate wallpaper thumbnail' });
        }
        thumbCache.set(cacheKey, thumbBytes);
        if (thumbCache.size > MAX_THUMB_CACHE) {
          const oldest = thumbCache.keys().next().value;
          if (oldest !== undefined) thumbCache.delete(oldest);
        }
      } else {
        // Refresh LRU order
        thumbCache.delete(cacheKey);
        thumbCache.set(cacheKey, thumbBytes);
      }

      reply
        .header('Content-Type', 'image/webp')
        .header('Content-Length', String(thumbBytes.length))
        .header('Content-Disposition', 'inline')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=3600')
        .header('ETag', etag);

      return reply.code(200).send(thumbBytes);
    },
  );

  // --- 24-Hour Temporary Wallpaper Lifecycle ---

  app.get(
    '/api/temporary-wallpapers/active',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const query = request.query as { deviceId?: string; includeHistory?: string };
      const items = deps.wallpapers.listForRecipient(userId, {
        deviceId: query.deviceId?.trim() || undefined,
        includeHistory: query.includeHistory === 'true',
      });
      return reply.code(200).send({
        temporaryWallpapers: items,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.get(
    '/api/temporary-wallpapers/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const record = deps.wallpapers.findById(id);
      if (!record) {
        return reply.code(404).send({ error: 'Temporary wallpaper not found' });
      }
      if (record.recipientUserId !== userId && record.senderUserId !== userId) {
        return reply.code(403).send({ error: 'Access denied' });
      }
      // C-01: Never expose recipient's private original baseline or device info to sender,
      // and block access if users have blocked each other.
      if (record.recipientUserId !== userId) {
        if (deps.friends.isBlockedBetween(record.recipientUserId, userId)) {
          return reply.code(404).send({ error: 'Temporary wallpaper not found' });
        }
        return reply.code(200).send({
          temporaryWallpaper: {
            ...record,
            originalAssetId: null,
            originalAssetUrl: null,
            device: null,
          },
          serverTime: deps.wallpapers.nowIso(),
        });
      }
      return reply.code(200).send({
        temporaryWallpaper: record,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.post(
    '/api/temporary-wallpapers/:id/confirm-apply',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const parsed = confirmTempWallpaperApplySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const res = deps.wallpapers.confirmApply(id, userId, parsed.data);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
      if (parsed.data.applied && !res.alreadyApplied) {
        const shared = deps.wallpapers.getSharedWallpaper(userId);
        const sharingEnabled = shared ? shared.sharingEnabled : true;
        // Broadcast version bump without leaking third-party temporary asset UUIDs across friends;
        // each friend fetches `/api/friends/:id/wallpaper-thumbnail` with per-requester authorization.
        notifyFriendsOfSharedWallpaper(
          userId,
          sharingEnabled,
          (shared?.version ?? 0) + res.record.version,
          sharingEnabled ? (shared?.assetId ?? null) : null,
        );
      }
      return reply.code(200).send({
        temporaryWallpaper: res.record,
        alreadyApplied: res.alreadyApplied,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.post(
    '/api/temporary-wallpapers/:id/decline',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const res = deps.wallpapers.decline(id, userId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
      return reply.code(200).send({
        temporaryWallpaper: res.record,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.post(
    '/api/temporary-wallpapers/:id/keep-permanent',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const parsed = keepTempWallpaperPermanentSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      let validPermanentAssetId: string | null = null;
      if (parsed.data.permanentAssetId) {
        const asset = deps.assets.findById(parsed.data.permanentAssetId);
        if (!asset || asset.owner_id !== userId) {
          return reply.code(403).send({
            error: 'Permanent wallpaper asset not found or not owned by you',
          });
        }
        if (asset.kind !== 'wallpaper') {
          return reply.code(400).send({
            error: 'Permanent wallpaper must be uploaded with kind=wallpaper',
          });
        }
        validPermanentAssetId = asset.id;
      }

      const res = deps.wallpapers.keepPermanent(id, userId, {
        permanentAssetId: validPermanentAssetId,
      });
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      if (res.previousAssetId) {
        deps.assets.purgeUnreferencedAssets([res.previousAssetId]);
        if (deps.storage) {
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }
      }
      if (res.promotedSharedWallpaper) {
        notifyFriendsOfSharedWallpaper(
          userId,
          res.promotedSharedWallpaper.sharingEnabled,
          res.promotedSharedWallpaper.version,
          res.promotedSharedWallpaper.assetId,
        );
      }

      deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
      return reply.code(200).send({
        temporaryWallpaper: res.record,
        sharedWallpaper: res.promotedSharedWallpaper,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  const handleRevertConfirm = async (
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const userId = request.authUser!.id;
    const { id } = request.params as { id: string };
    const parsed = confirmTempWallpaperRevertSchema.safeParse(
      request.body ?? { reverted: true, homeRestored: true, lockRestored: false },
    );
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const res = deps.wallpapers.confirmReverted(id, userId, parsed.data);
    if (!res.ok) {
      return reply.code(res.code).send({ error: res.error });
    }

    deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
    if (parsed.data.reverted && !res.staleIgnored) {
      if (res.record.originalAssetId) {
        deps.assets.purgeUnreferencedAssets([res.record.originalAssetId]);
        if (deps.storage) {
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }
      }
      const shared = deps.wallpapers.getSharedWallpaper(userId);
      const sharingEnabled = shared ? shared.sharingEnabled : true;
      notifyFriendsOfSharedWallpaper(
        userId,
        sharingEnabled,
        (shared?.version ?? 0) + res.record.version,
        sharingEnabled ? (shared?.assetId ?? null) : null,
      );
    }
    return reply.code(200).send({
      temporaryWallpaper: res.record,
      staleIgnored: res.staleIgnored,
      staleReason: res.staleReason ?? null,
      serverTime: deps.wallpapers.nowIso(),
    });
  };

  app.post(
    '/api/temporary-wallpapers/:id/confirm-reverted',
    { preHandler: deps.requireAuth },
    handleRevertConfirm,
  );
  app.post(
    '/api/temporary-wallpapers/:id/revert-now',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { reverted?: unknown };
      if (typeof body.reverted === 'boolean') {
        return handleRevertConfirm(request, reply);
      }
      const res = deps.wallpapers.requestImmediateRevert(id, userId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
      return reply.code(200).send({
        temporaryWallpaper: res.record,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );

  app.post(
    '/api/temporary-wallpapers/:id/mark-saved',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const res = deps.wallpapers.markSavedToGallery(id, userId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      deps.wsHub.notifyTempWallpaperUpdated(res.record, deps.wallpapers.nowIso());
      return reply.code(200).send({
        temporaryWallpaper: res.record,
        serverTime: deps.wallpapers.nowIso(),
      });
    },
  );
}
