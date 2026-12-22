import type { FastifyInstance } from 'fastify';
import {
  deviceSyncAckSchema,
  registerDeviceSchema,
  updateDevicePushTokenSchema,
} from '@pane/shared';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import type { PaneRepository } from '../repositories/pane-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import type { WallpaperLifecycleRepository } from '../repositories/wallpaper-lifecycle-repository.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';

interface DeviceRouteDeps {
  devices: DeviceRepository;
  friends: FriendRepository;
  trustGrants?: TrustGrantRepository;
  panes?: PaneRepository;
  wallpapers?: WallpaperLifecycleRepository;
  wsHub: RealtimeWsHub;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerDeviceRoutes(
  app: FastifyInstance,
  deps: DeviceRouteDeps,
): void {
  const deviceLimiter = new SlidingWindowRateLimiter(60, 60_000);

  app.post(
    '/api/devices/register',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const limit = deviceLimiter.check(`dev-reg:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many device registration requests' });
      }

      const parsed = registerDeviceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const res = deps.devices.upsertDevice(userId, parsed.data);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      // Immediately provision active mutual wallpaper grants for all accepted non-paused/non-revoked friends
      if (deps.trustGrants) {
        const provisioned = deps.trustGrants.provisionFriendGrantsForDevice(
          userId,
          res.device.id,
        );
        for (const grant of provisioned) {
          deps.wsHub.notifyTrustGrantUpdated(grant);
        }
      }

      // Immediately bind any already-open WebSocket for this user that raced ahead of device registration
      deps.wsHub.bindUnboundConnectionsForDevice(userId, res.device.id);

      return reply.code(200).send({
        device: {
          ...res.device,
          isOnline: deps.wsHub.hasActiveDeviceConnection(userId, res.device.id),
        },
        pushCapabilities: {
          fcmConfigured: deps.surfaceDispatcher?.isFcmConfigured() ?? false,
          apnsConfigured: deps.surfaceDispatcher?.isApnsConfigured() ?? false,
        },
      });
    },
  );

  // Securely register, rotate, or clear a device's FCM push token (also used by Android onNewToken worker)
  app.put(
    '/api/devices/:id/push-token',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const limit = deviceLimiter.check(`dev-push:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many push token updates' });
      }

      const parsed = updateDevicePushTokenSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      let deviceRecord;
      if (parsed.data.pushToken !== undefined) {
        const res = deps.devices.updatePushToken(
          id,
          userId,
          parsed.data.pushProvider ?? 'lan_ws',
          parsed.data.pushToken,
        );
        if (!res.ok) {
          return reply.code(res.code).send({ error: res.error });
        }
        deviceRecord = res.device;
      }

      if (parsed.data.widgetPushToken !== undefined) {
        const wRes = deps.devices.upsertWidgetPushToken(
          id,
          userId,
          parsed.data.widgetPushToken,
        );
        if (!wRes.ok) {
          return reply.code(wRes.code).send({ error: wRes.error });
        }
        if (!deviceRecord) {
          const found = deps.devices.listForUser(userId).find((d) => d.id === id);
          if (!found) {
            return reply.code(404).send({ error: 'Device not found' });
          }
          deviceRecord = found;
        }
      }

      return reply.code(200).send({
        device: deviceRecord,
        pushCapabilities: {
          fcmConfigured: deps.surfaceDispatcher?.isFcmConfigured() ?? false,
          apnsConfigured: deps.surfaceDispatcher?.isApnsConfigured() ?? false,
        },
      });
    },
  );

