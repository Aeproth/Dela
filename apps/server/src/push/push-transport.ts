import type {
  DeviceTrustGrantRecord,
  PushProvider,
  StickyNoteRecord,
} from '@pane/shared';
import type { DeviceRepository, DeviceRow } from '../repositories/device-repository.js';
import type { TrustGrantRepository } from '../repositories/trust-grant-repository.js';
import { ApnsPushTransport } from './apns-provider.js';
import { FcmAuthProvider, type FcmAuthConfig } from './fcm-auth.js';

export interface PushWakeupPayload {
  deviceId: string;
  ownerUserId: string;
  grantId: string;
  paneId: string;
  seq: number;
  actorId: string;
  senderDisplayName?: string;
  reason: 'pane_ops' | 'wallpaper_change' | 'manual_sync';
  debounceMs: number;
  syncUpdatedAt?: string;
  deliveryId?: string;
  tempWallpaperId?: string;
  tempWallpaperVersion?: number;
  originalAssetId?: string | null;
  originalWallpaperVersion?: number;
  durationMs?: number;
  expiresAt?: string | null;
}

export interface PushDispatchResult {
  deviceId: string;
  provider: PushProvider;
  delivered: boolean;
  queuedForReconnect: boolean;
  reason?: string;
}

export interface PushTransport {
  readonly provider: PushProvider;
  dispatch(
    device: DeviceRow,
    payload: PushWakeupPayload,
  ): Promise<PushDispatchResult>;
}

export interface WsDevicePushTarget {
  notifyDeviceSurfaceUpdate(payload: PushWakeupPayload): boolean;
  hasActiveDeviceConnection?(ownerUserId: string, deviceId: string): boolean;
}

/**
 * Real-time authenticated WebSocket wakeup transport (works over local LAN ws:// AND
 * internet wss:// whenever the target device has an active socket).
 * When the target device is offline, callers persist pending sync state in SQLite so the
 * device catches up cleanly on reconnect or FCM wakeup without polling.
 */
export class LanWebSocketPushTransport implements PushTransport {
  public readonly provider: PushProvider = 'lan_ws';

  constructor(private readonly wsTarget: WsDevicePushTarget) {}

  public hasActiveDeviceConnection(ownerUserId: string, deviceId: string): boolean {
    return Boolean(this.wsTarget.hasActiveDeviceConnection?.(ownerUserId, deviceId));
  }

  public async dispatch(
    device: DeviceRow,
    payload: PushWakeupPayload,
  ): Promise<PushDispatchResult> {
    const delivered = this.wsTarget.notifyDeviceSurfaceUpdate(payload);
    return {
      deviceId: device.id,
      provider: 'lan_ws',
      delivered,
      queuedForReconnect: !delivered,
      reason: delivered
        ? 'Delivered over active WebSocket session'
        : 'Device offline; coalesced for next reconnect',
    };
  }
}

export interface FcmConfig {
  projectId: string | null;
  accessToken: string | null;
}

export interface FcmTransportOptions {
  authProvider: FcmAuthProvider;
  fetchImpl?: typeof fetch;
  onInvalidToken?: (deviceId: string, detail: string, failedToken?: string | null) => void;
}

function isFcmTransportOptions(
  input: FcmConfig | FcmTransportOptions,
): input is FcmTransportOptions {
  return 'authProvider' in input;
}

export function isUnregisteredFcmError(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status === 400) {
    const upper = bodyText.toUpperCase();
    // Only clear a device's FCM token when Firebase explicitly reports a bad/unregistered
    // registration token — NEVER wipe a valid token on an unrelated payload INVALID_ARGUMENT.
    return (
      upper.includes('UNREGISTERED') ||
      upper.includes('NOT A VALID FCM REGISTRATION TOKEN') ||
      upper.includes('INVALID REGISTRATION TOKEN') ||
      upper.includes('REGISTRATION-TOKEN-NOT-REGISTERED') ||
      upper.includes('INVALID-REGISTRATION-TOKEN') ||
      upper.includes('MISMATCHED_CREDENTIAL') ||
      upper.includes('SENDER_ID_MISMATCH')
    );
  }
  return false;
}

