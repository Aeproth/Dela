import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_PROD_DATA_DIR = path.resolve(MODULE_DIR, '..', 'data');

import type { ApnsAuthConfig } from './push/apns-provider.js';
import type { FcmAuthConfig } from './push/fcm-auth.js';
import {
  parseTrustedProxyList,
  type TrustProxyConfigInput,
} from './security/trust-proxy.js';

export interface ServerConfig {
  isProduction: boolean;
  isTestMode: boolean;
  allowedFcmProjectIds: string[];
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  uploadsDir: string;
  jwtSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  wsTicketTtlMs: number;
  corsOrigins: string[];
  allowPrivateLanOrigins: boolean;
  allowedLanOriginPorts: number[];
  hstsMaxAgeSeconds: number;
  trustProxy: TrustProxyConfigInput;
  trustedProxies: string[];
  trustProxyHops: number;
  fcmAuth?: FcmAuthConfig;
  apnsAuth?: ApnsAuthConfig;
  authRateLimitMax: number;
  authRateLimitWindowMs: number;
  loginIpAccountMax: number;
  loginIpAccountWindowMs: number;
  loginAccountDistributedThreshold: number;
  loginAccountDistributedWindowMs: number;
  loginAccountDistributedPaceMs: number;
  userSearchRateLimitMax: number;
  userSearchRateLimitWindowMs: number;
  inviteCreateRateLimitMax: number;
  inviteCreateRateLimitWindowMs: number;
  inviteRedeemRateLimitMax: number;
  inviteRedeemRateLimitWindowMs: number;
  wsRateLimitMaxPer10s: number;
  wsMaxPayloadBytes: number;
  userStorageQuotaBytes: number;
  maxAssetUploadBytes: number;
  maxAvatarUploadBytes: number;
  assetUploadBurstMax: number;
  assetUploadBurstWindowMs: number;
  assetUploadWindowMax: number;
  assetUploadWindowMs: number;
  avatarUploadRateLimitMax: number;
  avatarUploadRateLimitWindowMs: number;
  sendDelaBurstMax: number;
  sendDelaBurstWindowMs: number;
  sendDelaWindowMax: number;
  sendDelaWindowMs: number;
}

const IPV4_SEGMENT_RE = /^(0|[1-9]\d{0,2})$/;
export const DEFAULT_ALLOWED_LAN_ORIGIN_PORTS = [5173, 4173, 1420] as const;
const TAURI_ORIGINS = [
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
] as const;
const DEV_LOCAL_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
] as const;

export function parseExplicitCorsOrigins(entries: string[]): string[] {
  const valid: string[] = [];
  for (const raw of entries) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    if (cleaned === '*' || cleaned.toLowerCase() === 'null') {
      throw new Error(
        `Unsafe CORS origin '${cleaned}' is not allowed; specify explicit origins.`,
      );
    }
    if ((TAURI_ORIGINS as readonly string[]).includes(cleaned)) {
      valid.push(cleaned);
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error(`Invalid CORS origin entry: '${cleaned}'`);
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.origin !== cleaned
    ) {
      throw new Error(
        `CORS origin '${cleaned}' must be a canonical http(s) origin without path, query, or credentials.`,
      );
    }
    valid.push(parsed.origin);
  }
  return [...new Set(valid)];
}

export function parseAllowedLanOriginPorts(raw: string | undefined): number[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_ALLOWED_LAN_ORIGIN_PORTS];
  }
  const ports: number[] = [];
  for (const token of raw.split(',')) {
    const cleaned = token.trim();
    if (!cleaned) continue;
    if (!/^\d{1,5}$/.test(cleaned)) {
      throw new Error(`Invalid DELA_LAN_ORIGIN_PORTS entry: '${cleaned}'`);
    }
    const port = Number.parseInt(cleaned, 10);
    if (port < 1 || port > 65535) {
      throw new Error(`Out-of-range DELA_LAN_ORIGIN_PORTS entry: '${cleaned}'`);
    }
    ports.push(port);
  }
  if (ports.length === 0) {
    return [...DEFAULT_ALLOWED_LAN_ORIGIN_PORTS];
  }
  return [...new Set(ports)];
}

