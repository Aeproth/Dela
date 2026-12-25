import type { FastifyInstance } from 'fastify';
import {
  blockUserSchema,
  createInviteCodeSchema,
  createReportSchema,
  redeemInviteCodeSchema,
  sendFriendRequestSchema,
  updateFriendWallpaperPermissionSchema,
} from '@pane/shared';
import type { ServerConfig } from '../config.js';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import type { WallpaperLifecycleRepository } from '../repositories/wallpaper-lifecycle-repository.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import { resolveSafeClientIp } from '../security/trust-proxy.js';

interface FriendRouteDeps {
  config?: Pick<
    ServerConfig,
    | 'userSearchRateLimitMax'
    | 'userSearchRateLimitWindowMs'
    | 'inviteCreateRateLimitMax'
    | 'inviteCreateRateLimitWindowMs'
    | 'inviteRedeemRateLimitMax'
    | 'inviteRedeemRateLimitWindowMs'
  >;
  friends: FriendRepository;
  devices?: DeviceRepository;
  trustGrants?: TrustGrantRepository;
  wallpapers?: WallpaperLifecycleRepository;
  wsHub: RealtimeWsHub;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerFriendRoutes(
  app: FastifyInstance,
  deps: FriendRouteDeps,
): void {
  const socialLimiter = new SlidingWindowRateLimiter(60, 60_000);
  const searchUserLimiter = new SlidingWindowRateLimiter(
    deps.config?.userSearchRateLimitMax ?? 30,
    deps.config?.userSearchRateLimitWindowMs ?? 60_000,
  );
  const searchIpLimiter = new SlidingWindowRateLimiter(
    (deps.config?.userSearchRateLimitMax ?? 30) * 2,
    deps.config?.userSearchRateLimitWindowMs ?? 60_000,
  );
  const inviteCreateUserLimiter = new SlidingWindowRateLimiter(
    deps.config?.inviteCreateRateLimitMax ?? 10,
    deps.config?.inviteCreateRateLimitWindowMs ?? 15 * 60_000,
  );
  const inviteCreateIpLimiter = new SlidingWindowRateLimiter(
    (deps.config?.inviteCreateRateLimitMax ?? 10) * 2,
    deps.config?.inviteCreateRateLimitWindowMs ?? 15 * 60_000,
  );
  const inviteRedeemUserLimiter = new SlidingWindowRateLimiter(
    deps.config?.inviteRedeemRateLimitMax ?? 10,
    deps.config?.inviteRedeemRateLimitWindowMs ?? 15 * 60_000,
  );
  const inviteRedeemIpLimiter = new SlidingWindowRateLimiter(
    Math.ceil((deps.config?.inviteRedeemRateLimitMax ?? 10) * 1.5),
    deps.config?.inviteRedeemRateLimitWindowMs ?? 15 * 60_000,
  );
  const reportUserLimiter = new SlidingWindowRateLimiter(10, 15 * 60_000);

  app.get(
    '/api/users/search',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const clientIp = resolveSafeClientIp(request);
      const userLimit = searchUserLimiter.check(`search-user:${userId}`);
      if (!userLimit.allowed) {
        reply.header('Retry-After', String(userLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many search requests. Try again shortly.' });
      }
      const ipLimit = searchIpLimiter.check(`search-ip:${clientIp}`);
      if (!ipLimit.allowed) {
        reply.header('Retry-After', String(ipLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many search requests. Try again shortly.' });
      }

      const rawQuery = (request.query as { q?: string }).q ?? '';
      const cleaned = rawQuery.trim().replace(/^@/, '').slice(0, 64);
      if (cleaned.length < 2) {
        return reply.code(200).send({ users: [] });
      }
      const users = deps.friends.searchUsers(cleaned, userId);
      return reply.code(200).send({ users });
    },
  );

  app.get(
    '/api/friends',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const overview = deps.friends.getOverview(request.authUser!.id);
      return reply.code(200).send(overview);
    },
  );

  app.post(
    '/api/friends/requests',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const limit = socialLimiter.check(`freq:${request.authUser!.id}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many friend requests' });
      }

      const parsed = sendFriendRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const result = deps.friends.sendRequest(
        request.authUser!.id,
        parsed.data.targetUserId,
      );
      if (!result.ok) {
        return reply.code(result.code).send({ error: result.error });
      }

      if (result.status === 'accepted' && deps.trustGrants) {
        const grants = deps.trustGrants.grantMutualAccessForFriends(
          request.authUser!.id,
          parsed.data.targetUserId,
        );
        for (const g of grants) {
          deps.wsHub.notifyTrustGrantUpdated(g);
        }
      }

      deps.wsHub.notifyFriendEvent(
        parsed.data.targetUserId,
        result.status === 'accepted' ? 'request_accepted' : 'request_received',
        request.authUser!.id,
      );
      if (result.status === 'accepted') {
        deps.wsHub.notifyFriendEvent(
          request.authUser!.id,
          'request_accepted',
          parsed.data.targetUserId,
        );
      }

      return reply.code(201).send({
        friendshipId: result.friendshipId,
        status: result.status,
      });
    },
  );

  app.post(
    '/api/friends/requests/:id/accept',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const acceptorId = request.authUser!.id;
      const result = deps.friends.respondToRequest(id, acceptorId, 'accept');
      if (!result.ok) {
        return reply.code(result.code).send({ error: result.error });
      }

      // Single-step mutual approval: accepting a friend request immediately grants
      // mutual wallpaper & home sticky sharing permissions across all active devices.
      const grants = deps.trustGrants
        ? deps.trustGrants.grantMutualAccessForFriends(acceptorId, result.requesterId)
        : [];
      for (const g of grants) {
        deps.wsHub.notifyTrustGrantUpdated(g);
      }

      deps.wsHub.notifyFriendEvent(result.requesterId, 'request_accepted', acceptorId);
      deps.wsHub.notifyFriendEvent(acceptorId, 'request_accepted', result.requesterId);
      return reply.code(200).send({
        ok: true,
        status: result.status,
        mutualWallpaperSharingGranted: true,
      });
    },
  );

  app.post(
    '/api/friends/requests/:id/decline',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const result = deps.friends.respondToRequest(id, userId, 'decline');
      if (!result.ok) {
        return reply.code(result.code).send({ error: result.error });
      }
      deps.wsHub.notifyFriendEvent(result.requesterId, 'request_declined', userId);
      deps.wsHub.notifyFriendEvent(userId, 'request_declined', result.requesterId);
      return reply.code(200).send({ ok: true, status: result.status });
    },
  );

  app.delete(
    '/api/friends/requests/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const result = deps.friends.cancelRequest(id, userId);
      if (!result.ok) {
        return reply.code(result.code).send({ error: result.error });
      }
      deps.wsHub.notifyFriendEvent(result.addresseeId, 'request_declined', userId);
      deps.wsHub.notifyFriendEvent(userId, 'request_declined', result.addresseeId);
      return reply.code(200).send({ ok: true });
    },
  );

  // Per-friend wallpaper-sharing control: pause, resume ('active'), or revoke (keeps friendship intact!)
  app.patch(
    '/api/friends/:friendUserId/wallpaper-permission',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const ownerUserId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };
      const limit = socialLimiter.check(`fwp:${ownerUserId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many permission updates' });
      }

      const parsed = updateFriendWallpaperPermissionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      if (!deps.friends.areFriends(ownerUserId, friendUserId)) {
        return reply.code(403).send({
          error: 'You can only manage wallpaper permissions for accepted friends',
        });
      }
      if (!deps.trustGrants) {
        return reply.code(500).send({ error: 'Permission manager unavailable' });
      }

      const res = deps.trustGrants.setFriendWallpaperPermission(
        ownerUserId,
        friendUserId,
        parsed.data.status,
      );

      let clearedPendingCount = 0;
      if (parsed.data.status === 'paused' || parsed.data.status === 'revoked') {
        // Deterministic queued-update handling: cancel all undelivered queued updates from this friend
        // so neither offline reconnects nor a future resume will apply stale blocked/paused Panes.
        const declinedTemp =
          deps.wallpapers?.declinePendingFromSender(ownerUserId, friendUserId) ?? 0;
        const clearedSync =
          deps.devices?.clearPendingSyncForPair(ownerUserId, friendUserId) ?? 0;
        clearedPendingCount = Math.max(declinedTemp, clearedSync);
      }

      for (const grant of res.updatedGrants) {
        deps.wsHub.notifyTrustGrantUpdated(grant);
        if (
          parsed.data.status === 'paused' &&
          !deps.wsHub.hasActiveDeviceConnection(ownerUserId, grant.deviceId)
        ) {
          await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
            deviceId: grant.deviceId,
            grantId: grant.id,
            reason: 'Wallpaper sharing paused by device owner',
          });
        }
      }

      for (const rev of res.revokedGrants) {
        deps.wsHub.notifyTrustGrantRevoked({
          ...rev,
          reason: 'Wallpaper sharing revoked by device owner',
        });
        if (!deps.wsHub.hasActiveDeviceConnection(rev.ownerUserId, rev.deviceId)) {
          await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
            deviceId: rev.deviceId,
            grantId: rev.grantId,
            reason: 'Wallpaper sharing revoked by device owner',
          });
        }
      }

      deps.wsHub.notifyFriendEvent(ownerUserId, 'permission_updated', friendUserId);
      deps.wsHub.notifyFriendEvent(friendUserId, 'permission_updated', ownerUserId);

      return reply.code(200).send({
        ok: true,
        friendUserId,
        status: res.status,
        clearedPendingCount,
        grants: res.updatedGrants,
      });
    },
  );

  app.delete(
    '/api/friends/:friendUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { friendUserId } = request.params as { friendUserId: string };
      const userId = request.authUser!.id;
      const res = deps.friends.removeFriend(userId, friendUserId);
      if (!res.removed) {
        return reply.code(404).send({ error: 'Friendship not found' });
      }

      for (const paneId of res.revokedPaneIdsForFriend) {
        deps.wsHub.revokeUserFromPane(paneId, friendUserId, 'Friendship ended');
      }
      for (const paneId of res.revokedPaneIdsForUser) {
        deps.wsHub.revokeUserFromPane(paneId, userId, 'Friendship ended');
      }
      // Decline pending deliveries & clear pending sync BEFORE awaiting external FCM HTTP calls
      // so a race during revocation push can never confirm-apply a pending wallpaper.
      deps.wallpapers?.declinePendingFromSender(userId, friendUserId);
      deps.wallpapers?.declinePendingFromSender(friendUserId, userId);
      deps.devices?.clearPendingSyncForPair(userId, friendUserId);
      deps.devices?.clearPendingSyncForPair(friendUserId, userId);
      if (deps.trustGrants) {
        const revokedGrants = deps.trustGrants.revokeAllBetweenUsers(
          userId,
          friendUserId,
        );
        for (const g of revokedGrants) {
          deps.wsHub.notifyTrustGrantRevoked({
            ...g,
            reason: 'Friendship ended',
          });
          if (!deps.wsHub.hasActiveDeviceConnection(g.ownerUserId, g.deviceId)) {
            await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
              deviceId: g.deviceId,
              grantId: g.grantId,
              reason: 'Friendship ended',
            });
          }
        }
      }
      deps.wsHub.notifyFriendEvent(friendUserId, 'friend_removed', userId);
      deps.wsHub.notifyFriendEvent(userId, 'friend_removed', friendUserId);

      return reply.code(200).send({ ok: true });
    },
  );

  app.post(
    '/api/friends/invites',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const clientIp = resolveSafeClientIp(request);
      const userLimit = inviteCreateUserLimiter.check(`inv-create-user:${userId}`);
      if (!userLimit.allowed) {
        reply.header('Retry-After', String(userLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many invite codes created. Try again later.' });
      }
      const ipLimit = inviteCreateIpLimiter.check(`inv-create-ip:${clientIp}`);
      if (!ipLimit.allowed) {
        reply.header('Retry-After', String(ipLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many invite codes created. Try again later.' });
      }

      const parsed = createInviteCodeSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid invite parameters' });
      }
      const invite = deps.friends.createInviteCode(
        userId,
        parsed.data.maxUses,
        parsed.data.expiresInHours,
      );
      return reply.code(201).send({ invite });
    },
  );

  app.post(
    '/api/friends/invites/redeem',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const clientIp = resolveSafeClientIp(request);
      const userLimit = inviteRedeemUserLimiter.check(`inv-redeem-user:${userId}`);
      if (!userLimit.allowed) {
        reply.header('Retry-After', String(userLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many invite redemption attempts. Try again later.' });
      }
      const ipLimit = inviteRedeemIpLimiter.check(`inv-redeem-ip:${clientIp}`);
      if (!ipLimit.allowed) {
        reply.header('Retry-After', String(ipLimit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many invite redemption attempts. Try again later.' });
      }

      const parsed = redeemInviteCodeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid invite code format' });
      }
      const res = deps.friends.redeemInviteCode(
        parsed.data.code,
        userId,
      );
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      if (deps.trustGrants) {
        const grants = deps.trustGrants.grantMutualAccessForFriends(
          res.creatorId,
          userId,
        );
        for (const g of grants) {
          deps.wsHub.notifyTrustGrantUpdated(g);
        }
      }
      deps.wsHub.notifyFriendEvent(
        res.creatorId,
        'request_accepted',
        userId,
      );
      deps.wsHub.notifyFriendEvent(
        userId,
        'request_accepted',
        res.creatorId,
      );
      return reply.code(200).send({
        ok: true,
        friendshipId: res.friendshipId,
        mutualWallpaperSharingGranted: true,
      });
    },
  );

  app.post(
    '/api/users/block',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const parsed = blockUserSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }
      const userId = request.authUser!.id;
      const targetId = parsed.data.userId;
      const res = deps.friends.blockUser(userId, targetId);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      // Immediately revoke all live WebSocket pane sessions in both directions
      for (const paneId of res.revokedPaneIdsForBlocked) {
        deps.wsHub.revokeUserFromPane(paneId, targetId, 'Access revoked');
      }
      for (const paneId of res.revokedPaneIdsForBlocker) {
        deps.wsHub.revokeUserFromPane(paneId, userId, 'Access revoked');
      }
      // Decline pending deliveries & clear pending sync BEFORE awaiting external FCM HTTP calls
      // so a blocked sender's queued wallpaper cannot confirm-apply during FCM timeout.
      deps.wallpapers?.declinePendingFromSender(userId, targetId);
      deps.wallpapers?.declinePendingFromSender(targetId, userId);
      deps.devices?.clearPendingSyncForPair(userId, targetId);
      deps.devices?.clearPendingSyncForPair(targetId, userId);
      if (deps.trustGrants) {
        const revokedGrants = deps.trustGrants.revokeAllBetweenUsers(
          userId,
          targetId,
        );
        for (const g of revokedGrants) {
          deps.wsHub.notifyTrustGrantRevoked({
            ...g,
            reason: 'User blocked',
          });
          if (!deps.wsHub.hasActiveDeviceConnection(g.ownerUserId, g.deviceId)) {
            await deps.surfaceDispatcher?.notifyTrustGrantRevoked({
              deviceId: g.deviceId,
              grantId: g.grantId,
              reason: 'User blocked',
            });
          }
        }
      }
      return reply.code(200).send({ ok: true });
    },
  );

  app.delete(
    '/api/users/block/:userId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { userId: blockedId } = request.params as { userId: string };
      deps.friends.unblockUser(request.authUser!.id, blockedId);
      return reply.code(200).send({ ok: true });
    },
  );

  app.post(
    '/api/reports',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const limit = reportUserLimiter.check(`report:${userId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many reports submitted. Try again later.' });
      }

      const parsed = createReportSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }
      if (parsed.data.reportedUserId === request.authUser!.id) {
        return reply.code(400).send({ error: 'You cannot report yourself' });
      }
      if (!deps.friends.userExists(parsed.data.reportedUserId)) {
        return reply.code(404).send({ error: 'Reported user not found' });
      }
      const report = deps.friends.createReport(request.authUser!.id, parsed.data);
      return reply.code(201).send({ report });
    },
  );
}
