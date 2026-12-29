import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import type { PushProvider } from '@dela/shared';
import type { DeviceRow } from '../repositories/device-repository.js';
import type {
  PushDispatchResult,
  PushTransport,
  PushWakeupPayload,
} from './push-transport.js';

export interface ApnsAuthConfig {
  keyId?: string | null;
  teamId?: string | null;
  bundleId?: string | null;
  privateKey?: string | null;
  useSandbox?: boolean;
  http2RequestImpl?: ApnsHttp2RequestFn;
  nowMs?: () => number;
}

export interface ApnsHttp2RequestParams {
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface ApnsHttp2Response {
  status: number;
  body: string;
}

export type ApnsHttp2RequestFn = (
  params: ApnsHttp2RequestParams,
) => Promise<ApnsHttp2Response>;

const APNS_PROD_ORIGIN = 'https://api.push.apple.com';
const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
// Apple rejects APNs provider JWTs older than 60 minutes; rotate proactively at 50 minutes.
const APNS_JWT_MAX_AGE_MS = 50 * 60 * 1000;
const APNS_REQUEST_TIMEOUT_MS = 10_000;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function normalizeApnsPrivateKey(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  let text = trimmed.replace(/\\n/g, '\n');
  if (!text.includes('BEGIN') && !text.includes('PRIVATE KEY')) {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
      if (decoded.includes('BEGIN') && decoded.includes('PRIVATE KEY')) {
        text = decoded;
      }
    } catch {
      return null;
    }
  }
  if (!text.includes('BEGIN') || !text.includes('PRIVATE KEY')) {
    return null;
  }
  return text;
}

export function loadApnsAuthConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): ApnsAuthConfig {
  const disableFlag = env.DELA_DISABLE_APNS?.trim().toLowerCase();
  if (disableFlag === 'true' || disableFlag === '1') {
    return {
      keyId: null,
      teamId: null,
      bundleId: null,
      privateKey: null,
      useSandbox: false,
    };
  }

  const keyId = env.DELA_APNS_KEY_ID?.trim() || null;
  const teamId = env.DELA_APNS_TEAM_ID?.trim() || null;
  const bundleId = env.DELA_APNS_BUNDLE_ID?.trim() || null;
  const sandboxRaw = env.DELA_APNS_USE_SANDBOX?.trim().toLowerCase();
  const useSandbox = sandboxRaw === 'true' || sandboxRaw === '1';

  let privateKey = normalizeApnsPrivateKey(env.DELA_APNS_PRIVATE_KEY);
  if (!privateKey) {
    const candidatePaths: string[] = [];
    const envPath = env.DELA_APNS_PRIVATE_KEY_PATH?.trim();
    if (envPath) candidatePaths.push(envPath);
    if (dataDir) candidatePaths.push(path.join(dataDir, 'apns-auth-key.p8'));

    for (const p of candidatePaths) {
      if (!fs.existsSync(p)) continue;
      try {
        const content = fs.readFileSync(p, 'utf8');
        const parsed = normalizeApnsPrivateKey(content);
        if (parsed) {
          privateKey = parsed;
          break;
        }
      } catch {
        // Ignore unreadable candidate and continue
      }
    }
  }

  return {
    keyId,
    teamId,
    bundleId,
    privateKey,
    useSandbox,
  };
}

/**
 * Generates and caches ES256 (P-256) provider JWT tokens for Apple Push Notification service
 * using Node's built-in `node:crypto` (IEEE P1363 raw 64-byte `(r||s)` signature per RFC 7515).
 */
export class ApnsAuthProvider {
  private readonly keyId: string | null;
  private readonly teamId: string | null;
  private readonly bundleId: string | null;
  private readonly privateKey: string | null;
  private readonly useSandboxFlag: boolean;
  private readonly nowMs: () => number;

  private cachedToken: string | null = null;
  private cachedIssuedAtMs = 0;

