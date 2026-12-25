import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  assertTestEnvironmentSafety,
  isOriginAllowed,
  loadConfig,
  type ServerConfig,
} from './config.js';
import { PaneDatabase } from './db/database.js';
import {
  ApnsAuthProvider,
  ApnsPushTransport,
  loadApnsAuthConfigFromEnv,
} from './push/apns-provider.js';
import { loadFcmAuthConfigFromEnv } from './push/fcm-auth.js';
import {
  FcmAuthProvider,
  FcmPushTransport,
  LanWebSocketPushTransport,
  SurfacePushDispatcher,
} from './push/push-transport.js';
import { RealtimeWsHub } from './realtime/ws-hub.js';
import { AssetRepository } from './repositories/asset-repository.js';
import { CanvasOpRepository } from './repositories/canvas-op-repository.js';
import { DeviceRepository } from './repositories/device-repository.js';
import { FriendRepository } from './repositories/friend-repository.js';
import { PaneRepository } from './repositories/pane-repository.js';
import { SessionRepository } from './repositories/session-repository.js';
import { StickyNoteRepository } from './repositories/sticky-note-repository.js';
import { TrustGrantRepository } from './repositories/trust-grant-repository.js';
import { UserRepository } from './repositories/user-repository.js';
import { WallpaperLifecycleRepository } from './repositories/wallpaper-lifecycle-repository.js';
import { registerAssetRoutes } from './routes/assets.js';
import {
  registerAuthRoutes,
  type AuthSecurityEvent,
} from './routes/auth.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerFriendRoutes } from './routes/friends.js';
import { registerHealthRoutes } from './routes/health.js';
import { LEGAL_HTML_CSP, registerLegalRoutes } from './routes/legal.js';
import { registerPaneRoutes } from './routes/panes.js';
import { registerProfileRoutes } from './routes/profile.js';
import { registerStickyNoteRoutes } from './routes/sticky-notes.js';
import { registerTrustGrantRoutes } from './routes/trust-grants.js';
import { registerWallpaperRoutes } from './routes/wallpapers.js';
import { createRequireAuth } from './security/auth-middleware.js';
import { UserStorageQuotaGuard } from './security/storage-quota.js';
import { buildFastifyTrustProxyOption } from './security/trust-proxy.js';
import { WsTicketStore } from './security/ws-ticket-store.js';
import { LocalMediaStorage } from './storage/media-storage.js';

export interface BuiltPaneServer {
  app: FastifyInstance;
  db: PaneDatabase;
  config: ServerConfig;
  wsHub: RealtimeWsHub;
  wsTickets: WsTicketStore;
  surfaceDispatcher: SurfacePushDispatcher;
  wallpapers: WallpaperLifecycleRepository;
  close: () => Promise<void>;
}

export interface BuildAppOptions {
  now?: () => number;
  onAuthSecurityEvent?: (event: AuthSecurityEvent) => void;
}