export function isPrivateLanIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!IPV4_SEGMENT_RE.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const a = nums[0];
  const b = nums[1];
  if (a === undefined || b === undefined) return false;
  // Strictly RFC 1918 private LAN ranges only (never public internet IPs)
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isOriginAllowed(
  origin: string | undefined,
  config: Pick<ServerConfig, 'corsOrigins' | 'allowPrivateLanOrigins'> & {
    allowedLanOriginPorts?: number[];
  },
): boolean {
  if (!origin) return true;
  if (origin === 'null') return false;
  if (config.corsOrigins.includes(origin)) return true;
  if (!config.allowPrivateLanOrigins) return false;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    // Enforce exact canonical origin string (rejects paths, userinfo, query strings, trailing slashes)
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.origin !== origin
    ) {
      return false;
    }
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    const allowedPorts: readonly number[] =
      config.allowedLanOriginPorts ?? DEFAULT_ALLOWED_LAN_ORIGIN_PORTS;
    if (!allowedPorts.includes(effectivePort)) {
      return false;
    }
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      isPrivateLanIpv4(parsed.hostname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function loadOrCreateJwtSecret(dataDir: string): string {
  const envSecret = process.env.DELA_JWT_SECRET?.trim();
  if (envSecret && envSecret.length >= 32) {
    return envSecret;
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, '.jwt-secret');
  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  }

  const generated = crypto.randomBytes(48).toString('base64url');
  fs.writeFileSync(secretPath, generated, { mode: 0o600 });
  return generated;
}

export const PROD_FIREBASE_PROJECT_ID = 'dela-3e545';

/**
 * Fail-closed isolation guardrails for isolated test servers (`DELA_TEST_MODE=true` or port 4100):
 * - Refuses to start if `dbPath` or `dataDir` overlaps production `apps/server/data`.
 * - Refuses to start if FCM credentials point to production Firebase (`dela-3e545`).
 * - Refuses to start if FCM is configured in test mode without an explicit `DELA_ALLOWED_FCM_PROJECT_IDS` allowlist match.
 */