  constructor(config: ApnsAuthConfig) {
    this.keyId = config.keyId?.trim() || null;
    this.teamId = config.teamId?.trim() || null;
    this.bundleId = config.bundleId?.trim() || null;
    this.privateKey = normalizeApnsPrivateKey(config.privateKey);
    this.useSandboxFlag = Boolean(config.useSandbox);
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  public isConfigured(): boolean {
    return Boolean(this.keyId && this.teamId && this.bundleId && this.privateKey);
  }

  public getBundleId(): string | null {
    return this.bundleId;
  }

  public isSandbox(): boolean {
    return this.useSandboxFlag;
  }

  public getOrigin(): string {
    return this.useSandboxFlag ? APNS_SANDBOX_ORIGIN : APNS_PROD_ORIGIN;
  }

  public invalidate(): void {
    this.cachedToken = null;
    this.cachedIssuedAtMs = 0;
  }

  public getBearerToken(forceRefresh = false): string | null {
    if (!this.isConfigured() || !this.keyId || !this.teamId || !this.privateKey) {
      return null;
    }

    const now = this.nowMs();
    if (
      !forceRefresh &&
      this.cachedToken &&
      now - this.cachedIssuedAtMs < APNS_JWT_MAX_AGE_MS
    ) {
      return this.cachedToken;
    }

    const iat = Math.floor(now / 1000);
    const header = base64UrlEncode(
      JSON.stringify({ alg: 'ES256', kid: this.keyId }),
    );
    const claims = base64UrlEncode(
      JSON.stringify({ iss: this.teamId, iat }),
    );
    const signingInput = `${header}.${claims}`;

    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: this.privateKey,
      dsaEncoding: 'ieee-p1363',
    });

    this.cachedToken = `${signingInput}.${base64UrlEncode(signature)}`;
    this.cachedIssuedAtMs = now;
    return this.cachedToken;
  }
}

