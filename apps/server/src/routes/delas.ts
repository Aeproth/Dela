import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  addDelaMemberSchema,
  appendOpsSchema,
  buildSurfaceRenderDocument,
  canDrawOnDela,
  canManageMembers,
  canModifyWallpaper,
  collectReferencedAssetIds,
  createDelaSchema,
  getVisibleCanvasObjects,
  reduceCanvasOps,
  sendDelaSchema,
  updateMyDelaPrefsSchema,
  updateDelaMemberSchema,
  updateDelaSchema,
  type CanvasOpInput,
  type DelaDetail,
  type SendDelaDeliveryStatus,
  type SendDelaDeviceOutcome,
  type SendDelaResult,
  type SurfaceRenderTarget,
} from '@dela/shared';
import type { ServerConfig } from '../config.js';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { CanvasOpRepository } from '../repositories/canvas-op-repository.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import {
  toDelaSummary,
  type DelaRepository,
  type DelaWithMemberRow,
} from '../repositories/dela-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import {
  PENDING_DELIVERY_MAX_AGE_MS,
  type WallpaperLifecycleRepository,
} from '../repositories/wallpaper-lifecycle-repository.js';
import { MultiWindowRateLimiter } from '../security/rate-limit.js';
import type { MediaStorage } from '../storage/media-storage.js';

interface DelaRouteDeps {
  config: ServerConfig;
  delas: DelaRepository;
  canvasOps: CanvasOpRepository;
  assets: AssetRepository;
  storage?: MediaStorage;
  friends: FriendRepository;
  users: UserRepository;
  devices: DeviceRepository;
  trustGrants: TrustGrantRepository;
  wallpapers?: WallpaperLifecycleRepository;
  wsHub: RealtimeWsHub;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

function toMemberPermission(row: DelaWithMemberRow) {
  return {
    role: row.member_role,
    canChangeWallpaper:
      row.member_role === 'owner' || row.member_can_change_wallpaper === 1,
  };
}

const VALID_SURFACE_TARGETS = new Set<SurfaceRenderTarget>([
  'app_canvas',
  'android_wallpaper',
  'android_sticky_widget',
  'desktop_wallpaper',
]);

function extractCanvasOpAssetIds(op: CanvasOpInput): string[] {
  const ids: string[] = [];
  if (op.opType === 'add_object') {
    const obj = op.payload.object;
    if (obj.type === 'image' && obj.assetId) {
      ids.push(obj.assetId);
    } else if (obj.type === 'sticky_note' && obj.imageAssetId) {
      ids.push(obj.imageAssetId);
    }
  } else if (op.opType === 'update_object') {
    const patch = op.payload.patch;
    if (patch.assetId) ids.push(patch.assetId);
    if (patch.imageAssetId) ids.push(patch.imageAssetId);
  }
  return ids;
}

export function registerDelaRoutes(
  app: FastifyInstance,
  deps: DelaRouteDeps,
): void {
  const sendDelaLimiter = new MultiWindowRateLimiter([
    {
      maxRequests: deps.config.sendDelaBurstMax,
      windowMs: deps.config.sendDelaBurstWindowMs,
    },
    {
      maxRequests: deps.config.sendDelaWindowMax,
      windowMs: deps.config.sendDelaWindowMs,
    },
  ]);

  function verifyAssetOwnership(assetId: string, userId: string): boolean {
    const asset = deps.assets.findById(assetId);
    if (!asset) return false;
    return asset.owner_id === userId;
  }

  function verifyCanvasAssetAllowed(
    delaId: string,
    assetId: string,
    userId: string,
  ): boolean {
    const asset = deps.assets.findById(assetId);
    if (!asset) return false;
    if (asset.owner_id === userId || deps.assets.isAssetLinkedToDela(delaId, assetId)) {
      return true;
    }
    // H-01: Only allow referencing a friend's shared wallpaper on a 1:1 Dela whose only
    // other member is that asset's owner (prevents re-sharing into group/stranger Delas).
    const delaMembers = deps.delas.listMembers(delaId);
    if (
      delaMembers.length === 2 &&
      delaMembers.some((m) => m.userId === asset.owner_id) &&
      Boolean(deps.wallpapers?.isAssetSharedByFriend(assetId, userId))
    ) {
      return true;
    }
    return false;
  }

  app.get(
    '/api/delas',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const rows = deps.delas.listForUser(request.authUser!.id);
      return reply.code(200).send({ delas: rows.map(toDelaSummary) });
    },
  );

