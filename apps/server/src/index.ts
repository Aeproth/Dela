import os from 'node:os';
import { buildApp } from './app.js';
import { isPrivateLanIpv4 } from './config.js';

function getLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const addresses: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        isPrivateLanIpv4(entry.address)
      ) {
        addresses.push(entry.address);
      }
    }
  }
  return [...new Set(addresses)];
}

async function main() {
  const server = await buildApp();
  const address = await server.app.listen({
    host: server.config.host,
    port: server.config.port,
  });

  console.log(`Pane server listening at ${address}`);
  if (server.config.host === '0.0.0.0') {
    console.log(`  Local:   http://127.0.0.1:${server.config.port}`);
    for (const ip of getLanIpv4Addresses()) {
      console.log(`  Network: http://${ip}:${server.config.port}`);
    }
  }
  console.log(`SQLite database: ${server.config.dbPath}`);
  if (server.config.trustedProxies.length > 0) {
    console.log(
      `Trusted proxies: ${server.config.trustedProxies.join(', ')} (max hops: ${server.config.trustProxyHops})`,
    );
  } else {
    console.log('Trusted proxies: disabled (direct mode)');
  }
  const fcmStatus = server.surfaceDispatcher.getFcmStatus();
  if (fcmStatus.configured) {
    console.log(
      `FCM Push:        configured (project: ${fcmStatus.projectId}, auth: ${fcmStatus.authMode})`,
    );
  } else {
    console.log(
      'FCM Push:        not configured (LAN/WebSocket mode only — set PANE_FCM_SERVICE_ACCOUNT_PATH or PANE_FCM_SERVICE_ACCOUNT_JSON)',
    );
  }

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start Pane server:', err);
  process.exit(1);
});