function defaultHttp2Request(
  params: ApnsHttp2RequestParams,
): Promise<ApnsHttp2Response> {
  return new Promise((resolve, reject) => {
    const client = http2.connect(params.origin);
    let settled = false;

    const finish = (err: Error | null, res?: ApnsHttp2Response) => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        // Ignore close errors
      }
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      try {
        client.destroy();
      } catch {
        // Ignore
      }
      finish(new Error(`APNs HTTP/2 request timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);

    client.on('error', (err) => {
      clearTimeout(timer);
      finish(err);
    });

    const req = client.request({
      [http2.constants.HTTP2_HEADER_METHOD]: 'POST',
      [http2.constants.HTTP2_HEADER_PATH]: params.path,
      ...params.headers,
    });

    let status = 0;
    const chunks: Buffer[] = [];

    req.on('response', (headers) => {
      const rawStatus = headers[http2.constants.HTTP2_HEADER_STATUS];
      status = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus ?? 0);
    });

    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    req.on('end', () => {
      clearTimeout(timer);
      finish(null, {
        status,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      finish(err);
    });

    req.end(params.body, 'utf8');
  });
}

function isInvalidApnsTokenError(status: number, bodyText: string): boolean {
  if (status === 410) return true;
  if (status === 400) {
    try {
      const parsed = JSON.parse(bodyText) as { reason?: string };
      return (
        parsed.reason === 'BadDeviceToken' ||
        parsed.reason === 'Unregistered' ||
        parsed.reason === 'DeviceTokenNotForTopic'
      );
    } catch {
      const upper = bodyText.toUpperCase();
      return (
        upper.includes('BADDEVICETOKEN') ||
        upper.includes('UNREGISTERED') ||
        upper.includes('DEVICETOKENNOTFORTOPIC')
      );
    }
  }
  return false;
}

export interface ApnsTransportOptions {
  authProvider: ApnsAuthProvider;
  http2RequestImpl?: ApnsHttp2RequestFn;
  getWidgetPushToken?: (deviceId: string) => string | null;
  onInvalidToken?: (deviceId: string, detail: string, failedToken?: string) => void;
  onInvalidWidgetToken?: (deviceId: string, detail: string, failedToken?: string) => void;
}

/**
 * Apple Push Notification service (APNs) HTTP/2 transport for iOS clients.
 *
 * - Sends user-visible alert pushes with `mutable-content: 1` (`apns-push-type: alert`) so
 *   `DelaNotificationServiceExtension` wakes even when the iOS app was swiped away, downloads
 *   the image into the shared App Group container using authenticated HTTPS (never embedding
 *   signed URLs or session tokens inside APNs payloads), and requests a WidgetKit timeline reload.
 * - Optionally also dispatches a WidgetKit Push Notification (`apns-push-type: widgets`, topic
 *   `<bundleId>.push-type.widgets`) whenever the iOS device has registered a WidgetKit push token.
 * - Never fakes delivery when unconfigured; gracefully cleans up invalid/unregistered tokens on 410.
 */
export class ApnsPushTransport implements PushTransport {
  public readonly provider: PushProvider = 'apns';
  private readonly authProvider: ApnsAuthProvider;
  private readonly http2RequestImpl: ApnsHttp2RequestFn;
  private readonly getWidgetPushToken?: (deviceId: string) => string | null;
  private readonly onInvalidToken?: (deviceId: string, detail: string, failedToken?: string) => void;
  private readonly onInvalidWidgetToken?: (deviceId: string, detail: string, failedToken?: string) => void;

  constructor(options: ApnsTransportOptions) {
    this.authProvider = options.authProvider;
    this.http2RequestImpl = options.http2RequestImpl ?? defaultHttp2Request;
    this.getWidgetPushToken = options.getWidgetPushToken;
    this.onInvalidToken = options.onInvalidToken;
    this.onInvalidWidgetToken = options.onInvalidWidgetToken;
  }

  public isConfigured(): boolean {
    return this.authProvider.isConfigured();
  }

  public getBundleId(): string | null {
    return this.authProvider.getBundleId();
  }

  public isSandbox(): boolean {
    return this.authProvider.isSandbox();
  }

  public buildAlertPayload(payload: PushWakeupPayload) {
    const senderLabel = (payload.senderDisplayName?.trim() || 'A friend').slice(0, 80);
    return {
      aps: {
        alert: {
          title: 'Dela',
          body: `${senderLabel} updated your wallpaper`,
        },
        'mutable-content': 1,
        sound: 'default',
      },
      // No signed URLs or auth tokens in APNs payload: the iOS Notification Service Extension
      // fetches the image over authenticated HTTPS using its own shared Keychain credentials.
      dela: {
        action: 'UPDATE_WALLPAPER',
        deliveryId: payload.deliveryId ?? payload.tempWallpaperId ?? `${payload.delaId}:${payload.seq}`,
        sessionId: payload.tempWallpaperId ?? null,
        delaId: payload.delaId,
        seq: payload.seq,
        ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
        ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
      },
    };
  }

  public buildWidgetPushPayload() {
    return {
      aps: {
        'content-changed': true,
      },
    };
  }

  private async sendApnsRequest(params: {
    deviceId: string;
    token: string;
    topic: string;
    pushType: 'alert' | 'widgets';
    priority: '10' | '5';
    collapseId?: string;
    expirationUnixSec?: number;
    body: Record<string, unknown>;
    isWidgetToken: boolean;
    allowAuthRetry?: boolean;
  }): Promise<{ ok: boolean; status: number; reason: string }> {
    const allowRetry = params.allowAuthRetry ?? true;
    const jwt = this.authProvider.getBearerToken(!allowRetry);
    if (!jwt) {
      return {
        ok: false,
        status: 0,
        reason: 'APNs auth key is not configured on server',
      };
    }

    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      'apns-topic': params.topic,
      'apns-push-type': params.pushType,
      'apns-priority': params.priority,
      'content-type': 'application/json',
    };
    if (params.collapseId) {
      headers['apns-collapse-id'] = params.collapseId.slice(0, 64);
    }
    if (params.expirationUnixSec !== undefined && params.expirationUnixSec > 0) {
      headers['apns-expiration'] = String(Math.floor(params.expirationUnixSec));
    }

    const encodedToken = encodeURIComponent(params.token);
    const res = await this.http2RequestImpl({
      origin: this.authProvider.getOrigin(),
      path: `/3/device/${encodedToken}`,
      headers,
      body: JSON.stringify(params.body),
      timeoutMs: APNS_REQUEST_TIMEOUT_MS,
    });

    if (res.status === 403 && allowRetry && res.body.includes('ExpiredProviderToken')) {
      this.authProvider.invalidate();
      return this.sendApnsRequest({ ...params, allowAuthRetry: false });
    }

    if (res.status >= 200 && res.status < 300) {
      return {
        ok: true,
        status: res.status,
        reason: `Dispatched via APNs HTTP/2 (${params.pushType})`,
      };
    }

    if (isInvalidApnsTokenError(res.status, res.body)) {
      if (params.isWidgetToken) {
        this.onInvalidWidgetToken?.(
          params.deviceId,
          `APNs widget HTTP ${res.status}`,
          params.token,
        );
      } else {
        this.onInvalidToken?.(
          params.deviceId,
          `APNs HTTP ${res.status}`,
          params.token,
        );
      }
    }

    return {
      ok: false,
      status: res.status,
      reason: `APNs HTTP ${res.status}`,
    };
  }

  public async dispatchWidgetPush(
    deviceId: string,
    widgetPushToken: string,
  ): Promise<{ ok: boolean; status: number; reason: string }> {
    const bundleId = this.authProvider.getBundleId();
    if (!this.isConfigured() || !bundleId) {
      return { ok: false, status: 0, reason: 'APNs not configured' };
    }
    return this.sendApnsRequest({
      deviceId,
      token: widgetPushToken,
      topic: `${bundleId}.push-type.widgets`,
      pushType: 'widgets',
      priority: '5',
      body: this.buildWidgetPushPayload(),
      isWidgetToken: true,
    });
  }

  public async dispatch(
    device: DeviceRow,
    payload: PushWakeupPayload,
  ): Promise<PushDispatchResult> {
    if (!device.push_token) {
      return {
        deviceId: device.id,
        provider: 'apns',
        delivered: false,
        queuedForReconnect: true,
        reason: 'Device has no registered APNs push token',
      };
    }

    const bundleId = this.authProvider.getBundleId();
    if (!this.isConfigured() || !bundleId) {
      return {
        deviceId: device.id,
        provider: 'apns',
        delivered: false,
        queuedForReconnect: true,
        reason:
          'APNs transport not configured on server (set DELA_APNS_KEY_ID, DELA_APNS_TEAM_ID, DELA_APNS_BUNDLE_ID, and DELA_APNS_PRIVATE_KEY_PATH)',
      };
    }

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.expiresAt) {
        const parsedExpMs = Date.parse(payload.expiresAt);
        if (Number.isFinite(parsedExpMs) && parsedExpMs <= Date.now()) {
          return {
            deviceId: device.id,
            provider: 'apns',
            delivered: false,
            queuedForReconnect: false,
            reason: 'Delivery already expired; skipped APNs dispatch',
          };
        }
      }
      const expiresUnixSec = payload.expiresAt
        ? Math.floor(Date.parse(payload.expiresAt) / 1000)
        : nowSec + 86_400;

      const alertResult = await this.sendApnsRequest({
        deviceId: device.id,
        token: device.push_token,
        topic: bundleId,
        pushType: 'alert',
        priority: '10',
        collapseId: `dela_${payload.delaId}`,
        expirationUnixSec: Number.isFinite(expiresUnixSec) ? expiresUnixSec : undefined,
        body: this.buildAlertPayload(payload),
        isWidgetToken: false,
      });

      // Best-effort secondary WidgetKit push if the iOS client registered a widget push token
      const widgetToken = this.getWidgetPushToken?.(device.id)?.trim() || null;
      if (widgetToken) {
        await this.dispatchWidgetPush(device.id, widgetToken).catch(() => {});
      }

      return {
        deviceId: device.id,
        provider: 'apns',
        delivered: alertResult.ok,
        queuedForReconnect: !alertResult.ok,
        reason: alertResult.reason,
      };
    } catch (err) {
      return {
        deviceId: device.id,
        provider: 'apns',
        delivered: false,
        queuedForReconnect: true,
        reason: err instanceof Error ? err.message : 'APNs HTTP/2 network error',
      };
    }
  }
}
