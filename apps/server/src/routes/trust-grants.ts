import type { FastifyInstance } from 'fastify';
import {
  createDirectTrustGrantSchema,
  updateTrustGrantSchema,
} from '@pane/shared';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import type { PaneRepository } from '../repositories/pane-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import type { WallpaperLifecycleRepository } from '../repositories/wallpaper-lifecycle-repository.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';

interface TrustGrantRouteDeps {
  devices: DeviceRepository;
  trustGrants: TrustGrantRepository;
  friends: FriendRepository;
  panes: PaneRepository;
  wallpapers?: WallpaperLifecycleRepository;
  wsHub: RealtimeWsHub;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerTrustGrantRoutes(
  app: FastifyInstance,
  deps: TrustGrantRouteDeps,
): void {
  const grantLimiter = new SlidingWindowRateLimiter(40, 60_000);

  function verifyLinkedPane(
    paneId: string | null | undefined,
    ownerUserId: string,
    granteeUserId: string,
  ): string | null {
    if (!paneId) return null;
    const ownerMember = deps.panes.findByIdForUser(paneId, ownerUserId);
    const granteeMember = deps.panes.findByIdForUser(paneId, granteeUserId);
    if (!ownerMember || !granteeMember) {
      return 'Both users must be members of the linked Pane';
    }
    return null;
  }

  app.get(
    '/api/trust-grants',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      return reply.code(200).send({
        incomingForMyDevices: deps.trustGrants.listForOwner(userId),
        outgoingToFriends: deps.trustGrants.listForGrantee(userId),
      });
    },
  );