/**
 * Production Firebase Cloud Messaging (HTTP v1) data-only push transport.
 * Supports Google Service Account RS256 OAuth2 auto-refreshing tokens as well as
 * static bearer token overrides for testing. Never fakes delivery when unconfigured.
 */
export class FcmPushTransport implements PushTransport {
  public readonly provider: PushProvider = 'fcm';
  private readonly authProvider: FcmAuthProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly onInvalidToken?: (
    deviceId: string,
    detail: string,
    failedToken?: string | null,
  ) => void;

  constructor(configOrOptions: FcmConfig | FcmTransportOptions) {
    if (isFcmTransportOptions(configOrOptions)) {
      this.authProvider = configOrOptions.authProvider;
      this.fetchImpl = configOrOptions.fetchImpl ?? fetch;
      this.onInvalidToken = configOrOptions.onInvalidToken;
    } else {
      this.authProvider = new FcmAuthProvider({
        projectId: configOrOptions.projectId,
        staticAccessToken: configOrOptions.accessToken,
      });
      this.fetchImpl = fetch;
    }
  }

  public isConfigured(): boolean {
    return this.authProvider.isConfigured();
  }

  public getProjectId(): string | null {
    return this.authProvider.getProjectId();
  }

  public getAuthMode(): 'service_account' | 'static_token' | 'unconfigured' {
    return this.authProvider.authMode();
  }

  public buildFcmV1Body(device: DeviceRow, payload: PushWakeupPayload) {
    const data: Record<string, string> = {
      type: 'device_surface_update',
      deviceId: payload.deviceId,
      grantId: payload.grantId,
      paneId: payload.paneId,
      seq: String(payload.seq),
      actorId: payload.actorId,
      reason: payload.reason,
      debounceMs: String(payload.debounceMs),
    };
    if (payload.syncUpdatedAt) {
      data.syncUpdatedAt = payload.syncUpdatedAt;
    }
    if (payload.deliveryId) {
      data.deliveryId = payload.deliveryId;
    }
    if (payload.tempWallpaperId) {
      data.tempWallpaperId = payload.tempWallpaperId;
    }
    if (payload.tempWallpaperVersion !== undefined) {
      data.tempWallpaperVersion = String(payload.tempWallpaperVersion);
    }
    if (payload.durationMs !== undefined && payload.durationMs > 0) {
      data.durationMs = String(payload.durationMs);
    }
    if (payload.expiresAt) {
      data.expiresAt = payload.expiresAt;
    }

    let ttlSeconds = 86_400;
    if (payload.expiresAt) {
      const expMs = Date.parse(payload.expiresAt);
      if (Number.isFinite(expMs)) {
        const remainingSec = Math.floor((expMs - Date.now()) / 1000);
        if (remainingSec > 0) {
          ttlSeconds = Math.min(86_400, Math.max(60, remainingSec));
        }
      }
    }

    return {
      message: {
        token: device.push_token,
        android: {
          priority: 'HIGH',
          collapse_key: `pane_${payload.paneId}`,
          ttl: `${ttlSeconds}s`,
        },
        // Data-only payload (no `notification` block) so Android invokes
        // PaneFirebaseMessagingService.onMessageReceived even when backgrounded or swiped away,
        // which immediately enqueues an expedited WorkManager job. Privacy-first: no senderName
        // or signed image URL is embedded in FCM; the worker fetches over authenticated HTTPS.
        data,
      },
    };
  }

