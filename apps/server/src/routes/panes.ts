import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  addPaneMemberSchema,
  appendOpsSchema,
  buildSurfaceRenderDocument,
  canDrawOnPane,
  canManageMembers,
  canModifyWallpaper,
  collectReferencedAssetIds,
  createPaneSchema,
  getVisibleCanvasObjects,
  reduceCanvasOps,
  sendPaneSchema,
  updateMyPanePrefsSchema,
  updatePaneMemberSchema,
  updatePaneSchema,
  type CanvasOpInput,
  type PaneDetail,
  type SendPaneDeliveryStatus,
  type SendPaneDeviceOutcome,
  type SendPaneResult,
  type SurfaceRenderTarget,
} from '@pane/shared';
import type { ServerConfig } from '../config.js';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { CanvasOpRepository } from '../repositories/canvas-op-repository.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import {
  toPaneSummary,
  type PaneRepository,
  type PaneWithMemberRow,
} from '../repositories/pane-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import {
  PENDING_DELIVERY_MAX_AGE_MS,
  type WallpaperLifecycleRepository,
} from '../repositories/wallpaper-lifecycle-repository.js';
import { MultiWindowRateLimiter } from '../security/rate-limit.js';
import type { MediaStorage } from '../storage/media-storage.js';

interface PaneRouteDeps {
  config: ServerConfig;
  panes: PaneRepository;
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

function toMemberPermission(row: PaneWithMemberRow) {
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

export function registerPaneRoutes(
  app: FastifyInstance,
  deps: PaneRouteDeps,
): void {
  const sendPaneLimiter = new MultiWindowRateLimiter([
    {
      maxRequests: deps.config.sendPaneBurstMax,
      windowMs: deps.config.sendPaneBurstWindowMs,
    },
    {
      maxRequests: deps.config.sendPaneWindowMax,
      windowMs: deps.config.sendPaneWindowMs,
    },
  ]);

  function verifyAssetOwnership(assetId: string, userId: string): boolean {
    const asset = deps.assets.findById(assetId);
    if (!asset) return false;
    return asset.owner_id === userId;
  }

  function verifyCanvasAssetAllowed(
    paneId: string,
    assetId: string,
    userId: string,
  ): boolean {
    const asset = deps.assets.findById(assetId);
    if (!asset) return false;
    if (asset.owner_id === userId || deps.assets.isAssetLinkedToPane(paneId, assetId)) {
      return true;
    }
    // H-01: Only allow referencing a friend's shared wallpaper on a 1:1 Pane whose only
    // other member is that asset's owner (prevents re-sharing into group/stranger Panes).
    const paneMembers = deps.panes.listMembers(paneId);
    if (
      paneMembers.length === 2 &&
      paneMembers.some((m) => m.userId === asset.owner_id) &&
      Boolean(deps.wallpapers?.isAssetSharedByFriend(assetId, userId))
    ) {
      return true;
    }
    return false;
  }

  app.get(
    '/api/panes',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const rows = deps.panes.listForUser(request.authUser!.id);
      return reply.code(200).send({ panes: rows.map(toPaneSummary) });
    },
  );

  app.post(
    '/api/panes',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const parsed = createPaneSchema.safeParse(request.body ?? {});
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

      const created = deps.panes.create({
        ownerId: userId,
        title: data.title,
        kind: bgAssetId ? 'wallpaper' : data.kind,
        wallpaperTarget: data.wallpaperTarget,
        aspectRatio: data.aspectRatio,
        backgroundAssetId: bgAssetId,
        backgroundCrop: data.backgroundCrop ?? null,
      });

      const detail: PaneDetail = {
        ...toPaneSummary(created),
        ops: [],
      };
      return reply.code(201).send({ pane: detail });
    },
  );