export async function buildApp(
  configOverrides: Partial<ServerConfig> = {},
  options: BuildAppOptions = {},
): Promise<BuiltPaneServer> {
  const config = loadConfig(configOverrides);
  const isTestRuntime =
    Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
  const fcmAuthConfig =
    config.fcmAuth ??
    (isTestRuntime
      ? {}
      : loadFcmAuthConfigFromEnv(process.env, config.dataDir, {
          isTestMode: config.isTestMode,
        }));
  const fcmAuthProvider = new FcmAuthProvider(fcmAuthConfig);
  const apnsAuthConfig =
    config.apnsAuth ??
    (isTestRuntime
      ? {}
      : loadApnsAuthConfigFromEnv(process.env, config.dataDir));
  const apnsAuthProvider = new ApnsAuthProvider(apnsAuthConfig);
  // Fail-closed test server guardrail BEFORE opening SQLite or binding any port
  assertTestEnvironmentSafety(config, fcmAuthProvider.getProjectId(), undefined, {
    apnsConfiguredInTest:
      config.isTestMode && apnsAuthProvider.isConfigured() && !apnsAuthConfig.useSandbox,
  });

  const db = new PaneDatabase(config.dbPath);
  const storage = new LocalMediaStorage(config.uploadsDir);

  const users = new UserRepository(db);
  const sessions = new SessionRepository(db, options.now);
  const assets = new AssetRepository(db);
  const friends = new FriendRepository(db, options.now);
  const panes = new PaneRepository(db);
  const canvasOps = new CanvasOpRepository(db);
  const stickyNotes = new StickyNoteRepository(db, options.now);
  const devices = new DeviceRepository(db);
  const trustGrants = new TrustGrantRepository(db);
  const wallpapers = new WallpaperLifecycleRepository(db, options.now);
  const storageQuota = new UserStorageQuotaGuard(
    assets,
    config.userStorageQuotaBytes,
  );
  // Crash recovery (DEL 8): drain any physical file deletions queued before an interrupted shutdown
  await assets.drainPendingFileDeletions(storage).catch(() => {});
  const requireAuth = createRequireAuth(config.jwtSecret, { users, sessions });
  const wsTickets = new WsTicketStore({ ttlMs: config.wsTicketTtlMs });

  const wsHub = new RealtimeWsHub({
    jwtSecret: config.jwtSecret,
    users,
    sessions,
    wsTickets,
    panes,
    canvasOps,
    assets,
    stickyNotes,
    devices,
    friends,
    wallpapers,
    maxPayloadBytes: config.wsMaxPayloadBytes,
    rateLimitMaxPer10s: config.wsRateLimitMaxPer10s,
    isOriginAllowed: (origin) => isOriginAllowed(origin, config),
  });

  const lanTransport = new LanWebSocketPushTransport(wsHub);
  const fcmTransport = new FcmPushTransport({
    authProvider: fcmAuthProvider,
    fetchImpl: fcmAuthConfig.fetchImpl,
    onInvalidToken: (deviceId, _detail, failedToken) => {
      devices.clearPushToken(deviceId, failedToken);
    },
  });
  const apnsTransport = new ApnsPushTransport({
    authProvider: apnsAuthProvider,
    http2RequestImpl: apnsAuthConfig.http2RequestImpl,
    getWidgetPushToken: (deviceId) => devices.getWidgetPushToken(deviceId),
    onInvalidToken: (deviceId, _detail, failedToken) => {
      devices.clearPushToken(deviceId, failedToken);
    },
    onInvalidWidgetToken: (deviceId, _detail, failedToken) => {
      devices.clearWidgetPushToken(deviceId, failedToken);
    },
  });
  const surfaceDispatcher = new SurfacePushDispatcher(
    devices,
    trustGrants,
    lanTransport,
    [fcmTransport, apnsTransport],
  );

  // Note: Live in-app collaboration (ops_broadcast) stays active inside wsHub,
  // while remote OS wallpaper updates are dispatched strictly on manual "Send Pane"
  // (POST /api/panes/:id/send) or when approving a pending Send Pane request.

  const app = Fastify({
    logger: false,
    trustProxy: buildFastifyTrustProxyOption(
      config.trustedProxies,
      config.trustProxyHops,
    ),
    bodyLimit: 2 * 1024 * 1024,
  });

  // Attach authenticated WebSocket upgrade handler on /ws
  app.server.on('upgrade', (request, socket, head) => {
    wsHub.handleUpgrade(request, socket, head);
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      cb(null, isOriginAllowed(origin, config));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Pane-Refresh-Token'],
  });

  await app.register(multipart, {
    limits: {
      fileSize: Math.max(
        config.maxAssetUploadBytes,
        config.maxAvatarUploadBytes,
      ),
      files: 1,
      parts: 4,
    },
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=()',
    );
    // F-13: Strict API-only Content-Security-Policy on JSON/asset routes; script-free HTML CSP on public legal pages
    const rawPath = (request.url ?? '').split('?')[0] ?? '';
    const isLegalHtmlPage =
      rawPath === '/privacy' ||
      rawPath.startsWith('/privacy/') ||
      rawPath === '/terms' ||
      rawPath.startsWith('/terms/') ||
      rawPath === '/delete-account';
    reply.header(
      'Content-Security-Policy',
      isLegalHtmlPage
        ? LEGAL_HTML_CSP
        : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    // F-13: Emit HSTS strictly on verified HTTPS requests (TLS or trusted proxy per F-04)
    if (request.protocol === 'https' && config.hstsMaxAgeSeconds > 0) {
      reply.header(
        'Strict-Transport-Security',
        `max-age=${config.hstsMaxAgeSeconds}; includeSubDomains`,
      );
    }
    return payload;
  });

  registerHealthRoutes(app, db, surfaceDispatcher);
  registerLegalRoutes(app, {
    users,
    assets,
    storage,
    wsHub,
    wsTickets,
    surfaceDispatcher,
  });
  registerAuthRoutes(app, {
    db,
    config,
    users,
    assets,
    sessions,
    devices,
    storage,
    wsHub,
    wsTickets,
    surfaceDispatcher,
    now: options.now,
    onAuthSecurityEvent: options.onAuthSecurityEvent,
    requireAuth,
  });
  registerProfileRoutes(app, {
    db,
    config,
    users,
    assets,
    friends,
    wsHub,
    storage,
    storageQuota,
    requireAuth,
  });
  registerAssetRoutes(app, {
    db,
    config,
    assets,
    storage,
    storageQuota,
    requireAuth,
  });
  registerFriendRoutes(app, {
    config,
    friends,
    devices,
    trustGrants,
    wallpapers,
    wsHub,
    surfaceDispatcher,
    requireAuth,
  });
  registerDeviceRoutes(app, {
    devices,
    friends,
    sessions,
    trustGrants,
    panes,
    wallpapers,
    wsHub,
    surfaceDispatcher,
    requireAuth,
  });
  registerTrustGrantRoutes(app, {
    devices,
    trustGrants,
    friends,
    panes,
    wallpapers,
    wsHub,
    surfaceDispatcher,
    requireAuth,
  });
  registerPaneRoutes(app, {
    config,
    panes,
    canvasOps,
    assets,
    storage,
    friends,
    users,
    devices,
    trustGrants,
    wallpapers,
    wsHub,
    surfaceDispatcher,
    requireAuth,
  });
  registerWallpaperRoutes(app, {
    wallpapers,
    assets,
    friends,
    devices,
    surfaceDispatcher,
    wsHub,
    storage,
    requireAuth,
  });
  registerStickyNoteRoutes(app, {
    stickyNotes,
    friends,
    panes,
    assets,
    storage,
    wsHub,
    surfaceDispatcher,
    requireAuth,
  });

  app.setErrorHandler((err, _request, reply) => {
    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

    if (statusCode >= 500) {
      return reply.code(500).send({ error: 'Internal server error' });
    }
    const message = err instanceof Error ? err.message : 'Request failed';
    return reply.code(statusCode).send({ error: message });
  });

  const close = async () => {
    await wsHub.close();
    await app.close();
    db.close();
  };

  return { app, db, config, wsHub, wsTickets, surfaceDispatcher, wallpapers, close };
}