  app.get(
    '/api/trust-grants/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { id } = request.params as { id: string };
      const grant = deps.trustGrants.findById(id);
      if (
        !grant ||
        (grant.ownerUserId !== userId && grant.granteeUserId !== userId)
      ) {
        return reply.code(404).send({ error: 'Trust grant not found' });
      }
      if (deps.friends.isBlockedBetween(grant.ownerUserId, grant.granteeUserId)) {
        return reply.code(404).send({ error: 'Trust grant not found' });
      }
      return reply.code(200).send({ grant });
    },
  );

  // User B directly grants or re-enables persistent authorization to an accepted friend on a device
  app.post(
    '/api/trust-grants',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const ownerUserId = request.authUser!.id;
      const limit = grantLimiter.check(`grant-create:${ownerUserId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many authorization updates' });
      }

      const parsed = createDirectTrustGrantSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const device = deps.devices.findActiveRawById(parsed.data.deviceId);
      if (!device || device.user_id !== ownerUserId) {
        return reply.code(404).send({ error: 'Device not found on your account' });
      }
      if (parsed.data.granteeUserId === ownerUserId) {
        return reply
          .code(400)
          .send({ error: 'Cannot create a trust grant for yourself' });
      }
      if (!deps.friends.areFriends(ownerUserId, parsed.data.granteeUserId)) {
        return reply.code(403).send({
          error: 'You can only authorize accepted friends',
        });
      }

      const paneErr = verifyLinkedPane(
        parsed.data.linkedPaneId,
        ownerUserId,
        parsed.data.granteeUserId,
      );
      if (paneErr) {
        return reply.code(403).send({ error: paneErr });
      }

      const grant = deps.trustGrants.createDirectGrant(ownerUserId, parsed.data);
      // M-04: Never call markPendingSync on trust-grant creation — remote OS wallpaper updates
      // must only be triggered by an explicit manual Send Pane (POST /api/panes/:id/send).
      deps.wsHub.notifyTrustGrantUpdated(grant);
      deps.wsHub.notifyFriendEvent(ownerUserId, 'permission_updated', grant.granteeUserId);
      deps.wsHub.notifyFriendEvent(grant.granteeUserId, 'permission_updated', ownerUserId);
      return reply.code(201).send({ grant });
    },
  );

  // User B updates scopes, linked Pane, or pauses/resumes an authorization
  app.patch(
    '/api/trust-grants/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const ownerUserId = request.authUser!.id;
      const { id } = request.params as { id: string };

      const parsed = updateTrustGrantSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const existing = deps.trustGrants.findById(id);
      if (!existing) {
        return reply.code(404).send({ error: 'Trust grant not found' });
      }
      if (existing.ownerUserId !== ownerUserId) {
        return reply.code(403).send({
          error: 'Only the device owner can modify this authorization',
        });
      }

      const targetPaneId =
        parsed.data.linkedPaneId === undefined
          ? existing.linkedPaneId
          : parsed.data.linkedPaneId;
      const paneErr = verifyLinkedPane(
        targetPaneId,
        ownerUserId,
        existing.granteeUserId,
      );
      if (paneErr) {
        return reply.code(403).send({ error: paneErr });
      }

      const res = deps.trustGrants.updateGrant(id, ownerUserId, parsed.data);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      if (res.grant.status === 'paused' || !res.grant.allowWallpaper) {
        // M-03 + BE-7: Immediately purge queued offline wallpapers whenever paused OR allowWallpaper is disabled
        deps.wallpapers?.declinePendingFromSender(
          res.grant.ownerUserId,
          res.grant.granteeUserId,
          res.grant.deviceId,
        );
        if (res.grant.status === 'paused' || !res.grant.allowHomeStickies) {
          deps.devices.clearPendingSyncForDeviceGrant(
            res.grant.deviceId,
            res.grant.ownerUserId,
            res.grant.granteeUserId,
            res.grant.linkedPaneId,
          );
        }
      }

      deps.wsHub.notifyTrustGrantUpdated(res.grant);
      deps.wsHub.notifyFriendEvent(ownerUserId, 'permission_updated', res.grant.granteeUserId);
      deps.wsHub.notifyFriendEvent(res.grant.granteeUserId, 'permission_updated', ownerUserId);
      if (
        res.grant.status === 'paused' &&
        !deps.wsHub.hasActiveDeviceConnection(res.grant.ownerUserId, res.grant.deviceId)
      ) {
        await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
          deviceId: res.grant.deviceId,
          grantId: res.grant.id,
          reason: 'Paused by device owner',
        });
      }
      return reply.code(200).send({ grant: res.grant });
    },
  );

  // Immediate revocation by device owner (or self-removal by grantee)
  app.delete(
    '/api/trust-grants/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const actorUserId = request.authUser!.id;
      const { id } = request.params as { id: string };

      const res = deps.trustGrants.revokeGrant(id, actorUserId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      const revokeReason =
        actorUserId === res.grant.ownerUserId
          ? 'Revoked by device owner'
          : 'Removed by collaborator';

      // M-03: Scope pending decline strictly to the revoked grant's device
      deps.wallpapers?.declinePendingFromSender(
        res.grant.ownerUserId,
        res.grant.granteeUserId,
        res.grant.deviceId,
      );
      deps.devices.clearPendingSyncForDeviceGrant(
        res.grant.deviceId,
        res.grant.ownerUserId,
        res.grant.granteeUserId,
        res.grant.linkedPaneId,
      );
      deps.wsHub.notifyTrustGrantRevoked({
        grantId: res.grant.id,
        deviceId: res.grant.deviceId,
        ownerUserId: res.grant.ownerUserId,
        granteeUserId: res.grant.granteeUserId,
        reason: revokeReason,
      });
      deps.wsHub.notifyFriendEvent(
        res.grant.ownerUserId,
        'permission_updated',
        res.grant.granteeUserId,
      );
      deps.wsHub.notifyFriendEvent(
        res.grant.granteeUserId,
        'permission_updated',
        res.grant.ownerUserId,
      );

      if (!deps.wsHub.hasActiveDeviceConnection(res.grant.ownerUserId, res.grant.deviceId)) {
        await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
          deviceId: res.grant.deviceId,
          grantId: res.grant.id,
          reason: revokeReason,
        });
      }

      return reply.code(200).send({ ok: true });
    },
  );
}
