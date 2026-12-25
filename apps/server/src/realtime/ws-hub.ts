import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  canDrawOnPane,
  canModifyWallpaper,
  wsClientMessageSchema,
  type CanvasOp,
  type DeviceDeliveryStage,
  type DeviceTrustGrantRecord,
  type PaneRole,
  type PresenceUser,
  type StickyNoteRecord,
  type TemporaryWallpaperRecord,
  type WsClientMessage,
  type WsServerMessage,
} from '@pane/shared';
import type { PushWakeupPayload } from '../push/push-transport.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { CanvasOpRepository } from '../repositories/canvas-op-repository.js';
import type { DeviceRepository } from '../repositories/device-repository.js';
import type { PaneRepository } from '../repositories/pane-repository.js';
import type { SessionRepository } from '../repositories/session-repository.js';
import type { StickyNoteRepository } from '../repositories/sticky-note-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import type { WallpaperLifecycleRepository } from '../repositories/wallpaper-lifecycle-repository.js';
import { verifyAccessToken } from '../security/jwt.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import type { WsTicketStore } from '../security/ws-ticket-store.js';

interface ClientConnection {
  ws: WebSocket;
  userId: string;
  tokenJti: string;
  sessionId: string | null;
  deviceId: string | null;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  joinedPanes: Set<string>;
  joinedAt: string;
  isAlive: boolean;
  revoked: boolean;
  rateLimiter: SlidingWindowRateLimiter;
}

export interface WsHubDeps {
  jwtSecret: string;
  users: UserRepository;
  sessions?: SessionRepository;
  wsTickets?: WsTicketStore;
  panes: PaneRepository;
  canvasOps: CanvasOpRepository;
  assets: AssetRepository;
  stickyNotes: StickyNoteRepository;
  devices?: DeviceRepository;
  friends?: import('../repositories/friend-repository.js').FriendRepository;
  wallpapers?: WallpaperLifecycleRepository;
  maxPayloadBytes?: number;
  rateLimitMaxPer10s?: number;
  isOriginAllowed?: (origin: string | undefined) => boolean;
}

export class RealtimeWsHub {
  private readonly wss: WebSocketServer;
  private readonly userConns = new Map<string, Set<ClientConnection>>();
  private readonly paneRooms = new Map<string, Set<ClientConnection>>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly rateLimitMaxPer10s: number;
  private onPaneOpsCommitted?: (params: {
    paneId: string;
    actorId: string;
    seq: number;
    reason: 'pane_ops' | 'wallpaper_change';
  }) => void;

  public setOnPaneOpsCommitted(
    handler: (params: {
      paneId: string;
      actorId: string;
      seq: number;
      reason: 'pane_ops' | 'wallpaper_change';
    }) => void,
  ): void {
    this.onPaneOpsCommitted = handler;
  }