  private async sendFcmMessage(
    device: DeviceRow,
    body: Record<string, unknown>,
    allowAuthRetry = true,
  ): Promise<PushDispatchResult> {
    if (!device.push_token) {
      return {
        deviceId: device.id,
        provider: 'fcm',
        delivered: false,
        queuedForReconnect: true,
        reason: 'Device has no registered FCM push token',
      };
    }

    const projectId = this.authProvider.getProjectId();
    if (!this.isConfigured() || !projectId) {
      return {
        deviceId: device.id,
        provider: 'fcm',
        delivered: false,
        queuedForReconnect: true,
        reason:
          'FCM transport not configured on server (set PANE_FCM_SERVICE_ACCOUNT_PATH or PANE_FCM_SERVICE_ACCOUNT_JSON)',
      };
    }

    try {
      const accessToken = await this.authProvider.getAccessToken(!allowAuthRetry);
      if (!accessToken) {
        return {
          deviceId: device.id,
          provider: 'fcm',
          delivered: false,
          queuedForReconnect: true,
          reason: 'Unable to obtain FCM OAuth2 access token',
        };
      }

      const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
        projectId,
      )}/messages:send`;
      const res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });

      if (res.status === 401 && allowAuthRetry) {
        this.authProvider.invalidate();
        return this.sendFcmMessage(device, body, false);
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        if (isUnregisteredFcmError(res.status, errBody)) {
          this.onInvalidToken?.(device.id, `FCM HTTP ${res.status}`, device.push_token);
        }
        return {
          deviceId: device.id,
          provider: 'fcm',
          delivered: false,
          queuedForReconnect: true,
          reason: `FCM HTTP ${res.status}`,
        };
      }

      const respJson = (await res.json().catch(() => null)) as { name?: string } | null;
      const fcmMessageId = typeof respJson?.name === 'string' ? respJson.name : null;
      const deliveryId =
        typeof (body.message as { data?: Record<string, string> } | undefined)?.data
          ?.deliveryId === 'string'
          ? (body.message as { data?: Record<string, string> }).data!.deliveryId
          : null;
      if (!process.env.VITEST) {
        console.log(
          JSON.stringify({
            event: 'delivery.fcm_accepted',
            deliveryId,
            deviceId: device.id,
            fcmMessageId,
            projectId,
          }),
        );
      }

      return {
        deviceId: device.id,
        provider: 'fcm',
        delivered: true,
        queuedForReconnect: false,
        reason: 'Dispatched via FCM HTTP v1 data-only message',
      };
    } catch (err) {
      return {
        deviceId: device.id,
        provider: 'fcm',
        delivered: false,
        queuedForReconnect: true,
        reason: err instanceof Error ? err.message : 'FCM network error',
      };
    }
  }

  public async dispatch(
    device: DeviceRow,
    payload: PushWakeupPayload,
  ): Promise<PushDispatchResult> {
    if (payload.expiresAt) {
      const expMs = Date.parse(payload.expiresAt);
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        return {
          deviceId: device.id,
          provider: 'fcm',
          delivered: false,
          queuedForReconnect: false,
          reason: 'Delivery already expired; skipped FCM dispatch',
        };
      }
    }
    return this.sendFcmMessage(device, this.buildFcmV1Body(device, payload));
  }

  public async dispatchTrustGrantRevoked(
    device: DeviceRow,
    params: { grantId: string; reason: string },
  ): Promise<PushDispatchResult> {
    return this.sendFcmMessage(device, {
      message: {
        token: device.push_token,
        android: {
          // Silent control message (never posts a user-visible notification) -> use NORMAL
          // priority so it never hurts Android's rolling 7-day high-priority FCM reputation.
          priority: 'NORMAL',
          collapse_key: `pane_revoke_${params.grantId}`,
          ttl: '3600s',
        },
        data: {
          type: 'trust_grant_revoked',
          deviceId: device.id,
          grantId: params.grantId,
          reason: params.reason.slice(0, 140),
        },
      },
    });
  }

  public async dispatchStickyNoteReceived(
    device: DeviceRow,
    params: { noteId: string },
  ): Promise<PushDispatchResult> {
    return this.sendFcmMessage(device, {
      message: {
        token: device.push_token,
        android: {
          priority: 'HIGH',
          collapse_key: `pane_sticky_${params.noteId}`,
          ttl: '86400s',
        },
        // Privacy-first wakeup only: never send message text or sender identity via Google FCM.
        // The Android app fetches the note securely over authenticated HTTPS from Pane server.
        data: {
          type: 'sticky_note_received',
          deviceId: device.id,
          noteId: params.noteId,
        },
      },
    });
  }
}

/**
 * Coordinates surface update wakeups across all authorized devices linked to a Pane.
 * Always persists pending sync state FIRST for offline recovery, uses an active WebSocket
 * immediately when connected (zero duplicate push), and routes to FCM (when configured)
 * to wake closed Android devices across different networks over the internet.
 */
export class SurfacePushDispatcher {
  private readonly transports = new Map<PushProvider, PushTransport>();
  private readonly fcmTransport: FcmPushTransport | null = null;
  private readonly apnsTransport: ApnsPushTransport | null = null;

  constructor(
    private readonly devices: DeviceRepository,
    private readonly trustGrants: TrustGrantRepository,
    private readonly lanTransport: LanWebSocketPushTransport,
    extraTransports: PushTransport[] = [],
  ) {
    this.transports.set(lanTransport.provider, lanTransport);
    for (const transport of extraTransports) {
      this.transports.set(transport.provider, transport);
      if (transport instanceof FcmPushTransport) {
        this.fcmTransport = transport;
      } else if (transport instanceof ApnsPushTransport) {
        this.apnsTransport = transport;
      }
    }
  }

  public isFcmConfigured(): boolean {
    return Boolean(this.fcmTransport?.isConfigured());
  }

  public isApnsConfigured(): boolean {
    return Boolean(this.apnsTransport?.isConfigured());
  }

  public getApnsStatus(): {
    configured: boolean;
    bundleId: string | null;
    sandbox: boolean;
  } {
    return {
      configured: this.isApnsConfigured(),
      bundleId: this.apnsTransport?.getBundleId() ?? null,
      sandbox: this.apnsTransport?.isSandbox() ?? false,
    };
  }

  public getFcmStatus(): {
    configured: boolean;
    projectId: string | null;
    authMode: 'service_account' | 'static_token' | 'unconfigured';
  } {
    return {
      configured: this.isFcmConfigured(),
      projectId: this.fcmTransport?.getProjectId() ?? null,
      authMode: this.fcmTransport?.getAuthMode() ?? 'unconfigured',
    };
  }

  public async dispatchToTarget(params: {
    device: DeviceRow;
    ownerUserId: string;
    grantId: string;
    paneId: string;
    seq: number;
    actorId: string;
    senderDisplayName?: string;
    reason: 'pane_ops' | 'wallpaper_change' | 'manual_sync';
    debounceMs?: number;
    deliveryId?: string;
    tempWallpaperId?: string;
    tempWallpaperVersion?: number;
    originalAssetId?: string | null;
    originalWallpaperVersion?: number;
    durationMs?: number;
    expiresAt?: string | null;
  }): Promise<PushDispatchResult> {
    // Mark pending FIRST so offline devices always catch up cleanly with a monotonic sync marker
    const syncUpdatedAt = this.devices.markPendingSync(params.device.id, params.paneId);

    const payload: PushWakeupPayload = {
      deviceId: params.device.id,
      ownerUserId: params.ownerUserId,
      grantId: params.grantId,
      paneId: params.paneId,
      seq: params.seq,
      actorId: params.actorId,
      ...(params.senderDisplayName ? { senderDisplayName: params.senderDisplayName } : {}),
      reason: params.reason,
      debounceMs: params.debounceMs ?? params.device.debounce_ms,
      syncUpdatedAt,
      deliveryId: params.deliveryId ?? params.tempWallpaperId ?? `${params.paneId}:${params.seq}:${syncUpdatedAt}`,
      ...(params.tempWallpaperId ? { tempWallpaperId: params.tempWallpaperId } : {}),
      ...(params.tempWallpaperVersion !== undefined
        ? { tempWallpaperVersion: params.tempWallpaperVersion }
        : {}),
      ...(params.originalAssetId !== undefined
        ? { originalAssetId: params.originalAssetId }
        : {}),
      ...(params.originalWallpaperVersion !== undefined
        ? { originalWallpaperVersion: params.originalWallpaperVersion }
        : {}),
      ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
      ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    };

    // Step 1: Always attempt active WebSocket delivery first (LAN ws:// or Internet wss://).
    // If already connected over WS, stop here so we NEVER double-deliver over FCM.
    const wsResult = await this.lanTransport.dispatch(params.device, payload);
    if (wsResult.delivered) {
      return wsResult;
    }

    // Step 2: Closed app / different network — route via FCM HTTP v1 if device registered an FCM token
    if (params.device.push_provider !== 'lan_ws' && params.device.push_provider !== 'none') {
      const providerTransport = this.transports.get(params.device.push_provider);
      if (providerTransport) {
        return providerTransport.dispatch(params.device, payload);
      }
    }

    return wsResult;
  }

  public async notifyTrustGrantRevoked(params: {
    deviceId: string;
    grantId: string;
    reason: string;
  }): Promise<void> {
    if (!this.fcmTransport || !this.fcmTransport.isConfigured()) return;
    const device = this.devices.findActiveRawById(params.deviceId);
    if (!device || device.push_provider !== 'fcm' || !device.push_token) return;
    await this.fcmTransport
      .dispatchTrustGrantRevoked(device, {
        grantId: params.grantId,
        reason: params.reason,
      })
      .catch(() => {});
  }

  /**
   * High-priority privacy-first FCM wakeup for standalone Sticky Notes (`POST /api/sticky-notes`).
   * Only dispatches to the recipient's active FCM devices that do NOT already have a live
   * WebSocket connection, sending strictly `{ type, deviceId, noteId }` (zero message text
   * or sender content) so the Android client fetches the note securely over HTTPS after auth.
   */
  public async notifyStickyNoteReceived(
    note: StickyNoteRecord,
  ): Promise<PushDispatchResult[]> {
    if (!this.fcmTransport || !this.fcmTransport.isConfigured()) return [];
    const fcmDevices = this.devices.listActiveFcmDevicesForUser(note.recipientId);
    const offlineDevices = fcmDevices.filter(
      (device) => !this.lanTransport.hasActiveDeviceConnection(note.recipientId, device.id),
    );
    if (offlineDevices.length === 0) return [];

    return Promise.all(
      offlineDevices.map((device) =>
        this.fcmTransport!
          .dispatchStickyNoteReceived(device, {
            noteId: note.id,
          })
          .catch(
            (err): PushDispatchResult => ({
              deviceId: device.id,
              provider: 'fcm',
              delivered: false,
              queuedForReconnect: true,
              reason: err instanceof Error ? err.message : 'FCM dispatch failed',
            }),
          ),
      ),
    );
  }

  /**
   * Explicit manual "Send Pane" delivery to all active one-time-approved devices
   * owned by `recipientUserId` for sender `actorId`.
   */
  public async sendPaneToAuthorizedDevices(params: {
    paneId: string;
    actorId: string;
    senderDisplayName?: string;
    recipientUserId: string;
    seq: number;
    tempWallpaperByDevice?: Map<
      string,
      {
        id: string;
        version: number;
        originalAssetId: string | null;
        originalWallpaperVersion: number;
        durationMs?: number;
        expiresAt?: string | null;
        skipDispatch?: boolean;
        alreadyPending?: boolean;
        alreadyFinalizedAs?: 'applied' | 'declined' | 'superseded';
      }
    >;
    onTargetSelected?: (target: ReturnType<TrustGrantRepository['findActiveTargetsForManualSend']>[number]) => {
      id: string;
      version: number;
      originalAssetId: string | null;
      originalWallpaperVersion: number;
      durationMs?: number;
      expiresAt?: string | null;
      skipDispatch?: boolean;
      alreadyPending?: boolean;
      alreadyFinalizedAs?: 'applied' | 'declined' | 'superseded';
    } | null;
  }): Promise<Array<{ target: ReturnType<TrustGrantRepository['findActiveTargetsForManualSend']>[number]; result: PushDispatchResult; tempWallpaper?: { id: string; version: number; originalAssetId: string | null; originalWallpaperVersion: number; durationMs?: number; expiresAt?: string | null; skipDispatch?: boolean; alreadyPending?: boolean; alreadyFinalizedAs?: 'applied' | 'declined' | 'superseded' } | null }>> {
    const targets = this.trustGrants.findActiveTargetsForManualSend({
      paneId: params.paneId,
      actorUserId: params.actorId,
      recipientUserId: params.recipientUserId,
    });

    for (const target of targets) {
      // Only bind if the grant has never been bound yet; never silently move an existing grant to another Pane
      this.trustGrants.bindGrantToPaneIfUnbound(target.grantId, params.paneId);
    }

    return Promise.all(
      targets.map(async (target) => {
        const tempMeta =
          params.onTargetSelected?.(target) ??
          params.tempWallpaperByDevice?.get(target.device.id) ??
          null;
        if (tempMeta?.skipDispatch) {
          const isStillPending = Boolean(tempMeta.alreadyPending);
          const wasNotDelivered =
            tempMeta.alreadyFinalizedAs === 'declined' ||
            tempMeta.alreadyFinalizedAs === 'superseded';
          return {
            target,
            result: {
              deviceId: target.device.id,
              provider: target.device.push_provider,
              delivered: !isStillPending && !wasNotDelivered,
              queuedForReconnect: isStillPending,
              reason: isStillPending
                ? 'Idempotent delivery already queued for device'
                : wasNotDelivered
                  ? `Idempotent delivery previously ${tempMeta.alreadyFinalizedAs}`
                  : 'Idempotent delivery already finalized on device',
            },
            tempWallpaper: tempMeta,
          };
        }
        const result = await this.dispatchToTarget({
          device: target.device,
          ownerUserId: target.ownerUserId,
          grantId: target.grantId,
          paneId: params.paneId,
          seq: params.seq,
          actorId: params.actorId,
          ...(params.senderDisplayName ? { senderDisplayName: params.senderDisplayName } : {}),
          reason: 'manual_sync',
          debounceMs: 0,
          ...(tempMeta
            ? {
                deliveryId: tempMeta.id,
                tempWallpaperId: tempMeta.id,
                tempWallpaperVersion: tempMeta.version,
                originalAssetId: tempMeta.originalAssetId,
                originalWallpaperVersion: tempMeta.originalWallpaperVersion,
                ...(tempMeta.durationMs !== undefined ? { durationMs: tempMeta.durationMs } : {}),
                ...(tempMeta.expiresAt !== undefined ? { expiresAt: tempMeta.expiresAt } : {}),
              }
            : {}),
        });
        return { target, result, tempWallpaper: tempMeta };
      }),
    );
  }

  public async notifyAuthorizedDevicesForPane(params: {
    paneId: string;
    actorId: string;
    seq: number;
    reason: 'pane_ops' | 'wallpaper_change' | 'manual_sync';
  }): Promise<PushDispatchResult[]> {
    const targets = this.trustGrants.findActiveTargetsForPaneEdit(
      params.paneId,
      params.actorId,
    );

    return Promise.all(
      targets.map((target) =>
        this.dispatchToTarget({
          device: target.device,
          ownerUserId: target.ownerUserId,
          grantId: target.grantId,
          paneId: target.paneId,
          seq: params.seq,
          actorId: params.actorId,
          reason: params.reason,
        }),
      ),
    );
  }
}

export { FcmAuthProvider, type FcmAuthConfig };