  app.post(
    '/api/delas',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const parsed = createDelaSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const data = parsed.data;
      const userId = request.authUser!.id;
      const bgAssetId = data.backgroundAssetId ?? null;

      if (bgAssetId && !verifyAssetOwnership(bgAssetId, userId)) {
        return reply
          .code(403)
          .send({ error: 'Background asset not found or not owned by you' });
      }

      const created = deps.delas.create({
        ownerId: userId,
        title: data.title,
        kind: bgAssetId ? 'wallpaper' : data.kind,
        wallpaperTarget: data.wallpaperTarget,
        aspectRatio: data.aspectRatio,
        backgroundAssetId: bgAssetId,
        backgroundCrop: data.backgroundCrop ?? null,
      });

      const detail: DelaDetail = {
        ...toDelaSummary(created),
        ops: [],
      };
      return reply.code(201).send({ dela: detail });
    },
  );

  // Opens (or creates) the authenticated user's own personal canvas for home-screen preview & self wallpaper
  app.post(
    '/api/delas/personal',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const delaRow = deps.delas.findOrCreatePersonalDela(userId);
      const ops = deps.canvasOps.listOps(delaRow.id, 0);
      const detail: DelaDetail = {
        ...toDelaSummary(delaRow),
        ops,
      };
      return reply.code(200).send({ dela: detail });
    },
  );

  // Opens (or creates) the shared 1:1 canvas with an accepted friend
  app.post(
    '/api/delas/with-friend/:friendUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };

      if (friendUserId === userId) {
        return reply
          .code(400)
          .send({ error: 'Use /api/delas/personal to open your own canvas' });
      }
      if (!deps.friends.areFriends(userId, friendUserId)) {
        return reply
          .code(403)
          .send({ error: 'You can only open a shared Dela with accepted friends' });
      }
      const friendUser = deps.users.findById(friendUserId);
      if (!friendUser) {
        return reply.code(404).send({ error: 'Friend user not found' });
      }

      let delaRow = deps.delas.findOrCreateDirectFriendDela(
        userId,
        friendUserId,
        friendUser.display_name,
      );
      const friendSharedWallpaper =
        deps.wallpapers?.getFriendSharedWallpaper(userId, friendUserId) ?? null;

      // If this 1:1 Dela has no background or edits yet and the friend explicitly shared
      // their wallpaper, automatically load a non-destructive reference to it as the Studio base!
      if (
        friendSharedWallpaper?.sharingEnabled &&
        friendSharedWallpaper.sharedWallpaper &&
        !delaRow.background_asset_id &&
        delaRow.current_seq === 0
      ) {
        const sharedAssetId = friendSharedWallpaper.sharedWallpaper.assetId;
        deps.assets.linkAssetToDela(delaRow.id, sharedAssetId, userId);
        const seeded = deps.delas.update(delaRow.id, userId, {
          kind: 'wallpaper',
          backgroundAssetId: sharedAssetId,
        });
        if (seeded) delaRow = seeded;
      }

      const ops = deps.canvasOps.listOps(delaRow.id, 0);
      const detail: DelaDetail = {
        ...toDelaSummary(delaRow),
        ops,
      };
      return reply.code(200).send({
        dela: detail,
        friendSharedWallpaper,
      });
    },
  );

  app.get(
    '/api/delas/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { afterSeq?: string };
      const afterSeq = Math.max(0, Number.parseInt(query.afterSeq ?? '0', 10) || 0);

      const delaRow = deps.delas.findByIdForUser(id, request.authUser!.id);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const ops = deps.canvasOps.listOps(id, afterSeq);
      const detail: DelaDetail = {
        ...toDelaSummary(delaRow),
        ops,
      };
      return reply.code(200).send({ dela: detail });
    },
  );

  // Canonical SurfaceRenderDocument shared by Dela Studio, Android Wallpaper, and Android Sticky Board Widget
  app.get(
    '/api/delas/:id/surface',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { target?: string };
      const requested = (query.target ?? 'app_canvas') as SurfaceRenderTarget;
      const target: SurfaceRenderTarget = VALID_SURFACE_TARGETS.has(requested)
        ? requested
        : 'app_canvas';

      const delaRow = deps.delas.findByIdForUser(id, request.authUser!.id);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const ops = deps.canvasOps.listOps(id, 0);
      const reduced = reduceCanvasOps(id, ops);
      const summary = toDelaSummary(delaRow);
      const mergedState = {
        ...reduced,
        backgroundAssetId: reduced.backgroundAssetId ?? summary.backgroundAssetId,
        backgroundCrop: reduced.backgroundCrop ?? summary.backgroundCrop,
      };

      const referencedIds = collectReferencedAssetIds(
        mergedState,
        target !== 'android_sticky_widget',
      );
      const assetHashes: Record<string, string> = {};
      for (const assetId of referencedIds) {
        const assetRow = deps.assets.findById(assetId);
        if (assetRow?.sha256) {
          assetHashes[assetId] = assetRow.sha256;
        }
      }

      const surface = buildSurfaceRenderDocument({
        state: mergedState,
        aspectRatio: summary.aspectRatio,
        target,
        seq: summary.currentSeq,
        assetHashes,
      });

      return reply.code(200).send({ surface });
    },
  );

  app.patch(
    '/api/delas/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const parsed = updateDelaSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const patch = parsed.data;
      const perm = toMemberPermission(delaRow);

      const modifyingMetadata =
        patch.title !== undefined ||
        patch.aspectRatio !== undefined ||
        patch.wallpaperTarget !== undefined ||
        patch.kind !== undefined;
      if (modifyingMetadata && !canManageMembers(perm)) {
        return reply
          .code(403)
          .send({ error: 'Only the dela owner can change dela settings' });
      }

      const modifyingBackground =
        patch.backgroundAssetId !== undefined ||
        patch.backgroundCrop !== undefined;
      if (modifyingBackground && !canModifyWallpaper(perm)) {
        return reply
          .code(403)
          .send({ error: 'You do not have permission to change this wallpaper' });
      }

      if (
        patch.backgroundAssetId &&
        !verifyCanvasAssetAllowed(id, patch.backgroundAssetId, userId)
      ) {
        return reply
          .code(403)
          .send({ error: 'Background asset not found or not owned by you' });
      }
      if (patch.backgroundAssetId) {
        deps.assets.linkAssetToDela(id, patch.backgroundAssetId, userId);
      }

      const updated = deps.delas.update(id, userId, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      return reply.code(200).send({ dela: toDelaSummary(updated) });
    },
  );

  app.delete(
    '/api/delas/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const delaRow = deps.delas.findByIdForUser(id, request.authUser!.id);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      if (!canManageMembers(toMemberPermission(delaRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the dela owner can delete a dela' });
      }

      const members = deps.delas.listMembers(id);
      const candidateAssetIds = deps.assets.collectDelaReferencedAssetIds(id);
      deps.delas.delete(id);
      deps.assets.purgeUnreferencedAssets(candidateAssetIds);
      if (deps.storage) {
        await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
      }
      for (const m of members) {
        if (m.userId !== request.authUser!.id) {
          deps.wsHub.revokeUserFromDela(id, m.userId, 'Dela was deleted by owner');
        }
      }
      return reply.code(200).send({ ok: true });
    },
  );

  // --- Dela Sharing & Member Permissions ---

  app.get(
    '/api/delas/:id/members',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const delaRow = deps.delas.findByIdForUser(id, request.authUser!.id);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }
      const members = deps.delas.listMembers(id);
      return reply.code(200).send({ members });
    },
  );

  app.post(
    '/api/delas/:id/members',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }
      if (!canManageMembers(toMemberPermission(delaRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the dela owner can invite collaborators' });
      }

      const parsed = addDelaMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      if (parsed.data.userId === userId) {
        return reply
          .code(400)
          .send({ error: 'You already own this dela' });
      }

      if (!deps.friends.areFriends(userId, parsed.data.userId)) {
        return reply.code(403).send({
          error: 'You can only share a dela with accepted friends',
        });
      }

      const member = deps.delas.addOrUpdateMember(
        id,
        parsed.data.userId,
        parsed.data.role,
        parsed.data.canChangeWallpaper,
        userId,
      );
      if (!member) {
        return reply.code(400).send({ error: 'Unable to modify owner role' });
      }

      deps.wsHub.notifyPermissionUpdated(
        id,
        member.userId,
        member.role,
        member.canChangeWallpaper,
      );

      return reply.code(201).send({ member });
    },
  );

  app.patch(
    '/api/delas/:id/members/:targetUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id, targetUserId } = request.params as {
        id: string;
        targetUserId: string;
      };
      const userId = request.authUser!.id;
      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }
      if (!canManageMembers(toMemberPermission(delaRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the dela owner can update permissions' });
      }

      const parsed = updateDelaMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid permission update' });
      }

      const currentMember = deps.delas
        .listMembers(id)
        .find((m) => m.userId === targetUserId);
      if (!currentMember) {
        return reply.code(404).send({ error: 'Member not found on this dela' });
      }
      if (currentMember.role === 'owner') {
        return reply.code(400).send({ error: 'Cannot change owner role' });
      }

      const nextRole = parsed.data.role ?? currentMember.role;
      const nextCanWall =
        parsed.data.canChangeWallpaper ?? currentMember.canChangeWallpaper;

      const updated = deps.delas.addOrUpdateMember(
        id,
        targetUserId,
        nextRole,
        nextCanWall,
        userId,
      );
      if (!updated) {
        return reply.code(400).send({ error: 'Failed to update member' });
      }

      deps.wsHub.notifyPermissionUpdated(
        id,
        updated.userId,
        updated.role,
        updated.canChangeWallpaper,
      );

      return reply.code(200).send({ member: updated });
    },
  );

  app.delete(
    '/api/delas/:id/members/:targetUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id, targetUserId } = request.params as {
        id: string;
        targetUserId: string;
      };
      const userId = request.authUser!.id;
      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const isSelfLeave = targetUserId === userId;
      if (!isSelfLeave && !canManageMembers(toMemberPermission(delaRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the dela owner can remove other members' });
      }

      const removed = deps.delas.removeMember(id, targetUserId);
      if (!removed) {
        return reply
          .code(400)
          .send({ error: 'Member not found or cannot remove owner' });
      }

      deps.wsHub.revokeUserFromDela(
        id,
        targetUserId,
        isSelfLeave ? 'Left dela' : 'Removed by dela owner',
      );
      return reply.code(200).send({ ok: true });
    },
  );

  app.patch(
    '/api/delas/:id/my-preferences',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const parsed = updateMyDelaPrefsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid preference values' });
      }

      const updated = deps.delas.updateMemberPreferences(id, userId, parsed.data);
      if (!updated) {
        return reply.code(404).send({ error: 'Dela not found' });
      }
      return reply.code(200).send({ dela: toDelaSummary(updated) });
    },
  );

  // --- Canvas Operations (REST + Live WS Fan-Out) ---

  app.get(
    '/api/delas/:id/ops',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { afterSeq?: string };
      const afterSeq = Math.max(0, Number.parseInt(query.afterSeq ?? '0', 10) || 0);

      const delaRow = deps.delas.findByIdForUser(id, request.authUser!.id);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const ops = deps.canvasOps.listOps(id, afterSeq);
      return reply.code(200).send({ ops, currentSeq: delaRow.current_seq });
    },
  );

  app.post(
    '/api/delas/:id/ops',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const parsed = appendOpsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid canvas operation payload',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const perm = toMemberPermission(delaRow);
      const referencedCanvasAssets: string[] = [];
      for (const op of parsed.data.ops) {
        if (op.opType === 'set_background') {
          if (!canModifyWallpaper(perm)) {
            return reply
              .code(403)
              .send({ error: 'You do not have permission to change the background' });
          }
          const bgId = op.payload.backgroundAssetId;
          if (bgId) {
            const allowed =
              bgId === delaRow.background_asset_id ||
              verifyCanvasAssetAllowed(id, bgId, userId);
            if (!allowed) {
              return reply
                .code(403)
                .send({ error: 'Background asset not found or not owned by you' });
            }
            referencedCanvasAssets.push(bgId);
          }
        } else if (!canDrawOnDela(perm)) {
          return reply
            .code(403)
            .send({ error: 'You do not have permission to edit this dela' });
        } else {
          const opAssets = extractCanvasOpAssetIds(op);
          for (const assetId of opAssets) {
            if (!verifyCanvasAssetAllowed(id, assetId, userId)) {
              return reply.code(403).send({
                error: 'Referenced image asset not found or not owned by you',
              });
            }
            referencedCanvasAssets.push(assetId);
          }
        }
      }

      const result = deps.canvasOps.appendBatch(id, userId, parsed.data.ops);
      for (const assetId of referencedCanvasAssets) {
        deps.assets.linkAssetToDela(id, assetId, userId);
      }
      // Keep live in-app collaboration intact; remote OS wallpapers are ONLY updated via explicit POST /api/delas/:id/send
      deps.wsHub.broadcastDelaOps(id, result.ops, result.currentSeq);

      // Note: Do not broadcast private solo-canvas background asset IDs to friends; friends only
      // observe explicit `user_shared_wallpapers` updates or shared temporary Dela deliveries.
      return reply.code(200).send(result);
    },
  );

  // Explicit manual "Send Dela" to update a friend's OS wallpaper on their authorized device(s)
  app.post(
    '/api/delas/:id/send',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const sendLimit = sendDelaLimiter.check(`send-dela:${userId}`);
      if (!sendLimit.allowed) {
        reply.header('Retry-After', String(sendLimit.retryAfterSeconds));
        return reply.code(429).send({
          error:
            'Too many Send Dela requests. Please wait a moment before sending again.',
          retryAfterSeconds: sendLimit.retryAfterSeconds,
        });
      }

      const delaRow = deps.delas.findByIdForUser(id, userId);
      if (!delaRow) {
        return reply.code(404).send({ error: 'Dela not found' });
      }

      const perm = toMemberPermission(delaRow);
      if (!canDrawOnDela(perm) || !canModifyWallpaper(perm)) {
        return reply
          .code(403)
          .send({ error: 'You do not have permission to send this dela' });
      }

      const parsed = sendDelaSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid Send Dela payload',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const members = deps.delas.listMembers(id);
      let recipientUserId = parsed.data.recipientUserId;
      if (!recipientUserId) {
        const otherMembers = members.filter((m) => m.userId !== userId);
        if (otherMembers.length !== 1) {
          return reply.code(400).send({
            error:
              'Specify recipientUserId when sending a dela that does not have exactly one other collaborator',
          });
        }
        recipientUserId = otherMembers[0]!.userId;
      }

      if (recipientUserId === userId) {
        return reply
          .code(400)
          .send({ error: 'Cannot send a remote wallpaper to yourself' });
      }

      if (!deps.friends.areFriends(userId, recipientUserId)) {
        return reply
          .code(403)
          .send({ error: 'You can only send a Dela to accepted friends' });
      }

      const recipientUser = deps.users.findById(recipientUserId);
      if (!recipientUser) {
        return reply.code(404).send({ error: 'Recipient user not found' });
      }

      const recipientDevices = deps.devices.listForUser(recipientUserId);
      const wallpaperDevices = recipientDevices.filter(
        (d) => d.supportsWallpaper || d.supportsHomeWidgets,
      );

      // H-04: Verify device availability & pause/revoke permission BEFORE mutating any shared 1:1
      // Dela when sending from a personal canvas so paused/revoked sends never overwrite the friend's Dela.
      if (wallpaperDevices.length === 0) {
        const result: SendDelaResult = {
          status: 'no_device',
          delaId: id,
          seq: delaRow.current_seq,
          recipientUserId,
          recipientDisplayName: recipientUser.display_name,
          deliveredLiveCount: 0,
          queuedOfflineCount: 0,
          requestedApprovalCount: 0,
          devices: [],
        };
        return reply.code(200).send({ result });
      }

      const pairPermission = deps.trustGrants.getPairPermissionStatus(
        recipientUserId,
        userId,
      );
      if (pairPermission === 'paused' || pairPermission === 'revoked') {
        const blockedOutcomes: SendDelaDeviceOutcome[] = wallpaperDevices.map((dev) => ({
          deviceId: dev.id,
          deviceName: dev.deviceName,
          platform: dev.platform,
          outcome: pairPermission,
        }));
        const result: SendDelaResult = {
          status: pairPermission,
          delaId: id,
          seq: delaRow.current_seq,
          recipientUserId,
          recipientDisplayName: recipientUser.display_name,
          deliveredLiveCount: 0,
          queuedOfflineCount: 0,
          requestedApprovalCount: 0,
          devices: blockedOutcomes,
        };
        return reply.code(200).send({ result });
      }

      const ownerRestrictedBeforeSend = deps.delas.hasOwnerRestrictedMember(
        recipientUserId,
        userId,
      );
      // H-04 / C-02: Verify at least one target device is eligible to accept a wallpaper
      // BEFORE cloning a sender's private personal canvas onto the shared 1:1 friend Dela.
      const hasWallpaperEligibleDevice = wallpaperDevices.some((dev) => {
        const g = deps.trustGrants!.findExistingGrantForDeviceAndGrantee(dev.id, userId);
        if (!g) return !ownerRestrictedBeforeSend;
        return g.status === 'active' && g.allowWallpaper;
      });

      let deliveryDelaId = id;
      let deliverySeq = delaRow.current_seq;

      if (!members.some((m) => m.userId === recipientUserId) && hasWallpaperEligibleDevice) {
        // Sending from user's own private solo canvas: copy a separate snapshot into the
        // friend's shared 1:1 Dela so the sender's personal canvas stays 100% private,
        // while reusing the exact same Send Dela, trust grant, WebSocket, and FCM pipeline.
        const isPrivatePersonalCanvas =
          members.length === 1 && delaRow.owner_id === userId;
        if (!isPrivatePersonalCanvas) {
          return reply
            .code(403)
            .send({ error: 'Recipient is not a member of this dela' });
        }

        const sourceOps = deps.canvasOps.listOps(id, 0);
        const sourceReduced = reduceCanvasOps(id, sourceOps);
        const sourceSummary = toDelaSummary(delaRow);
        const sourceState = {
          ...sourceReduced,
          backgroundAssetId:
            sourceReduced.backgroundAssetId ?? sourceSummary.backgroundAssetId,
          backgroundCrop:
            sourceReduced.backgroundCrop ?? sourceSummary.backgroundCrop,
        };
        const sourceVisible = getVisibleCanvasObjects(sourceState);

        const activeGrantsForPair = deps.trustGrants.findActiveGrantsForPair(
          recipientUserId,
          userId,
        );
        const boundActiveGrant = activeGrantsForPair.find(
          (g) => g.linkedDelaId !== null,
        );
        const ownerRestrictedActor = deps.delas.hasOwnerRestrictedMember(
          recipientUserId,
          userId,
        );

        let friendDela;
        if (boundActiveGrant?.linkedDelaId) {
          const linkedRow = deps.delas.findByIdForUser(
            boundActiveGrant.linkedDelaId,
            userId,
          );
          const recipientStillInLinked = deps.delas.findByIdForUser(
            boundActiveGrant.linkedDelaId,
            recipientUserId,
          );
          if (!linkedRow || !recipientStillInLinked) {
            return reply.code(403).send({
              error:
                'You do not have permission to send content to the authorized shared dela',
            });
          }
          friendDela = linkedRow;
        } else {
          if (ownerRestrictedActor) {
            return reply.code(403).send({
              error:
                'You do not have permission to send content to this shared dela',
            });
          }
          friendDela = deps.delas.findOrCreateDirectFriendDela(
            userId,
            recipientUserId,
            recipientUser.display_name,
          );
        }

        const friendPerm = toMemberPermission(friendDela);
        if (!canDrawOnDela(friendPerm) || !canModifyWallpaper(friendPerm)) {
          return reply.code(403).send({
            error: 'You do not have permission to send content to this shared dela',
          });
        }

        // H-04 + BE-13: Check idempotency strictly across wallpaper-eligible target devices
        // (ignoring paused/wallpaper-disabled second devices that never get a temp row).
        const eligibleDevices = wallpaperDevices.filter((dev) => {
          const g = deps.trustGrants!.findExistingGrantForDeviceAndGrantee(dev.id, userId);
          if (!g) return !ownerRestrictedActor;
          return g.status === 'active' && g.allowWallpaper;
        });
        const alreadyRecordedAll =
          Boolean(parsed.data.idempotencyKey && deps.wallpapers && eligibleDevices.length > 0) &&
          eligibleDevices.every((dev) => {
            const existing = deps.wallpapers!.findByIdempotencyKey(
              parsed.data.idempotencyKey!,
              dev.id,
              userId,
              friendDela.id,
            );
            return (
              existing &&
              existing.senderUserId === userId &&
              existing.recipientUserId === recipientUserId
            );
          });

        if (alreadyRecordedAll) {
          deliveryDelaId = friendDela.id;
          deliverySeq = friendDela.current_seq;
        } else {
          const targetExistingOps = deps.canvasOps.listOps(friendDela.id, 0);
          const targetReduced = reduceCanvasOps(friendDela.id, targetExistingOps);
          const targetVisible = getVisibleCanvasObjects(targetReduced);
          const targetOrderBase = targetReduced.objectOrder.length + 1;

          const copyOps: CanvasOpInput[] = [];
          for (const existingObj of targetVisible) {
            copyOps.push({
              opId: crypto.randomUUID(),
              clientOpId: crypto.randomUUID(),
              opType: 'delete_object',
              targetObjectId: existingObj.id,
              payload: {},
            });
          }

          copyOps.push({
            opId: crypto.randomUUID(),
            clientOpId: crypto.randomUUID(),
            opType: 'set_background',
            targetObjectId: null,
            payload: {
              backgroundAssetId: sourceState.backgroundAssetId ?? null,
              backgroundCrop: sourceState.backgroundCrop ?? null,
              backgroundFilter: sourceState.backgroundFilter ?? null,
              backgroundColor: sourceState.backgroundColor ?? null,
            },
          });

          // FE-02: Re-assign monotonic explicit zIndex above targetOrderBase so cloned Personal
          // Canvas layer order never sinks behind deleted objectOrder indices on friendDela.
          sourceVisible.forEach((obj, idx) => {
            const clonedId = crypto.randomUUID();
            const clonedObject = {
              ...obj,
              id: clonedId,
              authorId: userId,
              deleted: false,
              zIndex: targetOrderBase + idx,
            };
            copyOps.push({
              opId: crypto.randomUUID(),
              clientOpId: crypto.randomUUID(),
              opType: 'add_object',
              targetObjectId: clonedId,
              payload: { object: clonedObject },
            });
          });

          const referencedAssetIds = collectReferencedAssetIds(sourceState, true);
          for (const assetId of referencedAssetIds) {
            if (verifyCanvasAssetAllowed(id, assetId, userId)) {
              deps.assets.linkAssetToDela(friendDela.id, assetId, userId);
            }
          }

          const copied = deps.canvasOps.appendBatch(friendDela.id, userId, copyOps);
          deps.wsHub.broadcastDelaOps(friendDela.id, copied.ops, copied.currentSeq);
          deliveryDelaId = friendDela.id;
          deliverySeq = copied.currentSeq;
        }
      }

      const outcomes: SendDelaDeviceOutcome[] = [];
      const handledDeviceIds = new Set<string>();
      let deliveredLiveCount = 0;
      let queuedOfflineCount = 0;
      let blockedByGrantBindingCount = 0;
      const ownerRestrictedActor = deps.delas.hasOwnerRestrictedMember(
        recipientUserId,
        userId,
      );

      if (!ownerRestrictedActor) {
        for (const dev of wallpaperDevices) {
          const existingGrant = deps.trustGrants.findExistingGrantForDeviceAndGrantee(
            dev.id,
            userId,
          );
          if (!existingGrant) {
            const provisioned = deps.trustGrants.provisionFriendGrantsForDevice(
              recipientUserId,
              dev.id,
              userId,
            );
            for (const g of provisioned) {
              deps.wsHub.notifyTrustGrantUpdated(g);
            }
          }
        }
      }

      if (deps.surfaceDispatcher) {
        const senderUser = deps.users.findById(userId);
        // Honor optional test TTL override strictly in non-production environments.
        const effectiveDurationMs =
          !deps.config.isProduction && parsed.data.durationMs !== undefined
            ? parsed.data.durationMs
            : undefined;
        const createdTempWallpapers: Array<import('@dela/shared').TemporaryWallpaperRecord> = [];
        const dispatched = await deps.surfaceDispatcher.sendDelaToAuthorizedDevices({
          delaId: deliveryDelaId,
          actorId: userId,
          senderDisplayName: senderUser?.display_name ?? 'A friend',
          recipientUserId,
          seq: deliverySeq,
          onTargetSelected: (target) => {
            // D-01: Include iOS/widget-capable targets (supports_home_widgets === 1) alongside
            // wallpaper-capable Android/Windows devices so iOS gets full sessionId, durationMs,
            // delivery expiry, and idempotencyKey deduplication.
            if (
              !deps.wallpapers ||
              (target.device.supports_wallpaper !== 1 &&
                target.device.supports_home_widgets !== 1)
            ) {
              return null;
            }
            const existingByKey = parsed.data.idempotencyKey
              ? deps.wallpapers.findByIdempotencyKey(
                  parsed.data.idempotencyKey,
                  target.device.id,
                  userId,
                  deliveryDelaId,
                )
              : null;
            if (
              existingByKey &&
              existingByKey.senderUserId === userId &&
              existingByKey.recipientUserId === recipientUserId
            ) {
              // D-02 / H-05: True idempotent deduplication across ALL states (including still-pending
              // offline sends and finalized sends) — never mutates syncUpdatedAt or fires a
              // duplicate FCM/APNs push on HTTP retry, and never reports declined/superseded as delivered.
              const deliveryExpiresAt =
                existingByKey.revertAt ??
                (Number.isFinite(Date.parse(existingByKey.createdAt))
                  ? new Date(
                      Date.parse(existingByKey.createdAt) + PENDING_DELIVERY_MAX_AGE_MS,
                    ).toISOString()
                  : null);
              const finalizedAs: 'applied' | 'declined' | 'superseded' =
                existingByKey.status === 'declined'
                  ? 'declined'
                  : existingByKey.status === 'superseded'
                    ? 'superseded'
                    : 'applied';
              return {
                id: existingByKey.id,
                version: existingByKey.version,
                originalAssetId: existingByKey.originalAssetId,
                originalWallpaperVersion: existingByKey.originalWallpaperVersion,
                durationMs: existingByKey.durationMs,
                expiresAt: deliveryExpiresAt,
                skipDispatch: true,
                alreadyPending: existingByKey.status === 'pending',
                alreadyFinalizedAs: finalizedAs,
              };
            }
            const tempRec = deps.wallpapers.createPendingForSend({
              delaId: deliveryDelaId,
              delaSeq: deliverySeq,
              senderUserId: userId,
              recipientUserId,
              deviceId: target.device.id,
              grantId: target.grantId,
              idempotencyKey: parsed.data.idempotencyKey ?? null,
              ...(effectiveDurationMs !== undefined ? { durationMs: effectiveDurationMs } : {}),
            });
            createdTempWallpapers.push(tempRec);
            const deliveryExpiresAt = Number.isFinite(Date.parse(tempRec.createdAt))
              ? new Date(
                  Date.parse(tempRec.createdAt) + PENDING_DELIVERY_MAX_AGE_MS,
                ).toISOString()
              : null;
            return {
              id: tempRec.id,
              version: tempRec.version,
              originalAssetId: tempRec.originalAssetId,
              originalWallpaperVersion: tempRec.originalWallpaperVersion,
              durationMs: tempRec.durationMs,
              expiresAt: deliveryExpiresAt,
            };
          },
        });

        for (const tempRec of createdTempWallpapers) {
          deps.wsHub.notifyTempWallpaperUpdated(
            tempRec,
            deps.wallpapers?.nowIso() ?? new Date().toISOString(),
          );
        }

        for (const item of dispatched) {
          if (
            item.target.device.supports_wallpaper !== 1 &&
            item.target.device.supports_home_widgets !== 1
          ) {
            continue;
          }
          handledDeviceIds.add(item.target.device.id);
          if (item.result.delivered) {
            deliveredLiveCount += 1;
            outcomes.push({
              deviceId: item.target.device.id,
              deviceName: item.target.device.device_name,
              platform: item.target.device.platform,
              outcome: 'sent_live',
              grantId: item.target.grantId,
              transport: item.result.provider,
              ...(item.tempWallpaper
                ? {
                    tempWallpaperId: item.tempWallpaper.id,
                    tempWallpaperVersion: item.tempWallpaper.version,
                  }
                : {}),
            });
          } else {
            queuedOfflineCount += 1;
            outcomes.push({
              deviceId: item.target.device.id,
              deviceName: item.target.device.device_name,
              platform: item.target.device.platform,
              outcome: 'queued_offline',
              grantId: item.target.grantId,
              transport: item.result.provider,
              ...(item.tempWallpaper
                ? {
                    tempWallpaperId: item.tempWallpaper.id,
                    tempWallpaperVersion: item.tempWallpaper.version,
                  }
                : {}),
            });
          }
        }
      }

      for (const dev of wallpaperDevices) {
        if (handledDeviceIds.has(dev.id)) continue;

        const existingGrant = deps.trustGrants.findExistingGrantForDeviceAndGrantee(
          dev.id,
          userId,
        );
        if (existingGrant && existingGrant.status === 'active') {
          // An active grant was excluded by findActiveTargetsForManualSend because wallpaper
          // updates are disabled on this grant (C-02), it is bound to a different Dela,
          // or the dela owner downgraded this sender's role (F-07).
          if (
            !existingGrant.allowWallpaper ||
            (existingGrant.linkedDelaId !== null &&
              existingGrant.linkedDelaId !== deliveryDelaId) ||
            (existingGrant.linkedDelaId === null && ownerRestrictedActor)
          ) {
            blockedByGrantBindingCount += 1;
            continue;
          }
        }
        if (existingGrant && existingGrant.status === 'paused') {
          outcomes.push({
            deviceId: dev.id,
            deviceName: dev.deviceName,
            platform: dev.platform,
            outcome: 'paused',
            grantId: existingGrant.id,
          });
          continue;
        }
        if (existingGrant && existingGrant.status === 'revoked') {
          outcomes.push({
            deviceId: dev.id,
            deviceName: dev.deviceName,
            platform: dev.platform,
            outcome: 'revoked',
            grantId: existingGrant.id,
          });
          continue;
        }
        if (ownerRestrictedActor) {
          blockedByGrantBindingCount += 1;
        }
      }

      if (
        blockedByGrantBindingCount > 0 &&
        deliveredLiveCount === 0 &&
        queuedOfflineCount === 0 &&
        !outcomes.some((o) => o.outcome === 'paused' || o.outcome === 'revoked')
      ) {
        return reply.code(403).send({
          error:
            'Cannot send this dela: recipient authorization is bound to a different dela or restricted by the dela owner',
        });
      }

      let status: SendDelaDeliveryStatus;
      if (deliveredLiveCount > 0) {
        status = 'sent';
      } else if (queuedOfflineCount > 0) {
        status = 'queued_offline';
      } else if (outcomes.some((o) => o.outcome === 'paused')) {
        status = 'paused';
      } else if (outcomes.some((o) => o.outcome === 'revoked')) {
        status = 'revoked';
      } else {
        status = 'no_device';
      }

      const result: SendDelaResult = {
        status,
        delaId: deliveryDelaId,
        seq: deliverySeq,
        recipientUserId,
        recipientDisplayName: recipientUser.display_name,
        deliveredLiveCount,
        queuedOfflineCount,
        requestedApprovalCount: 0,
        devices: outcomes,
      };
      return reply.code(200).send({ result });
    },
  );
}