  // Opens (or creates) the authenticated user's own personal canvas for home-screen preview & self wallpaper
  app.post(
    '/api/panes/personal',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const paneRow = deps.panes.findOrCreatePersonalPane(userId);
      const ops = deps.canvasOps.listOps(paneRow.id, 0);
      const detail: PaneDetail = {
        ...toPaneSummary(paneRow),
        ops,
      };
      return reply.code(200).send({ pane: detail });
    },
  );

  // Opens (or creates) the shared 1:1 canvas with an accepted friend
  app.post(
    '/api/panes/with-friend/:friendUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { friendUserId } = request.params as { friendUserId: string };

      if (friendUserId === userId) {
        return reply
          .code(400)
          .send({ error: 'Use /api/panes/personal to open your own canvas' });
      }
      if (!deps.friends.areFriends(userId, friendUserId)) {
        return reply
          .code(403)
          .send({ error: 'You can only open a shared Pane with accepted friends' });
      }
      const friendUser = deps.users.findById(friendUserId);
      if (!friendUser) {
        return reply.code(404).send({ error: 'Friend user not found' });
      }

      let paneRow = deps.panes.findOrCreateDirectFriendPane(
        userId,
        friendUserId,
        friendUser.display_name,
      );
      const friendSharedWallpaper =
        deps.wallpapers?.getFriendSharedWallpaper(userId, friendUserId) ?? null;

      // If this 1:1 Pane has no background or edits yet and the friend explicitly shared
      // their wallpaper, automatically load a non-destructive reference to it as the Studio base!
      if (
        friendSharedWallpaper?.sharingEnabled &&
        friendSharedWallpaper.sharedWallpaper &&
        !paneRow.background_asset_id &&
        paneRow.current_seq === 0
      ) {
        const sharedAssetId = friendSharedWallpaper.sharedWallpaper.assetId;
        deps.assets.linkAssetToPane(paneRow.id, sharedAssetId, userId);
        const seeded = deps.panes.update(paneRow.id, userId, {
          kind: 'wallpaper',
          backgroundAssetId: sharedAssetId,
        });
        if (seeded) paneRow = seeded;
      }

      const ops = deps.canvasOps.listOps(paneRow.id, 0);
      const detail: PaneDetail = {
        ...toPaneSummary(paneRow),
        ops,
      };
      return reply.code(200).send({
        pane: detail,
        friendSharedWallpaper,
      });
    },
  );

  app.get(
    '/api/panes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { afterSeq?: string };
      const afterSeq = Math.max(0, Number.parseInt(query.afterSeq ?? '0', 10) || 0);

      const paneRow = deps.panes.findByIdForUser(id, request.authUser!.id);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const ops = deps.canvasOps.listOps(id, afterSeq);
      const detail: PaneDetail = {
        ...toPaneSummary(paneRow),
        ops,
      };
      return reply.code(200).send({ pane: detail });
    },
  );

  // Canonical SurfaceRenderDocument shared by Pane Studio, Android Wallpaper, and Android Sticky Board Widget
  app.get(
    '/api/panes/:id/surface',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { target?: string };
      const requested = (query.target ?? 'app_canvas') as SurfaceRenderTarget;
      const target: SurfaceRenderTarget = VALID_SURFACE_TARGETS.has(requested)
        ? requested
        : 'app_canvas';

      const paneRow = deps.panes.findByIdForUser(id, request.authUser!.id);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const ops = deps.canvasOps.listOps(id, 0);
      const reduced = reduceCanvasOps(id, ops);
      const summary = toPaneSummary(paneRow);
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
    '/api/panes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const parsed = updatePaneSchema.safeParse(request.body);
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
      const perm = toMemberPermission(paneRow);

      const modifyingMetadata =
        patch.title !== undefined ||
        patch.aspectRatio !== undefined ||
        patch.wallpaperTarget !== undefined ||
        patch.kind !== undefined;
      if (modifyingMetadata && !canManageMembers(perm)) {
        return reply
          .code(403)
          .send({ error: 'Only the pane owner can change pane settings' });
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
        deps.assets.linkAssetToPane(id, patch.backgroundAssetId, userId);
      }

      const updated = deps.panes.update(id, userId, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      return reply.code(200).send({ pane: toPaneSummary(updated) });
    },
  );

  app.delete(
    '/api/panes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const paneRow = deps.panes.findByIdForUser(id, request.authUser!.id);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      if (!canManageMembers(toMemberPermission(paneRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the pane owner can delete a pane' });
      }

      const members = deps.panes.listMembers(id);
      const candidateAssetIds = deps.assets.collectPaneReferencedAssetIds(id);
      deps.panes.delete(id);
      deps.assets.purgeUnreferencedAssets(candidateAssetIds);
      if (deps.storage) {
        await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
      }
      for (const m of members) {
        if (m.userId !== request.authUser!.id) {
          deps.wsHub.revokeUserFromPane(id, m.userId, 'Pane was deleted by owner');
        }
      }
      return reply.code(200).send({ ok: true });
    },
  );

  // --- Pane Sharing & Member Permissions ---

  app.get(
    '/api/panes/:id/members',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const paneRow = deps.panes.findByIdForUser(id, request.authUser!.id);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }
      const members = deps.panes.listMembers(id);
      return reply.code(200).send({ members });
    },
  );

  app.post(
    '/api/panes/:id/members',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }
      if (!canManageMembers(toMemberPermission(paneRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the pane owner can invite collaborators' });
      }

      const parsed = addPaneMemberSchema.safeParse(request.body);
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
          .send({ error: 'You already own this pane' });
      }

      if (!deps.friends.areFriends(userId, parsed.data.userId)) {
        return reply.code(403).send({
          error: 'You can only share a pane with accepted friends',
        });
      }

      const member = deps.panes.addOrUpdateMember(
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
    '/api/panes/:id/members/:targetUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id, targetUserId } = request.params as {
        id: string;
        targetUserId: string;
      };
      const userId = request.authUser!.id;
      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }
      if (!canManageMembers(toMemberPermission(paneRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the pane owner can update permissions' });
      }

      const parsed = updatePaneMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid permission update' });
      }

      const currentMember = deps.panes
        .listMembers(id)
        .find((m) => m.userId === targetUserId);
      if (!currentMember) {
        return reply.code(404).send({ error: 'Member not found on this pane' });
      }
      if (currentMember.role === 'owner') {
        return reply.code(400).send({ error: 'Cannot change owner role' });
      }

      const nextRole = parsed.data.role ?? currentMember.role;
      const nextCanWall =
        parsed.data.canChangeWallpaper ?? currentMember.canChangeWallpaper;

      const updated = deps.panes.addOrUpdateMember(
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
    '/api/panes/:id/members/:targetUserId',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id, targetUserId } = request.params as {
        id: string;
        targetUserId: string;
      };
      const userId = request.authUser!.id;
      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const isSelfLeave = targetUserId === userId;
      if (!isSelfLeave && !canManageMembers(toMemberPermission(paneRow))) {
        return reply
          .code(403)
          .send({ error: 'Only the pane owner can remove other members' });
      }

      const removed = deps.panes.removeMember(id, targetUserId);
      if (!removed) {
        return reply
          .code(400)
          .send({ error: 'Member not found or cannot remove owner' });
      }

      deps.wsHub.revokeUserFromPane(
        id,
        targetUserId,
        isSelfLeave ? 'Left pane' : 'Removed by pane owner',
      );
      return reply.code(200).send({ ok: true });
    },
  );

  app.patch(
    '/api/panes/:id/my-preferences',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;
      const parsed = updateMyPanePrefsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid preference values' });
      }

      const updated = deps.panes.updateMemberPreferences(id, userId, parsed.data);
      if (!updated) {
        return reply.code(404).send({ error: 'Pane not found' });
      }
      return reply.code(200).send({ pane: toPaneSummary(updated) });
    },
  );

  // --- Canvas Operations (REST + Live WS Fan-Out) ---

  app.get(
    '/api/panes/:id/ops',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { afterSeq?: string };
      const afterSeq = Math.max(0, Number.parseInt(query.afterSeq ?? '0', 10) || 0);

      const paneRow = deps.panes.findByIdForUser(id, request.authUser!.id);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const ops = deps.canvasOps.listOps(id, afterSeq);
      return reply.code(200).send({ ops, currentSeq: paneRow.current_seq });
    },
  );

  app.post(
    '/api/panes/:id/ops',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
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

      const perm = toMemberPermission(paneRow);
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
              bgId === paneRow.background_asset_id ||
              verifyCanvasAssetAllowed(id, bgId, userId);
            if (!allowed) {
              return reply
                .code(403)
                .send({ error: 'Background asset not found or not owned by you' });
            }
            referencedCanvasAssets.push(bgId);
          }
        } else if (!canDrawOnPane(perm)) {
          return reply
            .code(403)
            .send({ error: 'You do not have permission to edit this pane' });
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
        deps.assets.linkAssetToPane(id, assetId, userId);
      }
      // Keep live in-app collaboration intact; remote OS wallpapers are ONLY updated via explicit POST /api/panes/:id/send
      deps.wsHub.broadcastPaneOps(id, result.ops, result.currentSeq);

      // Note: Do not broadcast private solo-canvas background asset IDs to friends; friends only
      // observe explicit `user_shared_wallpapers` updates or shared temporary Pane deliveries.
      return reply.code(200).send(result);
    },
  );

  // Explicit manual "Send Pane" to update a friend's OS wallpaper on their authorized device(s)
  app.post(
    '/api/panes/:id/send',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.authUser!.id;

      const sendLimit = sendPaneLimiter.check(`send-pane:${userId}`);
      if (!sendLimit.allowed) {
        reply.header('Retry-After', String(sendLimit.retryAfterSeconds));
        return reply.code(429).send({
          error:
            'Too many Send Pane requests. Please wait a moment before sending again.',
          retryAfterSeconds: sendLimit.retryAfterSeconds,
        });
      }

      const paneRow = deps.panes.findByIdForUser(id, userId);
      if (!paneRow) {
        return reply.code(404).send({ error: 'Pane not found' });
      }

      const perm = toMemberPermission(paneRow);
      if (!canDrawOnPane(perm) || !canModifyWallpaper(perm)) {
        return reply
          .code(403)
          .send({ error: 'You do not have permission to send this pane' });
      }

      const parsed = sendPaneSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid Send Pane payload',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const members = deps.panes.listMembers(id);
      let recipientUserId = parsed.data.recipientUserId;
      if (!recipientUserId) {
        const otherMembers = members.filter((m) => m.userId !== userId);
        if (otherMembers.length !== 1) {
          return reply.code(400).send({
            error:
              'Specify recipientUserId when sending a pane that does not have exactly one other collaborator',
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
          .send({ error: 'You can only send a Pane to accepted friends' });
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
      // Pane when sending from a personal canvas so paused/revoked sends never overwrite the friend's Pane.
      if (wallpaperDevices.length === 0) {
        const result: SendPaneResult = {
          status: 'no_device',
          paneId: id,
          seq: paneRow.current_seq,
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
        const blockedOutcomes: SendPaneDeviceOutcome[] = wallpaperDevices.map((dev) => ({
          deviceId: dev.id,
          deviceName: dev.deviceName,
          platform: dev.platform,
          outcome: pairPermission,
        }));
        const result: SendPaneResult = {
          status: pairPermission,
          paneId: id,
          seq: paneRow.current_seq,
          recipientUserId,
          recipientDisplayName: recipientUser.display_name,
          deliveredLiveCount: 0,
          queuedOfflineCount: 0,
          requestedApprovalCount: 0,
          devices: blockedOutcomes,
        };
        return reply.code(200).send({ result });
      }

      const ownerRestrictedBeforeSend = deps.panes.hasOwnerRestrictedMember(
        recipientUserId,
        userId,
      );
      // H-04 / C-02: Verify at least one target device is eligible to accept a wallpaper
      // BEFORE cloning a sender's private personal canvas onto the shared 1:1 friend Pane.
      const hasWallpaperEligibleDevice = wallpaperDevices.some((dev) => {
        const g = deps.trustGrants!.findExistingGrantForDeviceAndGrantee(dev.id, userId);
        if (!g) return !ownerRestrictedBeforeSend;
        return g.status === 'active' && g.allowWallpaper;
      });

      let deliveryPaneId = id;
      let deliverySeq = paneRow.current_seq;

      if (!members.some((m) => m.userId === recipientUserId) && hasWallpaperEligibleDevice) {
        // Sending from user's own private solo canvas: copy a separate snapshot into the
        // friend's shared 1:1 Pane so the sender's personal canvas stays 100% private,
        // while reusing the exact same Send Pane, trust grant, WebSocket, and FCM pipeline.
        const isPrivatePersonalCanvas =
          members.length === 1 && paneRow.owner_id === userId;
        if (!isPrivatePersonalCanvas) {
          return reply
            .code(403)
            .send({ error: 'Recipient is not a member of this pane' });
        }

        const sourceOps = deps.canvasOps.listOps(id, 0);
        const sourceReduced = reduceCanvasOps(id, sourceOps);
        const sourceSummary = toPaneSummary(paneRow);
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
          (g) => g.linkedPaneId !== null,
        );
        const ownerRestrictedActor = deps.panes.hasOwnerRestrictedMember(
          recipientUserId,
          userId,
        );

        let friendPane;
        if (boundActiveGrant?.linkedPaneId) {
          const linkedRow = deps.panes.findByIdForUser(
            boundActiveGrant.linkedPaneId,
            userId,
          );
          const recipientStillInLinked = deps.panes.findByIdForUser(
            boundActiveGrant.linkedPaneId,
            recipientUserId,
          );
          if (!linkedRow || !recipientStillInLinked) {
            return reply.code(403).send({
              error:
                'You do not have permission to send content to the authorized shared pane',
            });
          }
          friendPane = linkedRow;
        } else {
          if (ownerRestrictedActor) {
            return reply.code(403).send({
              error:
                'You do not have permission to send content to this shared pane',
            });
          }
          friendPane = deps.panes.findOrCreateDirectFriendPane(
            userId,
            recipientUserId,
            recipientUser.display_name,
          );
        }

        const friendPerm = toMemberPermission(friendPane);
        if (!canDrawOnPane(friendPerm) || !canModifyWallpaper(friendPerm)) {
          return reply.code(403).send({
            error: 'You do not have permission to send content to this shared pane',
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
              friendPane.id,
            );
            return (
              existing &&
              existing.senderUserId === userId &&
              existing.recipientUserId === recipientUserId
            );
          });

        if (alreadyRecordedAll) {
          deliveryPaneId = friendPane.id;
          deliverySeq = friendPane.current_seq;
        } else {
          const targetExistingOps = deps.canvasOps.listOps(friendPane.id, 0);
          const targetReduced = reduceCanvasOps(friendPane.id, targetExistingOps);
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
          // Canvas layer order never sinks behind deleted objectOrder indices on friendPane.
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
              deps.assets.linkAssetToPane(friendPane.id, assetId, userId);
            }
          }

          const copied = deps.canvasOps.appendBatch(friendPane.id, userId, copyOps);
          deps.wsHub.broadcastPaneOps(friendPane.id, copied.ops, copied.currentSeq);
          deliveryPaneId = friendPane.id;
          deliverySeq = copied.currentSeq;
        }
      }

      const outcomes: SendPaneDeviceOutcome[] = [];
      const handledDeviceIds = new Set<string>();
      let deliveredLiveCount = 0;
      let queuedOfflineCount = 0;
      let blockedByGrantBindingCount = 0;
      const ownerRestrictedActor = deps.panes.hasOwnerRestrictedMember(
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
        const createdTempWallpapers: Array<import('@pane/shared').TemporaryWallpaperRecord> = [];
        const dispatched = await deps.surfaceDispatcher.sendPaneToAuthorizedDevices({
          paneId: deliveryPaneId,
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
                  deliveryPaneId,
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
              paneId: deliveryPaneId,
              paneSeq: deliverySeq,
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
          // updates are disabled on this grant (C-02), it is bound to a different Pane,
          // or the pane owner downgraded this sender's role (F-07).
          if (
            !existingGrant.allowWallpaper ||
            (existingGrant.linkedPaneId !== null &&
              existingGrant.linkedPaneId !== deliveryPaneId) ||
            (existingGrant.linkedPaneId === null && ownerRestrictedActor)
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
            'Cannot send this pane: recipient authorization is bound to a different pane or restricted by the pane owner',
        });
      }

      let status: SendPaneDeliveryStatus;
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

      const result: SendPaneResult = {
        status,
        paneId: deliveryPaneId,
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
