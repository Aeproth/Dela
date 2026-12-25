import type { FastifyInstance } from 'fastify';
import {
  canSendStickyToPane,
  createStickyNoteSchema,
  updateStickyNoteSchema,
} from '@pane/shared';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { FriendRepository } from '../repositories/friend-repository.js';
import type { PaneRepository } from '../repositories/pane-repository.js';
import type { StickyNoteRepository } from '../repositories/sticky-note-repository.js';
import type { MediaStorage } from '../storage/media-storage.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';

interface StickyNoteRouteDeps {
  stickyNotes: StickyNoteRepository;
  friends: FriendRepository;
  panes: PaneRepository;
  assets: AssetRepository;
  storage?: MediaStorage;
  wsHub: RealtimeWsHub;
  surfaceDispatcher?: SurfacePushDispatcher;
  requireAuth: ReturnType<typeof import('../security/auth-middleware.js').createRequireAuth>;
}

export function registerStickyNoteRoutes(
  app: FastifyInstance,
  deps: StickyNoteRouteDeps,
): void {
  const noteLimiter = new SlidingWindowRateLimiter(30, 60_000);

  app.get(
    '/api/sticky-notes',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const inbox = deps.stickyNotes.listInbox(userId);
      const sent = deps.stickyNotes.listSent(userId);
      const unreadCount = deps.stickyNotes.countUnreadInbox(userId);
      return reply.code(200).send({ inbox, sent, unreadCount });
    },
  );

  // Authenticated single-note fetch used by privacy-first Android FCM wakeups
  app.get(
    '/api/sticky-notes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const note = deps.stickyNotes.findByIdForRecipient(id, request.authUser!.id);
      if (!note) {
        return reply.code(404).send({ error: 'Sticky note not found' });
      }
      return reply.code(200).send({ note });
    },
  );

  app.post(
    '/api/sticky-notes',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const senderId = request.authUser!.id;
      const limit = noteLimiter.check(`sticky:${senderId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply
          .code(429)
          .send({ error: 'Sending notes too quickly. Try again in a moment.' });
      }

      const parsed = createStickyNoteSchema.safeParse(request.body);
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
      if (data.recipientId === senderId) {
        return reply
          .code(400)
          .send({ error: 'You cannot send a sticky note to yourself' });
      }

      // Enforce explicit friendship & non-block permission!
      if (!deps.friends.areFriends(senderId, data.recipientId)) {
        return reply.code(403).send({
          error: 'You can only send sticky notes to accepted friends',
        });
      }

      if (data.paneId) {
        const senderMember = deps.panes.findByIdForUser(data.paneId, senderId);
        const recipientMember = deps.panes.findByIdForUser(
          data.paneId,
          data.recipientId,
        );
        if (!senderMember || !recipientMember) {
          return reply
            .code(403)
            .send({ error: 'Both users must belong to the referenced pane' });
        }
        if (
          !canSendStickyToPane({
            role: senderMember.member_role,
            canChangeWallpaper:
              senderMember.member_role === 'owner' ||
              senderMember.member_can_change_wallpaper === 1,
          })
        ) {
          return reply
            .code(403)
            .send({ error: 'Viewer role cannot send sticky notes to this pane' });
        }
      }

      if (data.previewAssetId) {
        const asset = deps.assets.findById(data.previewAssetId);
        if (!asset || asset.owner_id !== senderId || asset.kind !== 'sticky_preview') {
          return reply
            .code(403)
            .send({ error: 'Preview asset not found, invalid kind, or not owned by you' });
        }
      }

      const recipientOnline = deps.wsHub.isUserOnline(data.recipientId);
      const note = deps.stickyNotes.create(senderId, data, recipientOnline);

      if (recipientOnline) {
        deps.wsHub.deliverStickyNote(note);
      }

      // Event-driven high-priority FCM push to any of the recipient's Android devices
      // without an active WebSocket (closed app / different network). Offline notes remain
      // persisted in SQLite so nothing is lost if the phone is unreachable.
      if (deps.surfaceDispatcher) {
        await deps.surfaceDispatcher.notifyStickyNoteReceived(note).catch(() => {});
      }

      return reply.code(201).send({ note });
    },
  );

  app.post(
    '/api/sticky-notes/:id/read',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = deps.stickyNotes.markRead(id, request.authUser!.id);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      if (res.note.readAt) {
        // H-09: Sync read state across ALL of recipient's own devices (desktop, overlay, mobile)
        // AND notify sender when not blocked.
        const targets = [res.note.recipientId];
        if (!deps.friends.isBlockedBetween(res.note.senderId, res.note.recipientId)) {
          targets.push(res.note.senderId);
        }
        deps.wsHub.notifyStickyRead(targets, res.note.id, res.note.readAt);
      }

      return reply.code(200).send({ note: res.note });
    },
  );

  app.patch(
    '/api/sticky-notes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const senderId = request.authUser!.id;
      const limit = noteLimiter.check(`sticky:${senderId}`);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply
          .code(429)
          .send({ error: 'Updating notes too quickly. Try again in a moment.' });
      }

      const parsed = updateStickyNoteSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Validation failed',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }

      const { id } = request.params as { id: string };
      const existing = deps.stickyNotes.findById(id);
      if (!existing) {
        return reply.code(404).send({ error: 'Sticky note not found' });
      }
      if (existing.senderId !== senderId) {
        return reply
          .code(403)
          .send({ error: 'Only the sender can edit a sticky note' });
      }
      if (existing.expiresAt && Date.parse(existing.expiresAt) <= deps.stickyNotes.nowMs()) {
        return reply
          .code(410)
          .send({ error: 'Expired sticky notes cannot be edited' });
      }
      if (!deps.friends.areFriends(senderId, existing.recipientId)) {
        return reply.code(403).send({
          error: 'You can only edit sticky notes sent to accepted friends',
        });
      }

      const res = deps.stickyNotes.update(id, senderId, parsed.data);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }

      deps.wsHub.notifyStickyUpdated(res.note);
      if (deps.surfaceDispatcher) {
        await deps.surfaceDispatcher.notifyStickyNoteReceived(res.note).catch(() => {});
      }

      return reply.code(200).send({ note: res.note });
    },
  );

  app.delete(
    '/api/sticky-notes/:id',
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = deps.stickyNotes.delete(id, request.authUser!.id);
      if (!res.ok) {
        return reply.code(res.code).send({ error: res.error });
      }
      if (res.note.previewAssetId) {
        deps.assets.purgeUnreferencedAssets([res.note.previewAssetId]);
        if (deps.storage) {
          await deps.assets.drainPendingFileDeletions(deps.storage).catch(() => {});
        }
      }
      const actorId = request.authUser!.id;
      const peerId = actorId === res.note.senderId ? res.note.recipientId : res.note.senderId;
      const notifyIds = deps.friends.isBlockedBetween(res.note.senderId, res.note.recipientId)
        ? [actorId]
        : [actorId, peerId];
      deps.wsHub.notifyStickyDeleted(notifyIds, res.note.id);
      return reply.code(200).send({ ok: true });
    },
  );
}