export function assertTestEnvironmentSafety(
  config: Pick<
    ServerConfig,
    'isTestMode' | 'port' | 'dataDir' | 'dbPath' | 'allowedFcmProjectIds'
  > & { uploadsDir?: string },
  resolvedFcmProjectId: string | null,
  repoProdDataDir?: string,
  options?: { apnsConfiguredInTest?: boolean },
): void {
  if (!config.isTestMode) return;

  if (config.port === 4000) {
    throw new Error(
      'SAFETY GUARD: Refused to start test server on production port 4000.',
    );
  }

  const candidateProdDirs = [
    path.resolve(repoProdDataDir ?? DEFAULT_REPO_PROD_DATA_DIR).toLowerCase(),
    path.resolve(process.cwd(), 'apps', 'server', 'data').toLowerCase(),
  ];
  if (
    path.basename(process.cwd()).toLowerCase() === 'server' &&
    path.basename(path.dirname(process.cwd())).toLowerCase() === 'apps'
  ) {
    candidateProdDirs.push(path.resolve(process.cwd(), 'data').toLowerCase());
  }

  const checkPaths = [
    path.resolve(config.dataDir).toLowerCase(),
    path.resolve(config.dbPath).toLowerCase(),
    ...(config.uploadsDir ? [path.resolve(config.uploadsDir).toLowerCase()] : []),
  ];
  for (const prodDir of new Set(candidateProdDirs)) {
    for (const p of checkPaths) {
      if (p === prodDir || p.startsWith(`${prodDir}${path.sep}`)) {
        throw new Error(
          `SAFETY GUARD: Refused to start test server against production data path (${p}).`,
        );
      }
    }
  }

  if (options?.apnsConfiguredInTest) {
    throw new Error(
      'SAFETY GUARD: Refused to start test server with production APNs credentials configured.',
    );
  }

  if (resolvedFcmProjectId) {
    if (resolvedFcmProjectId.toLowerCase() === PROD_FIREBASE_PROJECT_ID) {
      throw new Error(
        `SAFETY GUARD: Refused to start test server with production Firebase project (${PROD_FIREBASE_PROJECT_ID}).`,
      );
    }
    if (
      config.allowedFcmProjectIds.length === 0 ||
      !config.allowedFcmProjectIds.includes(resolvedFcmProjectId)
    ) {
      throw new Error(
        `SAFETY GUARD: Test-mode FCM project '${resolvedFcmProjectId}' is not in DELA_ALLOWED_FCM_PROJECT_IDS allowlist.`,
      );
    }
  }
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const dataDir =
    overrides.dataDir ??
    process.env.DELA_DATA_DIR ??
    path.resolve(process.cwd(), 'data');

  const dbPath =
    overrides.dbPath ??
    process.env.DELA_DB_PATH ??
    path.join(dataDir, 'dela.db');

  const uploadsDir =
    overrides.uploadsDir ??
    process.env.DELA_UPLOADS_DIR ??
    path.join(dataDir, 'uploads');

  const isProduction =
    overrides.isProduction ??
    (process.env.NODE_ENV?.trim().toLowerCase() === 'production');

  const resolvedPort = overrides.port ?? Number(process.env.DELA_PORT ?? 4000);
  const envTestModeRaw = process.env.DELA_TEST_MODE?.trim().toLowerCase();
  const isTestMode =
    overrides.isTestMode ??
    (envTestModeRaw === 'true' || envTestModeRaw === '1' || resolvedPort === 4100);
  const allowedFcmProjectIds =
    overrides.allowedFcmProjectIds ??
    (process.env.DELA_ALLOWED_FCM_PROJECT_IDS
      ? process.env.DELA_ALLOWED_FCM_PROJECT_IDS.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []);

  const defaultOrigins: string[] = isProduction
    ? [...TAURI_ORIGINS]
    : [...DEV_LOCAL_ORIGINS, ...TAURI_ORIGINS];

  const envOrigins = process.env.DELA_CORS_ORIGINS
    ? parseExplicitCorsOrigins(process.env.DELA_CORS_ORIGINS.split(','))
    : [];

  const envAllowLanRaw = process.env.DELA_ALLOW_LAN_ORIGINS?.trim().toLowerCase();
  const envAllowLan =
    envAllowLanRaw === undefined || envAllowLanRaw === ''
      ? !isProduction
      : envAllowLanRaw === 'true' || envAllowLanRaw === '1';

  const allowPrivateLanOrigins = overrides.allowPrivateLanOrigins ?? envAllowLan;
  const allowedLanOriginPorts =
    overrides.allowedLanOriginPorts ??
    parseAllowedLanOriginPorts(process.env.DELA_LAN_ORIGIN_PORTS);

  const parsedHstsEnv = process.env.DELA_HSTS_MAX_AGE_SECONDS
    ? Number(process.env.DELA_HSTS_MAX_AGE_SECONDS)
    : Number.NaN;
  const defaultHstsMaxAge =
    Number.isFinite(parsedHstsEnv) && parsedHstsEnv >= 0
      ? Math.floor(parsedHstsEnv)
      : 31_536_000;

  const rawTrustProxy: TrustProxyConfigInput =
    overrides.trustProxy !== undefined
      ? overrides.trustProxy
      : (process.env.DELA_TRUST_PROXY ?? false);
  const trustedProxies =
    overrides.trustedProxies !== undefined
      ? parseTrustedProxyList(overrides.trustedProxies)
      : parseTrustedProxyList(rawTrustProxy);

  const parsedHopsEnv = process.env.DELA_TRUST_PROXY_HOPS
    ? Number(process.env.DELA_TRUST_PROXY_HOPS)
    : Number.NaN;
  const defaultTrustProxyHops =
    Number.isFinite(parsedHopsEnv) && parsedHopsEnv >= 1 && parsedHopsEnv <= 5
      ? Math.floor(parsedHopsEnv)
      : 1;
  const trustProxyHops =
    overrides.trustProxyHops !== undefined
      ? Math.max(1, Math.min(5, Math.floor(overrides.trustProxyHops)))
      : defaultTrustProxyHops;

  const parsedQuotaEnv = process.env.DELA_USER_STORAGE_QUOTA_BYTES
    ? Number(process.env.DELA_USER_STORAGE_QUOTA_BYTES)
    : Number.NaN;
  const defaultUserStorageQuotaBytes =
    Number.isFinite(parsedQuotaEnv) && parsedQuotaEnv >= 1024
      ? Math.floor(parsedQuotaEnv)
      : 250 * 1024 * 1024;

  const resolvedCorsOrigins = overrides.corsOrigins
    ? parseExplicitCorsOrigins(overrides.corsOrigins)
    : [...new Set([...defaultOrigins, ...envOrigins])];

  // Fail-closed BEFORE touching filesystem (e.g. creating .jwt-secret inside dataDir)
  assertTestEnvironmentSafety(
    {
      isTestMode,
      port: resolvedPort,
      dataDir,
      dbPath,
      uploadsDir,
      allowedFcmProjectIds,
    },
    null,
  );

  return {
    isProduction,
    isTestMode,
    allowedFcmProjectIds,
    host: overrides.host ?? process.env.DELA_HOST ?? '0.0.0.0',
    port: resolvedPort,
    dataDir,
    dbPath,
    uploadsDir,
    jwtSecret: overrides.jwtSecret ?? loadOrCreateJwtSecret(dataDir),
    accessTokenTtlSeconds: overrides.accessTokenTtlSeconds ?? 15 * 60,
    refreshTokenTtlSeconds: overrides.refreshTokenTtlSeconds ?? 30 * 24 * 60 * 60,
    wsTicketTtlMs: overrides.wsTicketTtlMs ?? 30_000,
    corsOrigins: resolvedCorsOrigins,
    allowPrivateLanOrigins,
    allowedLanOriginPorts,
    hstsMaxAgeSeconds: overrides.hstsMaxAgeSeconds ?? defaultHstsMaxAge,
    trustProxy: trustedProxies.length > 0,
    trustedProxies,
    trustProxyHops,
    fcmAuth: overrides.fcmAuth,
    apnsAuth: overrides.apnsAuth,
    authRateLimitMax: overrides.authRateLimitMax ?? 30,
    authRateLimitWindowMs: overrides.authRateLimitWindowMs ?? 60_000,
    loginIpAccountMax: overrides.loginIpAccountMax ?? 5,
    loginIpAccountWindowMs: overrides.loginIpAccountWindowMs ?? 5 * 60_000,
    loginAccountDistributedThreshold:
      overrides.loginAccountDistributedThreshold ?? 15,
    loginAccountDistributedWindowMs:
      overrides.loginAccountDistributedWindowMs ?? 15 * 60_000,
    loginAccountDistributedPaceMs:
      overrides.loginAccountDistributedPaceMs ?? 2_000,
    userSearchRateLimitMax: overrides.userSearchRateLimitMax ?? 30,
    userSearchRateLimitWindowMs: overrides.userSearchRateLimitWindowMs ?? 60_000,
    inviteCreateRateLimitMax: overrides.inviteCreateRateLimitMax ?? 10,
    inviteCreateRateLimitWindowMs:
      overrides.inviteCreateRateLimitWindowMs ?? 15 * 60_000,
    inviteRedeemRateLimitMax: overrides.inviteRedeemRateLimitMax ?? 10,
    inviteRedeemRateLimitWindowMs:
      overrides.inviteRedeemRateLimitWindowMs ?? 15 * 60_000,
    wsRateLimitMaxPer10s: overrides.wsRateLimitMaxPer10s ?? 120,
    wsMaxPayloadBytes: overrides.wsMaxPayloadBytes ?? 256 * 1024,
    userStorageQuotaBytes:
      overrides.userStorageQuotaBytes ?? defaultUserStorageQuotaBytes,
    maxAssetUploadBytes: overrides.maxAssetUploadBytes ?? 15 * 1024 * 1024,
    maxAvatarUploadBytes: overrides.maxAvatarUploadBytes ?? 5 * 1024 * 1024,
    assetUploadBurstMax: overrides.assetUploadBurstMax ?? 10,
    assetUploadBurstWindowMs: overrides.assetUploadBurstWindowMs ?? 60_000,
    assetUploadWindowMax: overrides.assetUploadWindowMax ?? 40,
    assetUploadWindowMs: overrides.assetUploadWindowMs ?? 15 * 60_000,
    avatarUploadRateLimitMax: overrides.avatarUploadRateLimitMax ?? 5,
    avatarUploadRateLimitWindowMs:
      overrides.avatarUploadRateLimitWindowMs ?? 15 * 60_000,
    sendDelaBurstMax: overrides.sendDelaBurstMax ?? 6,
    sendDelaBurstWindowMs: overrides.sendDelaBurstWindowMs ?? 60_000,
    sendDelaWindowMax: overrides.sendDelaWindowMax ?? 30,
    sendDelaWindowMs: overrides.sendDelaWindowMs ?? 15 * 60_000,
  };
}
