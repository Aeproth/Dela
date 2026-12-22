import type { FastifyInstance } from 'fastify';
import type { PaneDatabase } from '../db/database.js';
import type { SurfacePushDispatcher } from '../push/push-transport.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  db: PaneDatabase,
  surfaceDispatcher?: SurfacePushDispatcher,
): void {
  app.get('/api/health', async () => {
    const row = db.sqlite.prepare('SELECT 1 AS ok').get() as { ok: number };
    return {
      status: 'ok',
      service: 'pane-server',
      version: '0.1.0',
      database: row.ok === 1 ? 'connected' : 'error',
      push: {
        fcmConfigured: surfaceDispatcher?.isFcmConfigured() ?? false,
        apnsConfigured: surfaceDispatcher?.isApnsConfigured() ?? false,
      },
      timestamp: new Date().toISOString(),
    };
  });
}