  constructor(private readonly deps: WsHubDeps) {
    this.rateLimitMaxPer10s = deps.rateLimitMaxPer10s ?? 120;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: deps.maxPayloadBytes ?? 256 * 1024, // 256 KB max frame size
    });

    this.heartbeatTimer = setInterval(() => {
      for (const conns of this.userConns.values()) {
        for (const conn of conns) {
          if (!conn.isAlive) {
            conn.ws.terminate();
            continue;
          }
          conn.isAlive = false;
          try {
            conn.ws.ping();
          } catch {
            conn.ws.terminate();
          }
        }
      }
    }, 15_000);
    this.heartbeatTimer.unref();
  }

  public handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const originHeader = request.headers.origin;
    if (
      originHeader &&
      this.deps.isOriginAllowed &&
      !this.deps.isOriginAllowed(originHeader)
    ) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // F-11: Strictly forbid JWTs in WebSocket URL query parameters (?token=...) so tokens
    // never leak to proxy logs, browser history, or diagnostics.
    if (url.searchParams.has('token')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = this.authenticateUpgrade(request, url);
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const userRow = this.deps.users.findById(auth.userId);
    if (!userRow) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (
      auth.tokenVersion !== userRow.token_version ||
      this.deps.sessions?.isAccessTokenRevoked(auth.tokenJti) ||
      (auth.sessionId !== null &&
        this.deps.sessions &&
        !this.deps.sessions.hasActiveSession(userRow.id, auth.sessionId))
    ) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawDeviceId = auth.deviceId ?? (url.searchParams.get('deviceId')?.trim() || null);
    let verifiedDeviceId: string | null = null;
    if (rawDeviceId && this.deps.devices) {
      const dev = this.deps.devices.findActiveRawById(rawDeviceId);
      if (dev && dev.user_id === userRow.id) {
        verifiedDeviceId = dev.id;
        this.deps.devices.touchLastSeen(dev.id, userRow.id);
      }
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.onConnection(ws, {
        id: userRow.id,
        tokenJti: auth.tokenJti,
        sessionId: auth.sessionId,
        deviceId: verifiedDeviceId,
        username: userRow.username,
        displayName: userRow.display_name,
        avatarUrl: userRow.avatar_asset_id
          ? `/api/assets/${userRow.avatar_asset_id}`
          : null,
      });
    });
  }

  /**
   * Authenticates a WebSocket upgrade via either:
   * 1) `Authorization: Bearer <accessToken>` header (Android OkHttp / native clients), or
   * 2) `?ticket=<oneTimeTicket>` single-use 30s ticket issued by `POST /api/auth/ws-ticket`
   *    (Browser & Tauri WebView clients).
   */
  private authenticateUpgrade(
    request: IncomingMessage,
    url: URL,
  ): {
    userId: string;
    tokenJti: string;
    sessionId: string | null;
    tokenVersion: number;
    deviceId: string | null;
  } | null {
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const bearerToken = authHeader.slice('Bearer '.length).trim();
      const payload = verifyAccessToken(bearerToken, this.deps.jwtSecret);
      if (!payload) return null;
      return {
        userId: payload.sub,
        tokenJti: payload.jti,
        sessionId: payload.sid ?? null,
        tokenVersion: payload.ver ?? 1,
        deviceId: null,
      };
    }

    const rawTicket = url.searchParams.get('ticket');
    if (rawTicket && this.deps.wsTickets) {
      const consumed = this.deps.wsTickets.consume(rawTicket);
      if (!consumed) return null;
      return {
        userId: consumed.userId,
        tokenJti: consumed.tokenJti,
        sessionId: consumed.sessionId,
        tokenVersion: consumed.tokenVersion,
        deviceId: consumed.deviceId,
      };
    }

    return null;
  }

  private send(conn: ClientConnection, msg: WsServerMessage): void {
    if (!conn.revoked && conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(msg));
    }
  }

  private onConnection(
    ws: WebSocket,
    user: {
      id: string;
      tokenJti: string;
      sessionId: string | null;
      deviceId: string | null;
      username: string;
      displayName: string;
      avatarUrl: string | null;
    },
  ): void {
    const conn: ClientConnection = {
      ws,
      userId: user.id,
      tokenJti: user.tokenJti,
      sessionId: user.sessionId,
      deviceId: user.deviceId,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      joinedPanes: new Set(),
      joinedAt: new Date().toISOString(),
      isAlive: true,
      revoked: false,
      rateLimiter: new SlidingWindowRateLimiter(this.rateLimitMaxPer10s, 10_000),
    };

    const set = this.userConns.get(user.id) ?? new Set();
    set.add(conn);
    this.userConns.set(user.id, set);

    this.send(conn, {
      type: 'connected',
      userId: user.id,
      deviceId: user.deviceId,
      serverTime: new Date().toISOString(),
    });

    // Deliver any queued offline sticky notes immediately upon reconnect
    const queuedNotes = this.deps.stickyNotes.markUndeliveredForRecipient(user.id);
    for (const note of queuedNotes) {
      this.send(conn, { type: 'sticky_note_received', note });
    }

    // Deliver any queued offline Send Pane updates immediately upon reconnect
    if (conn.deviceId) {
      this.pushPendingSyncForConnection(conn);
    }

    ws.on('pong', () => {
      conn.isAlive = true;
    });

    ws.on('message', (raw) => {
      if (conn.revoked) return;
      conn.isAlive = true;
      const limit = conn.rateLimiter.check(conn.userId);
      if (!limit.allowed) {
        this.send(conn, {
          type: 'error',
          code: 'RATE_LIMITED',
          message: 'Too many WebSocket messages; slow down briefly.',
        });
        return;
      }

      let parsedJson: unknown;
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString('utf8')
                : Buffer.from(raw as ArrayBuffer).toString('utf8');
        parsedJson = JSON.parse(text);
      } catch {
        this.send(conn, {
          type: 'error',
          code: 'INVALID_JSON',
          message: 'Malformed JSON frame',
        });
        return;
      }

      const validated = wsClientMessageSchema.safeParse(parsedJson);
      if (!validated.success) {
        const rawPaneId =
          parsedJson &&
          typeof parsedJson === 'object' &&
          typeof (parsedJson as { paneId?: unknown }).paneId === 'string'
            ? (parsedJson as { paneId: string }).paneId
            : undefined;
        this.send(conn, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: validated.error.issues[0]?.message ?? 'Invalid WebSocket payload',
          ...(rawPaneId ? { paneId: rawPaneId } : {}),
        });
        return;
      }

      this.handleClientMessage(conn, validated.data);
    });

    ws.on('close', () => {
      this.cleanupConnection(conn);
    });

    ws.on('error', () => {
      this.cleanupConnection(conn);
    });
  }

  private cleanupConnection(conn: ClientConnection): void {
    const userSet = this.userConns.get(conn.userId);
    if (userSet) {
      userSet.delete(conn);
      if (userSet.size === 0) {
        this.userConns.delete(conn.userId);
      }
    }

    const panesToUpdate = Array.from(conn.joinedPanes);
    conn.joinedPanes.clear();

    for (const paneId of panesToUpdate) {
      const room = this.paneRooms.get(paneId);
      if (room) {
        room.delete(conn);
        if (room.size === 0) {
          this.paneRooms.delete(paneId);
        } else {
          this.broadcastPresence(paneId);
        }
      }
    }
  }

  private getRoomPresence(paneId: string): PresenceUser[] {
    const room = this.paneRooms.get(paneId);
    if (!room) return [];
    const byUser = new Map<string, PresenceUser>();
    for (const conn of room) {
      if (!byUser.has(conn.userId)) {
        byUser.set(conn.userId, {
          userId: conn.userId,
          username: conn.username,
          displayName: conn.displayName,
          avatarUrl: conn.avatarUrl,
          joinedAt: conn.joinedAt,
        });
      }
    }
    return Array.from(byUser.values());
  }

  private broadcastPresence(paneId: string): void {
    const room = this.paneRooms.get(paneId);
    if (!room) return;
    const presence = this.getRoomPresence(paneId);
    const msg: WsServerMessage = {
      type: 'presence_update',
      paneId,
      presence,
    };
    for (const memberConn of room) {
      this.send(memberConn, msg);
    }
  }

  private pushPendingSyncForConnection(conn: ClientConnection): boolean {
    if (!conn.deviceId || !this.deps.devices || conn.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const res = this.deps.devices.listPendingSyncForDevice(
      conn.deviceId,
      conn.userId,
      this.deps.wallpapers?.nowMs(),
    );
    if (!res.ok || res.pending.length === 0) return false;
    const deliverable = res.pending.filter(
      (item) => Boolean(item.tempWallpaperId) || item.currentSeq > item.lastAppliedSeq,
    );
    if (deliverable.length === 0) return false;
    for (const item of deliverable) {
      this.send(conn, {
        type: 'device_surface_update',
        deviceId: conn.deviceId,
        grantId: item.grantId,
        paneId: item.paneId,
        seq: item.currentSeq,
        actorId: item.granteeUserId,
        reason: 'manual_sync',
        debounceMs: 0,
        ...(item.pendingUpdatedAt ? { syncUpdatedAt: item.pendingUpdatedAt } : {}),
        ...(item.deliveryId ? { deliveryId: item.deliveryId } : {}),
        ...(item.tempWallpaperId ? { tempWallpaperId: item.tempWallpaperId } : {}),
        ...(item.tempWallpaperVersion != null
          ? { tempWallpaperVersion: item.tempWallpaperVersion }
          : {}),
        ...(item.originalAssetId !== undefined
          ? { originalAssetId: item.originalAssetId }
          : {}),
        ...(item.originalWallpaperVersion != null
          ? { originalWallpaperVersion: item.originalWallpaperVersion }
          : {}),
        ...(item.durationMs != null ? { durationMs: item.durationMs } : {}),
        ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      });
    }
    return true;
  }

  private handleClientMessage(
    conn: ClientConnection,
    msg: WsClientMessage,
  ): void {
    switch (msg.type) {
      case 'ping': {
        if (conn.deviceId && this.deps.devices) {
          this.deps.devices.touchLastSeen(conn.deviceId, conn.userId);
        }
        this.send(conn, { type: 'pong', serverTime: new Date().toISOString() });
        return;
      }

      case 'register_device': {
        if (!this.deps.devices) return;
        const dev = this.deps.devices.findActiveRawById(msg.deviceId);
        if (!dev || dev.user_id !== conn.userId) {
          this.send(conn, {
            type: 'error',
            code: 'DEVICE_NOT_FOUND',
            message: 'Device is not registered on this account',
          });
          return;
        }
        conn.deviceId = dev.id;
        this.deps.devices.touchLastSeen(dev.id, conn.userId);
        const hasPendingSync = this.pushPendingSyncForConnection(conn);
        this.send(conn, {
          type: 'device_bound',
          deviceId: dev.id,
          hasPendingSync,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      case 'surface_received': {
        if (!this.deps.devices) return;
        const dev = this.deps.devices.findActiveRawById(msg.deviceId);
        if (!dev || dev.user_id !== conn.userId) return;
        // H-02: Verify pane membership before recording received or broadcasting delivery status
        if (!this.deps.panes.findByIdForUser(msg.paneId, conn.userId)) return;
        if (!conn.deviceId) {
          conn.deviceId = dev.id;
        }
        this.deps.devices.touchLastSeen(dev.id, conn.userId);
        this.deps.wallpapers?.markPendingReceived({
          deviceId: dev.id,
          recipientUserId: conn.userId,
          paneId: msg.paneId,
          tempWallpaperId: msg.tempWallpaperId ?? null,
        });
        const members = this.deps.panes.listMembers(msg.paneId);
        const otherMemberIds = members
          .map((m) => m.userId)
          .filter((uid) => uid !== conn.userId);
        if (otherMemberIds.length > 0) {
          this.notifyDeliveryStatus(otherMemberIds, {
            paneId: msg.paneId,
            seq: msg.seq,
            recipientUserId: conn.userId,
            deviceId: dev.id,
            deviceName: dev.device_name,
            status: 'received',
            tempWallpaperId: msg.tempWallpaperId ?? null,
            updatedAt: new Date().toISOString(),
          });
        }
        return;
      }

      case 'join_pane': {
        const paneRow = this.deps.panes.findByIdForUser(msg.paneId, conn.userId);
        if (!paneRow) {
          this.send(conn, {
            type: 'error',
            code: 'FORBIDDEN',
            message: 'You do not have access to this pane',
            paneId: msg.paneId,
          });
          return;
        }

        const room = this.paneRooms.get(msg.paneId) ?? new Set();
        room.add(conn);
        this.paneRooms.set(msg.paneId, room);
        conn.joinedPanes.add(msg.paneId);

        const lastSeq = msg.lastSeq ?? 0;
        const missedOps = this.deps.canvasOps.listOps(msg.paneId, lastSeq);
        const presence = this.getRoomPresence(msg.paneId);

        this.send(conn, {
          type: 'pane_joined',
          paneId: msg.paneId,
          role: paneRow.member_role,
          canChangeWallpaper:
            paneRow.member_role === 'owner' ||
            paneRow.member_can_change_wallpaper === 1,
          currentSeq: paneRow.current_seq,
          missedOps,
          presence,
        });

        this.broadcastPresence(msg.paneId);
        return;
      }

      case 'leave_pane': {
        conn.joinedPanes.delete(msg.paneId);
        const room = this.paneRooms.get(msg.paneId);
        if (room) {
          room.delete(conn);
          if (room.size === 0) {
            this.paneRooms.delete(msg.paneId);
          } else {
            this.broadcastPresence(msg.paneId);
          }
        }
        return;
      }

      case 'sync_request': {
        const paneRow = this.deps.panes.findByIdForUser(msg.paneId, conn.userId);
        if (!paneRow) {
          this.send(conn, {
            type: 'error',
            code: 'FORBIDDEN',
            message: 'You do not have access to this pane',
            paneId: msg.paneId,
          });
          return;
        }
        const ops = this.deps.canvasOps.listOps(msg.paneId, msg.lastSeq);
        this.send(conn, {
          type: 'sync_response',
          paneId: msg.paneId,
          currentSeq: paneRow.current_seq,
          ops,
        });
        return;
      }

      case 'submit_ops': {
        // Re-verify LIVE permissions against DB on every operation batch
        const paneRow = this.deps.panes.findByIdForUser(msg.paneId, conn.userId);
        if (!paneRow) {
          this.revokeUserFromPane(msg.paneId, conn.userId, 'Access revoked');
          this.send(conn, {
            type: 'error',
            code: 'FORBIDDEN',
            message: 'You do not have access to this pane',
            paneId: msg.paneId,
          });
          return;
        }

        const perm = {
          role: paneRow.member_role,
          canChangeWallpaper:
            paneRow.member_role === 'owner' ||
            paneRow.member_can_change_wallpaper === 1,
        };

        const referencedCanvasAssets: string[] = [];
        for (const op of msg.ops) {
          if (op.opType === 'set_background') {
            if (!canModifyWallpaper(perm)) {
              this.send(conn, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'You do not have permission to change the wallpaper',
                paneId: msg.paneId,
              });
              return;
            }
            const bgId = op.payload.backgroundAssetId;
            if (bgId) {
              const asset = this.deps.assets.findById(bgId);
              // H-01 / L-03 / FE-04: Allow friend's shared wallpaper strictly on a 1:1 Pane
              // whose only other member is the asset's owner (matching REST verifyCanvasAssetAllowed).
              const members = this.deps.panes.listMembers(msg.paneId);
              const isDirectFriendPaneForAssetOwner =
                Boolean(asset) &&
                members.length === 2 &&
                members.some((m) => m.userId === asset!.owner_id) &&
                Boolean(this.deps.wallpapers?.isAssetSharedByFriend(bgId, conn.userId));
              const allowed =
                bgId === paneRow.background_asset_id ||
                (Boolean(asset) &&
                  (asset!.owner_id === conn.userId ||
                    this.deps.assets.isAssetLinkedToPane(msg.paneId, bgId) ||
                    isDirectFriendPaneForAssetOwner));
              if (!allowed) {
                this.send(conn, {
                  type: 'error',
                  code: 'FORBIDDEN',
                  message: 'Background asset not found or not owned by you',
                  paneId: msg.paneId,
                });
                return;
              }
              referencedCanvasAssets.push(bgId);
            }
          } else if (!canDrawOnPane(perm)) {
            this.send(conn, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Viewer and sticky-only members cannot draw on this pane',
              paneId: msg.paneId,
            });
            return;
          } else {
            const opAssetIds: string[] = [];
            if (op.opType === 'add_object') {
              const obj = op.payload.object;
              if (obj.type === 'image' && obj.assetId) {
                opAssetIds.push(obj.assetId);
              } else if (obj.type === 'sticky_note' && obj.imageAssetId) {
                opAssetIds.push(obj.imageAssetId);
              }
            } else if (op.opType === 'update_object') {
              if (op.payload.patch.assetId) opAssetIds.push(op.payload.patch.assetId);
              if (op.payload.patch.imageAssetId) {
                opAssetIds.push(op.payload.patch.imageAssetId);
              }
            }

            for (const assetId of opAssetIds) {
              const asset = this.deps.assets.findById(assetId);
              const allowed =
                Boolean(asset) &&
                (asset!.owner_id === conn.userId ||
                  this.deps.assets.isAssetLinkedToPane(msg.paneId, assetId));
              if (!allowed) {
                this.send(conn, {
                  type: 'error',
                  code: 'FORBIDDEN',
                  message: 'Referenced image asset not found or not owned by you',
                  paneId: msg.paneId,
                });
                return;
              }
              referencedCanvasAssets.push(assetId);
            }
          }
        }

        const result = this.deps.canvasOps.appendBatch(
          msg.paneId,
          conn.userId,
          msg.ops,
        );
        for (const assetId of referencedCanvasAssets) {
          this.deps.assets.linkAssetToPane(msg.paneId, assetId, conn.userId);
        }
        this.broadcastPaneOps(msg.paneId, result.ops, result.currentSeq);
        if (result.ops.length > 0 && this.onPaneOpsCommitted) {
          const hasWallpaperOp = result.ops.some(
            (o) => o.opType === 'set_background',
          );
          this.onPaneOpsCommitted({
            paneId: msg.paneId,
            actorId: conn.userId,
            seq: result.currentSeq,
            reason: hasWallpaperOp ? 'wallpaper_change' : 'pane_ops',
          });
        }
        return;
      }

      case 'cursor_move': {
        if (!conn.joinedPanes.has(msg.paneId)) return;
        const room = this.paneRooms.get(msg.paneId);
        if (!room) return;
        const relay: WsServerMessage = {
          type: 'cursor_update',
          paneId: msg.paneId,
          userId: conn.userId,
          username: conn.username,
          displayName: conn.displayName,
          x: msg.x,
          y: msg.y,
          activeTool: msg.activeTool,
        };
        for (const memberConn of room) {
          if (memberConn !== conn) {
            this.send(memberConn, relay);
          }
        }
        return;
      }

      case 'live_stroke': {
        if (!conn.joinedPanes.has(msg.paneId)) return;
        const paneRow = this.deps.panes.findByIdForUser(msg.paneId, conn.userId);
        if (!paneRow) return;
        const perm = {
          role: paneRow.member_role,
          canChangeWallpaper:
            paneRow.member_role === 'owner' ||
            paneRow.member_can_change_wallpaper === 1,
        };
        if (!canDrawOnPane(perm)) return;

        const room = this.paneRooms.get(msg.paneId);
        if (!room) return;
        const sanitizedStroke = msg.stroke
          ? { ...msg.stroke, authorId: conn.userId }
          : null;
        const relay: WsServerMessage = {
          type: 'live_stroke_update',
          paneId: msg.paneId,
          userId: conn.userId,
          stroke: sanitizedStroke,
        };
        for (const memberConn of room) {
          if (memberConn !== conn) {
            this.send(memberConn, relay);
          }
        }
      }
    }
  }

  // --- Server-Side Push Helpers (Called from REST Routes) ---

  private forceDisconnectConnection(
    conn: ClientConnection,
    reason: string,
  ): void {
    conn.revoked = true;
    this.cleanupConnection(conn);
    try {
      if (
        conn.ws.readyState === WebSocket.OPEN ||
        conn.ws.readyState === WebSocket.CONNECTING
      ) {
        conn.ws.close(4001, reason);
      }
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
  }

  public disconnectUser(userId: string, reason = 'Session revoked'): number {
    const set = this.userConns.get(userId);
    if (!set || set.size === 0) return 0;
    const targets = Array.from(set);
    for (const conn of targets) {
      this.forceDisconnectConnection(conn, reason);
    }
    return targets.length;
  }

  public disconnectSession(
    userId: string,
    target: {
      tokenJti?: string | null;
      sessionId?: string | null;
      deviceId?: string | null;
    },
    reason = 'Session logged out',
  ): number {
    const set = this.userConns.get(userId);
    if (!set || set.size === 0) return 0;
    let closed = 0;
    for (const conn of Array.from(set)) {
      const matchesJti = Boolean(
        target.tokenJti && conn.tokenJti === target.tokenJti,
      );
      const matchesSession = Boolean(
        target.sessionId && conn.sessionId === target.sessionId,
      );
      const matchesDevice = Boolean(
        target.deviceId && conn.deviceId === target.deviceId,
      );
      if (matchesJti || matchesSession || matchesDevice) {
        this.forceDisconnectConnection(conn, reason);
        closed += 1;
      }
    }
    return closed;
  }

  public disconnectTokenJti(
    jti: string,
    reason = 'Session logged out',
  ): number {
    let closed = 0;
    for (const set of Array.from(this.userConns.values())) {
      for (const conn of Array.from(set)) {
        if (conn.tokenJti === jti) {
          this.forceDisconnectConnection(conn, reason);
          closed += 1;
        }
      }
    }
    return closed;
  }

  public isUserOnline(userId: string): boolean {
    const set = this.userConns.get(userId);
    if (!set) return false;
    for (const conn of set) {
      if (conn.ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  public broadcastPaneOps(
    paneId: string,
    ops: CanvasOp[],
    currentSeq: number,
  ): void {
    const room = this.paneRooms.get(paneId);
    if (!room || ops.length === 0) return;
    const msg: WsServerMessage = {
      type: 'ops_broadcast',
      paneId,
      ops,
      currentSeq,
    };
    for (const conn of room) {
      this.send(conn, msg);
    }
  }

  public notifyPermissionUpdated(
    paneId: string,
    targetUserId: string,
    role: PaneRole,
    canChangeWallpaper: boolean,
  ): void {
    const conns = this.userConns.get(targetUserId);
    if (!conns) return;
    for (const conn of conns) {
      if (conn.joinedPanes.has(paneId)) {
        this.send(conn, {
          type: 'permission_updated',
          paneId,
          role,
          canChangeWallpaper,
        });
      }
    }
  }

  public revokeUserFromPane(
    paneId: string,
    targetUserId: string,
    reason: string,
  ): void {
    const room = this.paneRooms.get(paneId);
    if (!room) return;
    let changed = false;
    for (const conn of Array.from(room)) {
      if (conn.userId === targetUserId) {
        room.delete(conn);
        conn.joinedPanes.delete(paneId);
        this.send(conn, {
          type: 'permission_revoked',
          paneId,
          reason,
        });
        changed = true;
      }
    }
    if (room.size === 0) {
      this.paneRooms.delete(paneId);
    } else if (changed) {
      this.broadcastPresence(paneId);
    }
  }

  public deliverStickyNote(note: StickyNoteRecord): boolean {
    const conns = this.userConns.get(note.recipientId);
    if (!conns || conns.size === 0) return false;
    let sent = false;
    for (const conn of conns) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        this.send(conn, { type: 'sticky_note_received', note });
        sent = true;
      }
    }
    return sent;
  }

  public notifyStickyRead(
    userIds: string | string[],
    noteId: string,
    readAt: string,
  ): void {
    const targets = Array.isArray(userIds) ? Array.from(new Set(userIds)) : [userIds];
    for (const uid of targets) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, { type: 'sticky_note_read', noteId, readAt });
      }
    }
  }

  public notifyStickyUpdated(note: StickyNoteRecord): void {
    for (const uid of [note.senderId, note.recipientId]) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, { type: 'sticky_note_updated', note });
      }
    }
  }

  public notifyStickyDeleted(userIds: string[], noteId: string): void {
    for (const uid of new Set(userIds)) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, { type: 'sticky_note_deleted', noteId });
      }
    }
  }

  public notifyFriendEvent(
    targetUserId: string,
    event:
      | 'request_received'
      | 'request_accepted'
      | 'request_declined'
      | 'friend_removed'
      | 'profile_updated'
      | 'permission_updated',
    actorUserId: string,
  ): void {
    const conns = this.userConns.get(targetUserId);
    if (!conns) return;
    for (const conn of conns) {
      this.send(conn, { type: 'friend_event', event, userId: actorUserId });
    }
  }

  public notifyTrustGrantUpdated(grant: DeviceTrustGrantRecord): void {
    const msg: WsServerMessage = { type: 'trust_grant_updated', grant };
    for (const uid of [grant.ownerUserId, grant.granteeUserId]) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, msg);
      }
    }
  }

  public notifyTrustGrantRevoked(params: {
    grantId: string;
    deviceId: string;
    ownerUserId: string;
    granteeUserId: string;
    reason: string;
  }): void {
    const msg: WsServerMessage = {
      type: 'trust_grant_revoked',
      grantId: params.grantId,
      deviceId: params.deviceId,
      ownerUserId: params.ownerUserId,
      granteeUserId: params.granteeUserId,
      reason: params.reason,
    };
    for (const uid of [params.ownerUserId, params.granteeUserId]) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, msg);
      }
    }
  }

  public hasActiveDeviceConnection(ownerUserId: string, deviceId: string): boolean {
    const conns = this.userConns.get(ownerUserId);
    if (!conns) return false;
    for (const conn of conns) {
      if (conn.ws.readyState === WebSocket.OPEN && conn.deviceId === deviceId) {
        return true;
      }
    }
    return false;
  }

  public listOnlineDeviceIds(ownerUserId: string): Set<string> {
    const out = new Set<string>();
    const conns = this.userConns.get(ownerUserId);
    if (!conns) return out;
    for (const conn of conns) {
      if (conn.ws.readyState === WebSocket.OPEN && conn.deviceId) {
        out.add(conn.deviceId);
      }
    }
    return out;
  }

  public bindUnboundConnectionsForDevice(
    ownerUserId: string,
    deviceId: string,
    sessionId?: string | null,
  ): number {
    const conns = this.userConns.get(ownerUserId);
    if (!conns || conns.size === 0 || !sessionId) return 0;
    let bound = 0;
    for (const conn of conns) {
      if (conn.ws.readyState !== WebSocket.OPEN || conn.deviceId !== null) continue;
      // Strictly bind ONLY unbound sockets belonging to the exact same auth session so a
      // sleeping mobile device can NEVER hijack an open Web Browser session (or vice versa).
      const sessionMatches = conn.sessionId !== null && conn.sessionId === sessionId;
      if (!sessionMatches) {
        continue;
      }
      conn.deviceId = deviceId;
      const hasPendingSync = this.pushPendingSyncForConnection(conn);
      this.send(conn, {
        type: 'device_bound',
        deviceId,
        hasPendingSync,
        serverTime: new Date().toISOString(),
      });
      bound += 1;
    }
    return bound;
  }

  public notifyDeliveryStatus(
    userIds: string[],
    payload: {
      paneId: string;
      seq: number;
      recipientUserId: string;
      deviceId: string;
      deviceName?: string;
      status: DeviceDeliveryStage;
      tempWallpaperId?: string | null;
      errorMessage?: string | null;
      updatedAt?: string;
    },
  ): void {
    const msg: WsServerMessage = {
      type: 'delivery_status_update',
      paneId: payload.paneId,
      seq: payload.seq,
      recipientUserId: payload.recipientUserId,
      deviceId: payload.deviceId,
      ...(payload.deviceName ? { deviceName: payload.deviceName } : {}),
      status: payload.status,
      ...(payload.tempWallpaperId !== undefined
        ? { tempWallpaperId: payload.tempWallpaperId }
        : {}),
      ...(payload.errorMessage !== undefined
        ? { errorMessage: payload.errorMessage }
        : {}),
      updatedAt: payload.updatedAt ?? new Date().toISOString(),
    };
    for (const uid of new Set(userIds)) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, msg);
      }
    }
  }

  public notifySharedWallpaperUpdated(
    userIds: string[],
    payload: {
      ownerUserId: string;
      sharingEnabled: boolean;
      version: number;
      assetId: string | null;
    },
  ): void {
    const msg: WsServerMessage = {
      type: 'shared_wallpaper_updated',
      ownerUserId: payload.ownerUserId,
      sharingEnabled: payload.sharingEnabled,
      version: payload.version,
      assetId: payload.assetId,
    };
    for (const uid of new Set(userIds)) {
      const conns = this.userConns.get(uid);
      if (!conns) continue;
      for (const conn of conns) {
        this.send(conn, msg);
      }
    }
  }

  public notifyTempWallpaperUpdated(
    temporaryWallpaper: TemporaryWallpaperRecord,
    serverTime: string,
  ): void {
    // C-01: Send full record to recipient, but redact recipient's private originalAssetId/Url
    // and device summary when notifying the sender so sharing_enabled=0 is never leaked.
    const recipientMsg: WsServerMessage = {
      type: 'temp_wallpaper_updated',
      temporaryWallpaper,
      serverTime,
    };
    const senderRedacted: TemporaryWallpaperRecord = {
      ...temporaryWallpaper,
      originalAssetId: null,
      originalAssetUrl: null,
      device: null,
    };
    const senderMsg: WsServerMessage = {
      type: 'temp_wallpaper_updated',
      temporaryWallpaper: senderRedacted,
      serverTime,
    };
    const recipientConns = this.userConns.get(temporaryWallpaper.recipientUserId);
    if (recipientConns) {
      for (const conn of recipientConns) {
        this.send(conn, recipientMsg);
      }
    }
    if (
      temporaryWallpaper.senderUserId &&
      temporaryWallpaper.senderUserId !== temporaryWallpaper.recipientUserId &&
      (!this.deps.friends ||
        !this.deps.friends.isBlockedBetween(
          temporaryWallpaper.senderUserId,
          temporaryWallpaper.recipientUserId,
        ))
    ) {
      const senderConns = this.userConns.get(temporaryWallpaper.senderUserId);
      if (senderConns) {
        for (const conn of senderConns) {
          this.send(conn, senderMsg);
        }
      }
    }
  }

  /**
   * Targeted device wakeup over active WebSocket strictly bound to the authorized deviceId.
   * Returns true if at least one live socket for that exact device received the message.
   */
  public notifyDeviceSurfaceUpdate(payload: PushWakeupPayload): boolean {
    const conns = this.userConns.get(payload.ownerUserId);
    if (!conns) return false;
    const msg: WsServerMessage = {
      type: 'device_surface_update',
      deviceId: payload.deviceId,
      grantId: payload.grantId,
      paneId: payload.paneId,
      seq: payload.seq,
      actorId: payload.actorId,
      reason: payload.reason,
      debounceMs: payload.debounceMs,
      ...(payload.syncUpdatedAt ? { syncUpdatedAt: payload.syncUpdatedAt } : {}),
      ...(payload.deliveryId ? { deliveryId: payload.deliveryId } : {}),
      ...(payload.tempWallpaperId ? { tempWallpaperId: payload.tempWallpaperId } : {}),
      ...(payload.tempWallpaperVersion !== undefined
        ? { tempWallpaperVersion: payload.tempWallpaperVersion }
        : {}),
      ...(payload.originalAssetId !== undefined
        ? { originalAssetId: payload.originalAssetId }
        : {}),
      ...(payload.originalWallpaperVersion !== undefined
        ? { originalWallpaperVersion: payload.originalWallpaperVersion }
        : {}),
      ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
      ...(payload.expiresAt !== undefined ? { expiresAt: payload.expiresAt } : {}),
    };
    let delivered = false;
    for (const conn of conns) {
      if (
        conn.ws.readyState === WebSocket.OPEN &&
        conn.deviceId === payload.deviceId
      ) {
        this.send(conn, msg);
        delivered = true;
      }
    }
    return delivered;
  }

  public async close(): Promise<void> {
    clearInterval(this.heartbeatTimer);
    for (const conns of this.userConns.values()) {
      for (const conn of conns) {
        try {
          conn.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    this.userConns.clear();
    this.paneRooms.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