  app.get(
    '/api/devices',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const onlineIds = deps.wsHub.listOnlineDeviceIds(userId);
      const list = deps.devices
        .listForUser(userId)
        .map((d) => ({ ...d, isOnline: onlineIds.has(d.id) }));
      return reply.code(200).send({ devices: list });
    },
  );

  app.get(
    '/api/friends/:friendUserId/devices',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };
      if (!deps.friends.areFriends(userId, friendUserId)) {
        return reply.code(403).send({
          error: 'You can only view devices belonging to accepted friends',
        });
      }
      const onlineIds = deps.wsHub.listOnlineDeviceIds(friendUserId);
      const list = deps.devices
        .listPublicForUser(friendUserId)
        .map((d) => ({ ...d, isOnline: onlineIds.has(d.id) }));
      return reply.code(200).send({ devices: list });
    },
  );

  app.delete(
    '/api/devices/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const res = deps.devices.revokeDevice(id, userId);
      if (!res.ok) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      for (const grant of res.revokedGrants) {
        deps.wsHub.notifyTrustGrantRevoked({
          grantId: grant.id,
          deviceId: id,
          ownerUserId: userId,
          granteeUserId: grant.granteeUserId,
          reason: 'Device was removed by owner',
        });
      }
      deps.wsHub.disconnectSession(userId, { deviceId: id }, 'Device removed');

      return reply.code(200).send({ ok: true });
    },
  );

  app.get(
    '/api/devices/:id/pending-sync',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const res = deps.devices.listPendingSyncForDevice(id, userId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      if (res.pending.length > 0 && deps.wallpapers) {
        const deviceRow = deps.devices.findActiveRawById(id);
        const newlyReceived = deps.wallpapers.markPendingReceived({
          deviceId: id,
          recipientUserId: userId,
        });
        for (const rec of newlyReceived) {
          const notifyIds = new Set<string>([rec.senderUserId]);
          if (deps.panes) {
            for (const m of deps.panes.listMembers(rec.paneId)) {
              if (m.userId !== userId) notifyIds.add(m.userId);
            }
          }
          if (notifyIds.size > 0) {
            deps.wsHub.notifyDeliveryStatus(Array.from(notifyIds), {
              paneId: rec.paneId,
              seq: rec.paneSeq,
              recipientUserId: userId,
              deviceId: id,
              ...(deviceRow ? { deviceName: deviceRow.device_name } : {}),
              status: 'received',
              tempWallpaperId: rec.id,
              updatedAt: rec.receivedAt ?? deps.wallpapers.nowIso(),
            });
          }
        }
      }
      return reply.code(200).send({ pending: res.pending });
    },
  );

  app.post(
    '/api/devices/:id/sync-ack',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const parsed = deviceSyncAckSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const res = deps.devices.upsertSyncAck(id, userId, parsed.data);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      // Authoritatively start (or fail without starting) the 24h temporary wallpaper clock on device ack
      let temporaryWallpaper = null;
      if (deps.wallpapers) {
        const targetTempId =
          parsed.data.tempWallpaperId ??
          deps.wallpapers.findLatestPendingForDevicePane(id, parsed.data.paneId)?.id ??
          null;
        if (targetTempId) {
          const appliedOk = parsed.data.status === 'synced';
          const confirmRes = deps.wallpapers.confirmApply(targetTempId, userId, {
            applied: appliedOk,
            homeApplied: parsed.data.homeApplied ?? appliedOk,
            lockApplied: parsed.data.lockApplied ?? false,
            errorMessage: parsed.data.errorMessage ?? null,
          });
          if (confirmRes.ok) {
            temporaryWallpaper = confirmRes.record;
            deps.wsHub.notifyTempWallpaperUpdated(
              confirmRes.record,
              deps.wallpapers.nowIso(),
            );
          }
        }
      }

      // Notify sender(s) of real OS-confirmed delivery outcome ('applied' vs 'failed')
      const notifyUserIds = new Set<string>([userId]);
      if (temporaryWallpaper) {
        notifyUserIds.add(temporaryWallpaper.senderUserId);
      }
      if (deps.panes) {
        for (const m of deps.panes.listMembers(parsed.data.paneId)) {
          notifyUserIds.add(m.userId);
        }
      }
      const deviceRow = deps.devices.findActiveRawById(id);
      deps.wsHub.notifyDeliveryStatus(Array.from(notifyUserIds), {
        paneId: parsed.data.paneId,
        seq: parsed.data.appliedSeq,
        recipientUserId: userId,
        deviceId: id,
        ...(deviceRow ? { deviceName: deviceRow.device_name } : {}),
        status: parsed.data.status === 'synced' ? 'applied' : 'failed',
        tempWallpaperId: temporaryWallpaper?.id ?? parsed.data.tempWallpaperId ?? null,
        errorMessage: parsed.data.errorMessage ?? null,
        updatedAt: deps.wallpapers?.nowIso() ?? new Date().toISOString(),
      });

      // When a user's active wallpaper updates on their device, notify accepted friends
      // so friend wallpaper avatars refresh automatically across Android and Windows.
      if (parsed.data.status === 'synced') {
        const friendIds = deps.friends
          .getOverview(userId)
          .friends.map((f) => f.user.id);
        if (friendIds.length > 0) {
          const shared = deps.wallpapers?.getSharedWallpaper(userId) ?? null;
          const paneSummary = deps.panes?.findByIdForUser(parsed.data.paneId, userId);
          deps.wsHub.notifySharedWallpaperUpdated([userId, ...friendIds], {
            ownerUserId: userId,
            sharingEnabled: shared ? shared.sharingEnabled : true,
            version: (shared?.version ?? 0) + (temporaryWallpaper?.version ?? 1),
            assetId: paneSummary?.background_asset_id ?? shared?.assetId ?? null,
          });
        }
      }

      return reply.code(200).send({
        syncState: res.syncState,
        ...(temporaryWallpaper ? { temporaryWallpaper } : {}),
        serverTime: deps.wallpapers?.nowIso() ?? new Date().toISOString(),
      });
    },
  );
}
