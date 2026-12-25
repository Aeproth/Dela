import {
  collectReferencedAssetIds,
  reduceCanvasOps,
  type CanvasState,
  type NativeIntegrationConfig,
  type StickyNoteRecord,
  type TargetOS,
} from '@pane/shared';
import { api } from './api.js';
import {
  ASPECT_SPECS,
  ensureEmojiFontLoaded,
  renderCanvasToContext,
} from './canvas-renderer.js';
import { getExistingLocalDeviceId } from './device.js';
import { readStorage, writeStorage } from './storage.js';
import {
  applyDesktopWallpaper,
  clearActiveTempWallpaper,
  clearLatestOverlayNote,
  DEFAULT_NATIVE_CONFIG,
  ensureWindowsSyncAgent,
  getMonitors,
  getNativeConfig,
  getPlatformCapabilities,
  getWindowsSyncAgentStatus,
  isTauriRuntime,
  restoreOriginalWallpaper,
  sendNativeNotification,
  setActiveTempWallpaper,
  showStickyOverlay,
  syncAndroidTrustGrants,
  triggerAndroidSyncNow,
  triggerWindowsSyncNow,
  updateTrayStatus,
} from './platform.js';
import { realtimeClient, type RealtimeStatus } from './realtime.js';

async function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

/**
 * Renders a Pane at target monitor resolution (or aspect preset default)
 * without opening the visual editor.
 */
export async function renderPaneToWallpaperPng(
  paneId: string,
  targetMonitorId: string | null,
): Promise<{ blob: Blob; seq: number; title: string }> {
  const detail = await api.getPane(paneId);
  const reduced = reduceCanvasOps(paneId, detail.ops);
  const state: CanvasState = {
    ...reduced,
    backgroundAssetId: reduced.backgroundAssetId ?? detail.backgroundAssetId,
    backgroundCrop: reduced.backgroundCrop ?? detail.backgroundCrop,
  };

  let bgImage: HTMLImageElement | null = null;
  if (state.backgroundAssetId) {
    try {
      const blob = await api.fetchAssetBlob(`/api/assets/${state.backgroundAssetId}`);
      bgImage = await loadImageFromBlob(blob);
    } catch {
      bgImage = null;
    }
  }

  const assetImages = new Map<string, HTMLImageElement>();
  const objectAssetIds = collectReferencedAssetIds(state, false);
  await Promise.all(
    objectAssetIds.map(async (assetId) => {
      try {
        const blob = await api.fetchAssetBlob(`/api/assets/${assetId}`);
        const img = await loadImageFromBlob(blob);
        assetImages.set(assetId, img);
      } catch {
        // Ignore single missing asset cleanly
      }
    }),
  );

  let width = ASPECT_SPECS[detail.aspectRatio].exportWidth;
  let height = ASPECT_SPECS[detail.aspectRatio].exportHeight;

  // Match actual connected Windows monitor resolution when available
  const monitors = await getMonitors().catch(() => []);
  const chosen =
    (targetMonitorId
      ? monitors.find((m) => m.id === targetMonitorId)
      : monitors.find((m) => m.isPrimary)) ?? monitors[0];
  if (chosen && chosen.width >= 800 && chosen.height >= 600) {
    width = Math.min(chosen.width, 3840);
    height = Math.min(chosen.height, 2160);
  }

  await ensureEmojiFontLoaded();

  const offscreen = document.createElement('canvas');
  offscreen.width = width;
  offscreen.height = height;
  const ctx = offscreen.getContext('2d');
  if (!ctx) throw new Error('Offscreen 2D context unavailable');

  renderCanvasToContext(ctx, width, height, state, {
    backgroundImage: bgImage,
    assetImages,
    backgroundFill: state.backgroundColor ?? (bgImage ? '#000000' : '#ffffff'),
    selectedObjectId: null,
    showPhoneSafeZones: false,
    highQuality: true,
  });

  const blob = await new Promise<Blob>((resolve, reject) => {
    offscreen.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))),
      'image/png',
      1,
    );
  });

  return {
    blob,
    seq: Math.max(state.lastSeq, detail.currentSeq),
    title: detail.title,
  };
}

/**
 * Persistent background sync orchestrator that runs for the lifetime of an
 * authenticated session — even while the main Pane window is closed to the
 * Windows System Tray.
 */
export class BackgroundSyncManager {
  private config: NativeIntegrationConfig = { ...DEFAULT_NATIVE_CONFIG };
  private platformOs: TargetOS = 'web';
  private lastAppliedSeqByPane = new Map<string, number>();
  private lastAppliedSyncMarkerByPane = new Map<string, string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private startGeneration = 0;
  private applying = false;
  private pendingApplyTask: {
    paneId: string;
    syncMarker?: string;
    tempWallpaperId?: string | null;
    tempWallpaperVersion?: number;
    originalAssetId?: string | null;
    originalWallpaperVersion?: number;
    senderDisplayName?: string;
  } | null = null;
  private unsubMsg: (() => void) | null = null;
  private unsubStatus: (() => void) | null = null;
  private unsubOnline: (() => void) | null = null;
  private unsubTrayEvent: (() => void) | null = null;
  private unsubTempRevertEvent: (() => void) | null = null;
  private inFlightRevertIds = new Set<string>();
  private recentlyRevertedIds = new Map<string, number>();

  public markTempRevertStarted(tempId: string): void {
    this.inFlightRevertIds.add(tempId);
  }

  public markTempRevertFinished(tempId: string, succeeded: boolean): void {
    this.inFlightRevertIds.delete(tempId);
    if (succeeded) {
      this.recentlyRevertedIds.set(tempId, Date.now());
    }
  }

  private isTempRevertHandled(tempId: string): boolean {
    if (this.inFlightRevertIds.has(tempId)) return true;
    const doneAt = this.recentlyRevertedIds.get(tempId);
    if (doneAt !== undefined) {
      if (Date.now() - doneAt < 30_000) return true;
      this.recentlyRevertedIds.delete(tempId);
    }
    return false;
  }

  private getMarkerStorageKey(deviceId: string): string {
    return `pane.appliedMarkers.v1:${deviceId}`;
  }

  private hydratePersistedMarkers(): void {
    const localDeviceId = getExistingLocalDeviceId();
    if (!localDeviceId) return;
    const raw = readStorage(this.getMarkerStorageKey(localDeviceId));
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, string>;
      for (const [paneId, marker] of Object.entries(parsed)) {
        if (typeof marker === 'string' && marker.length > 0) {
          this.lastAppliedSyncMarkerByPane.set(paneId, marker);
        }
      }
    } catch {
      // Ignore malformed marker cache
    }
  }

  private persistAppliedMarker(paneId: string, marker: string): void {
    this.lastAppliedSyncMarkerByPane.set(paneId, marker);
    const localDeviceId = getExistingLocalDeviceId();
    if (!localDeviceId) return;
    const obj: Record<string, string> = {};
    const entries = Array.from(this.lastAppliedSyncMarkerByPane.entries()).slice(-50);
    for (const [k, v] of entries) {
      obj[k] = v;
    }
    writeStorage(this.getMarkerStorageKey(localDeviceId), JSON.stringify(obj));
  }

  public async start(initialOs?: TargetOS): Promise<void> {
    if (this.active) return;
    this.active = true;
    const myGen = ++this.startGeneration;
    if (initialOs) {
      this.platformOs = initialOs;
    }
    this.hydratePersistedMarkers();

    // Register event listeners synchronously BEFORE awaiting Tauri IPC so early WS pushes
    // delivered immediately on reconnect are never missed.
    this.unsubStatus = realtimeClient.onStatusChange((status) => {
      void this.syncTrayStatus(status);
      if (status === 'connected') {
        void this.syncPendingAuthorizedSurfaces();
      }
    });

    if (typeof window !== 'undefined') {
      const onOnline = () => {
        if (this.active) {
          realtimeClient.ensureConnected();
          void this.syncPendingAuthorizedSurfaces();
        }
      };
      window.addEventListener('online', onOnline);
      this.unsubOnline = () => window.removeEventListener('online', onOnline);
    }

    this.unsubMsg = realtimeClient.onMessage((msg) => {
      if (msg.type === 'sticky_note_received') {
        void this.handleIncomingStickyNote(msg.note);
      } else if (
        msg.type === 'sticky_note_updated' ||
        msg.type === 'sticky_note_deleted' ||
        msg.type === 'sticky_note_read'
      ) {
        if (this.platformOs !== 'android' && isTauriRuntime()) {
          if (msg.type === 'sticky_note_deleted' || msg.type === 'sticky_note_read') {
            void clearLatestOverlayNote().catch(() => {});
          }
          void import('@tauri-apps/api/event')
            .then(({ emit }) => emit('pane:sticky-notes-changed', { type: msg.type }))
            .catch(() => {});
        }
      } else if (msg.type === 'device_bound') {
        if (msg.hasPendingSync) {
          void this.syncPendingAuthorizedSurfaces();
        }
      } else if (msg.type === 'device_surface_update') {
        const localDeviceId = getExistingLocalDeviceId();
        if (localDeviceId && msg.deviceId === localDeviceId) {
          // Immediately confirm receipt back to server/sender (separate from OS-confirmed apply!)
          realtimeClient.sendSurfaceReceived({
            deviceId: localDeviceId,
            paneId: msg.paneId,
            seq: msg.seq,
            syncUpdatedAt: msg.syncUpdatedAt,
            tempWallpaperId: msg.tempWallpaperId,
          });
          if (this.platformOs === 'android') {
            // Single Android sync pipeline: delegate exclusively to Kotlin WorkManager (PaneSyncWorker)
            void triggerAndroidSyncNow(msg.paneId).catch(() => {});
          } else if (this.platformOs === 'windows' && isTauriRuntime()) {
            // Single Windows sync pipeline: delegate background desktop wallpaper apply to the
            // independent native Rust `--sync-agent` so UI and agent never double-apply!
            void getWindowsSyncAgentStatus()
              .then((st) => {
                if (st.supported && st.running) {
                  // When `--sync-agent` already holds its own live WS, it receives this exact
                  // `device_surface_update` directly — avoid triggering a redundant GUI sync pass.
                  if (st.wsConnected) {
                    return undefined;
                  }
                  return triggerWindowsSyncNow().then(() => undefined);
                }
                if (msg.reason === 'manual_sync' || msg.debounceMs <= 0) {
                  return this.applyPaneNow(msg.paneId, true, {
                    force: true,
                    syncMarker: msg.syncUpdatedAt,
                    tempWallpaperId: msg.tempWallpaperId ?? null,
                    tempWallpaperVersion: msg.tempWallpaperVersion ?? 0,
                    originalAssetId: msg.originalAssetId ?? null,
                    originalWallpaperVersion: msg.originalWallpaperVersion ?? 0,
                  }).then(() => undefined);
                }
                this.scheduleWallpaperRefresh(msg.paneId, msg.seq, msg.debounceMs, true);
                return undefined;
              })
              .catch(() => {});
          } else if (msg.reason === 'manual_sync' || msg.debounceMs <= 0) {
            void this.applyPaneNow(msg.paneId, true, {
              force: true,
              syncMarker: msg.syncUpdatedAt,
              tempWallpaperId: msg.tempWallpaperId ?? null,
              tempWallpaperVersion: msg.tempWallpaperVersion ?? 0,
              originalAssetId: msg.originalAssetId ?? null,
              originalWallpaperVersion: msg.originalWallpaperVersion ?? 0,
            });
          } else {
            this.scheduleWallpaperRefresh(msg.paneId, msg.seq, msg.debounceMs, true);
          }
        }
      } else if (msg.type === 'temp_wallpaper_updated') {
        const localDeviceId = getExistingLocalDeviceId();
        const rec = msg.temporaryWallpaper;
        if (
          this.platformOs !== 'android' &&
          localDeviceId &&
          rec.deviceId === localDeviceId
        ) {
          if (rec.status === 'kept_permanent') {
            void clearActiveTempWallpaper(rec.id, true, true).catch(() => {});
          } else if (
            rec.status === 'reverted' ||
            rec.status === 'declined' ||
            rec.status === 'superseded'
          ) {
            void clearActiveTempWallpaper(rec.id, false, false).catch(() => {});
          } else if (rec.status === 'expired_pending_revert') {
            if (this.platformOs === 'windows' && isTauriRuntime()) {
              void getWindowsSyncAgentStatus()
                .then((st) => {
                  if (st.supported && st.running && st.wsConnected) return;
                  return this.reconcileExpiredDesktopTempWallpapers(localDeviceId);
                })
                .catch(() => {
                  void this.reconcileExpiredDesktopTempWallpapers(localDeviceId);
                });
            } else {
              void this.reconcileExpiredDesktopTempWallpapers(localDeviceId);
            }
          }
        }
      } else if (msg.type === 'trust_grant_revoked') {
        const localDeviceId = getExistingLocalDeviceId();
        if (localDeviceId && msg.deviceId === localDeviceId && this.debounceTimer) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
        if (this.platformOs === 'android') {
          void this.refreshAndroidTrustMirror();
        }
      } else if (msg.type === 'trust_grant_updated') {
        if (this.platformOs === 'android') {
          void this.refreshAndroidTrustMirror();
        }
      }
      // NOTE: Deliberately do NOT react to `ops_broadcast` or `pane_joined` for OS wallpaper changes.
      // Live in-app canvas sync remains active in PaneStudioView, while OS wallpapers only update
      // on explicit manual "Send Pane" (`device_surface_update` / `pending-sync`).
    });

    const [cfg, caps] = await Promise.all([
      getNativeConfig().catch(() => ({ ...DEFAULT_NATIVE_CONFIG })),
      getPlatformCapabilities().catch(() => null),
    ]);
    if (!this.active || this.startGeneration !== myGen) return;
    this.config = cfg;
    if (caps?.os) {
      this.platformOs = caps.os;
    }

    if (isTauriRuntime()) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        if (!this.active || this.startGeneration !== myGen) return;
        const unsubTray = await listen('pane:tray-sync-now', () => {
          realtimeClient.connect();
          void this.syncPendingAuthorizedSurfaces();
        });
        if (!this.active || this.startGeneration !== myGen) {
          unsubTray();
          return;
        }
        this.unsubTrayEvent = unsubTray;

        const unsubRevert = await listen<{
          tempWallpaperId?: string;
          reverted?: boolean;
          homeRestored?: boolean;
          lockRestored?: boolean;
          errorMessage?: string | null;
        }>('pane:temp-wallpaper-reverted', (event) => {
          const payload = event.payload;
          if (!payload?.tempWallpaperId) return;
          if (this.isTempRevertHandled(payload.tempWallpaperId)) return;
          if (payload.reverted) {
            this.recentlyRevertedIds.set(payload.tempWallpaperId, Date.now());
          }
          void api
            .confirmTemporaryWallpaperReverted(payload.tempWallpaperId, {
              reverted: Boolean(payload.reverted),
              homeRestored: Boolean(payload.homeRestored),
              lockRestored: Boolean(payload.lockRestored),
              errorMessage: payload.errorMessage ?? null,
            })
            .catch(() => {});
        });
        if (!this.active || this.startGeneration !== myGen) {
          unsubRevert();
          this.unsubTrayEvent?.();
          this.unsubTrayEvent = null;
          return;
        }
        this.unsubTempRevertEvent = unsubRevert;
      } catch {
        // Ignore if event listener unavailable
      }
    }

    if (realtimeClient.getStatus() === 'connected') {
      void this.syncPendingAuthorizedSurfaces();
    }
  }

  public stop(): void {
    this.active = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingApplyTask = null;
    this.lastAppliedSeqByPane.clear();
    this.lastAppliedSyncMarkerByPane.clear();
    this.inFlightRevertIds.clear();
    this.recentlyRevertedIds.clear();
    this.unsubMsg?.();
    this.unsubMsg = null;
    this.unsubStatus?.();
    this.unsubStatus = null;
    this.unsubOnline?.();
    this.unsubOnline = null;
    this.unsubTrayEvent?.();
    this.unsubTrayEvent = null;
    this.unsubTempRevertEvent?.();
    this.unsubTempRevertEvent = null;
  }

  public setConfig(next: NativeIntegrationConfig): void {
    this.config = next;
  }

  private async syncTrayStatus(status: RealtimeStatus): Promise<void> {
    const label =
      status === 'connected'
        ? 'Pane · Live Connected'
        : status === 'offline'
          ? 'Pane · Offline'
          : status === 'reconnecting'
            ? 'Pane · Reconnecting…'
            : 'Pane · Disconnected';
    await updateTrayStatus(label, `${label} (Ready for Send Pane)`);
  }

  private async refreshAndroidTrustMirror(): Promise<void> {
    if (this.platformOs !== 'android' || !isTauriRuntime()) return;
    try {
      const overview = await api.listTrustGrants();
      await syncAndroidTrustGrants(overview.incomingForMyDevices);
    } catch {
      // Non-fatal offline retry later
    }
  }

  public async syncPendingAuthorizedSurfaces(): Promise<void> {
    if (!this.active || !isTauriRuntime()) return;
    const localDeviceId = getExistingLocalDeviceId();
    if (!localDeviceId) return;
    try {
      if (this.platformOs === 'android') {
        await this.refreshAndroidTrustMirror();
        const pending = await api.getDevicePendingSync(localDeviceId);
        if (pending.some((p) => p.allowWallpaper || p.allowHomeStickies)) {
          // Single Android pipeline: let WorkManager (PaneSyncWorker) fetch, render, apply, and ack once
          await triggerAndroidSyncNow(null);
        }
        return;
      }

      if (this.platformOs === 'windows') {
        const agentStatus = await ensureWindowsSyncAgent().catch(() => null);
        if (agentStatus?.supported && agentStatus.running) {
          await triggerWindowsSyncNow().catch(() => {});
          return;
        }
      }

      const pending = await api.getDevicePendingSync(localDeviceId);
      const nowMs = Date.now();
      const wallpaperPending = pending.filter((p) => {
        if (!p.allowWallpaper) return false;
        if (p.expiresAt) {
          const expMs = Date.parse(p.expiresAt);
          if (Number.isFinite(expMs) && expMs <= nowMs) return false;
        }
        return true;
      });
      const newestWallpaper = wallpaperPending[0];
      if (newestWallpaper) {
        const appliedNewest = await this.applyPaneNow(newestWallpaper.paneId, true, {
          force: Boolean(newestWallpaper.forceApply),
          syncMarker: newestWallpaper.pendingUpdatedAt,
          tempWallpaperId: newestWallpaper.tempWallpaperId ?? null,
          tempWallpaperVersion: newestWallpaper.tempWallpaperVersion ?? 0,
          originalAssetId: newestWallpaper.originalAssetId ?? null,
          originalWallpaperVersion: newestWallpaper.originalWallpaperVersion ?? 0,
          senderDisplayName: newestWallpaper.granteeDisplayName,
        });
        // D-06: If multiple friends sent wallpapers while offline and the newest applied cleanly,
        // drain older shadowed pending wallpaper entries with `status: 'superseded'` + `tempWallpaperId`
        // so the server never starts a 24h timer for an unapplied older photo.
        if (appliedNewest && wallpaperPending.length > 1) {
          for (const older of wallpaperPending.slice(1)) {
            if (older.pendingUpdatedAt) {
              this.persistAppliedMarker(older.paneId, older.pendingUpdatedAt);
            }
            await api
              .ackDeviceSync(localDeviceId, {
                paneId: older.paneId,
                appliedSeq: older.currentSeq,
                status: 'superseded',
                ...(older.pendingUpdatedAt ? { syncMarker: older.pendingUpdatedAt } : {}),
                ...(older.tempWallpaperId ? { tempWallpaperId: older.tempWallpaperId } : {}),
                errorMessage: 'Superseded by newer wallpaper in sync batch',
              })
              .catch(() => {});
          }
        }
      }

      // Reconcile any active or overdue 24h temporary wallpapers on Desktop
      await this.reconcileExpiredDesktopTempWallpapers(localDeviceId);
    } catch {
      // Non-fatal offline/unregistered device catch-up retry on next reconnect
    }
  }

  private async reconcileExpiredDesktopTempWallpapers(
    localDeviceId: string,
  ): Promise<void> {
    if (this.platformOs === 'android' || !isTauriRuntime()) return;
    if (typeof api.listActiveTemporaryWallpapers !== 'function') return;
    try {
      const records = await api.listActiveTemporaryWallpapers(localDeviceId);
      for (const rec of records) {
        if (rec.status === 'expired_pending_revert') {
          if (this.isTempRevertHandled(rec.id)) {
            continue;
          }
          this.inFlightRevertIds.add(rec.id);
          let succeeded = false;
          try {
            const restoreRes = await restoreOriginalWallpaper(true);
            const homeRestored = Boolean(restoreRes?.applied);
            await clearActiveTempWallpaper(rec.id, false).catch(() => {});
            await api
              .confirmTemporaryWallpaperReverted(rec.id, {
                reverted: true,
                homeRestored,
                lockRestored: false,
                ...(homeRestored
                  ? {}
                  : {
                      errorMessage:
                        'Kept your manually changed desktop wallpaper instead of overwriting it.',
                    }),
              })
              .catch(() => {});
            succeeded = true;
          } catch (err) {
            const msg =
              err instanceof Error
                ? err.message
                : 'No original desktop wallpaper backup available';
            await api
              .confirmTemporaryWallpaperReverted(rec.id, {
                reverted: false,
                homeRestored: false,
                lockRestored: false,
                errorMessage: msg,
              })
              .catch(() => {});
          } finally {
            this.markTempRevertFinished(rec.id, succeeded);
          }
        } else if (rec.status === 'applied' && rec.revertAt) {
          const revertMs = Date.parse(rec.revertAt);
          if (Number.isFinite(revertMs) && revertMs > 0) {
            await setActiveTempWallpaper({
              id: rec.id,
              version: rec.version,
              paneId: rec.paneId,
              paneTitle: rec.paneTitle,
              senderDisplayName: rec.sender.displayName,
              revertAtEpochMs: revertMs,
              originalLocalPath: this.config.originalWallpaperPath,
              originalAssetId: rec.originalAssetId,
              originalWallpaperVersion: rec.originalWallpaperVersion,
              keptPermanent: false,
            }).catch(() => {});
          }
        }
      }
    } catch {
      // Non-fatal offline retry later
    }
  }

  private scheduleWallpaperRefresh(
    paneId: string,
    seq: number,
    debounceMs = 2500,
    force = false,
  ): void {
    const last = this.lastAppliedSeqByPane.get(paneId) ?? -1;
    if (!force && seq <= last) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.applyPaneNow(paneId, true, { force });
    }, Math.max(250, Math.min(debounceMs, 15_000)));
  }

  public async applyPaneNow(
    paneId: string,
    notifyUser: boolean,
    opts?: {
      force?: boolean;
      syncMarker?: string;
      tempWallpaperId?: string | null;
      tempWallpaperVersion?: number;
      originalAssetId?: string | null;
      originalWallpaperVersion?: number;
      senderDisplayName?: string;
    },
  ): Promise<boolean> {
    if (!isTauriRuntime()) return false;

    if (this.platformOs === 'android') {
      // Keep Android strictly on the single native WorkManager pipeline
      await triggerAndroidSyncNow(paneId).catch(() => {});
      return true;
    }

    // Deduplicate overlapping WS + pending-sync triggers for the exact same Send Pane marker
    // (survives app restarts via persisted marker map, confirming ack if server still sees pending!)
    if (
      opts?.syncMarker &&
      this.lastAppliedSyncMarkerByPane.get(paneId) === opts.syncMarker
    ) {
      const localDeviceId = getExistingLocalDeviceId();
      if (localDeviceId) {
        await api
          .ackDeviceSyncWithTemp(localDeviceId, {
            paneId,
            appliedSeq: this.lastAppliedSeqByPane.get(paneId) ?? 0,
            status: 'synced',
            syncMarker: opts.syncMarker,
            ...(opts.tempWallpaperId
              ? {
                  tempWallpaperId: opts.tempWallpaperId,
                  homeApplied: true,
                  lockApplied: false,
                }
              : {}),
          })
          .catch(() => {});
      }
      return true;
    }

    if (this.applying) {
      if (
        !opts?.syncMarker ||
        this.lastAppliedSyncMarkerByPane.get(paneId) !== opts.syncMarker
      ) {
        this.pendingApplyTask = {
          paneId,
          syncMarker: opts?.syncMarker,
          tempWallpaperId: opts?.tempWallpaperId,
          tempWallpaperVersion: opts?.tempWallpaperVersion,
          originalAssetId: opts?.originalAssetId,
          originalWallpaperVersion: opts?.originalWallpaperVersion,
          senderDisplayName: opts?.senderDisplayName,
        };
      }
      return false;
    }
    this.applying = true;

    const localDeviceId = getExistingLocalDeviceId();
    let appliedOk = false;
    try {
      const { blob, seq, title } = await renderPaneToWallpaperPng(
        paneId,
        this.config.monitorId,
      );
      if (!this.active) {
        return false;
      }
      const last = this.lastAppliedSeqByPane.get(paneId) ?? -1;
      if (
        opts?.syncMarker &&
        this.lastAppliedSyncMarkerByPane.get(paneId) === opts.syncMarker
      ) {
        return true;
      }
      if (!opts?.force && seq <= last) {
        return false;
      }

      const applyRes = await applyDesktopWallpaper({
        pngBlob: blob,
        paneId,
        seq,
        monitorId: this.config.monitorId,
        fit: this.config.wallpaperFit,
        isTemporary: Boolean(opts?.tempWallpaperId),
      });
      appliedOk = true;
      this.lastAppliedSeqByPane.set(paneId, seq);
      if (opts?.syncMarker) {
        this.persistAppliedMarker(paneId, opts.syncMarker);
      }

      let activeTempRecord = null;
      if (localDeviceId) {
        const ackRes = await api
          .ackDeviceSyncWithTemp(localDeviceId, {
            paneId,
            appliedSeq: seq,
            status: 'synced',
            ...(opts?.syncMarker ? { syncMarker: opts.syncMarker } : {}),
            ...(opts?.tempWallpaperId
              ? {
                  tempWallpaperId: opts.tempWallpaperId,
                  homeApplied: true,
                  lockApplied: false,
                }
              : {}),
          })
          .catch(() => null);
        activeTempRecord = ackRes?.temporaryWallpaper ?? null;
      }

      // Persist authoritative server 24h revert deadline into Rust watchdog strictly after OS apply succeeded
      if (opts?.tempWallpaperId || activeTempRecord) {
        const tempId = activeTempRecord?.id ?? opts?.tempWallpaperId!;
        const revertMs = activeTempRecord?.revertAt
          ? Date.parse(activeTempRecord.revertAt)
          : Date.now() + 86_400_000;
        const freshCfg = await getNativeConfig().catch(() => this.config);
        this.config = freshCfg;
        await setActiveTempWallpaper({
          id: tempId,
          version: activeTempRecord?.version ?? opts?.tempWallpaperVersion ?? 1,
          paneId,
          paneTitle: title,
          senderDisplayName:
            activeTempRecord?.sender.displayName ??
            opts?.senderDisplayName ??
            'Friend',
          revertAtEpochMs: Number.isFinite(revertMs)
            ? revertMs
            : Date.now() + 86_400_000,
          originalLocalPath:
            freshCfg.originalWallpaperPath ?? applyRes.previousWallpaperPath ?? null,
          originalAssetId:
            activeTempRecord?.originalAssetId ?? opts?.originalAssetId ?? null,
          originalWallpaperVersion:
            activeTempRecord?.originalWallpaperVersion ??
            opts?.originalWallpaperVersion ??
            0,
          keptPermanent: false,
        }).catch(() => {});
      }

      if (notifyUser) {
        await sendNativeNotification({
          title: `Wallpaper Updated · ${title}`,
          body:
            opts?.tempWallpaperId || activeTempRecord
              ? 'A friend sent a temporary Pane to your desktop · restores automatically in 24h.'
              : 'A friend sent a new Pane to your desktop.',
          category: 'wallpaper',
          dedupKey: opts?.syncMarker
            ? `wallpaper:${paneId}:${opts.syncMarker}`
            : `wallpaper:${paneId}:${seq}:${Date.now()}`,
        });
      }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message.slice(0, 280) : 'Apply failed';
      const isMissingOriginal = /original|backup/i.test(errMsg);
      if (localDeviceId) {
        await api
          .ackDeviceSync(localDeviceId, {
            paneId,
            appliedSeq: this.lastAppliedSeqByPane.get(paneId) ?? 0,
            status: isMissingOriginal ? 'missing_original' : 'error',
            errorMessage: errMsg,
            ...(opts?.tempWallpaperId
              ? {
                  tempWallpaperId: opts.tempWallpaperId,
                  homeApplied: false,
                  lockApplied: false,
                }
              : {}),
          })
          .catch(() => {});
      }
      if (notifyUser && opts?.tempWallpaperId) {
        await sendNativeNotification({
          title: 'Temporary Wallpaper Held Back',
          body: errMsg,
          category: 'wallpaper',
          dedupKey: `temp-blocked:${opts.tempWallpaperId}`,
        }).catch(() => {});
      }
    } finally {
      this.applying = false;
      const queued = this.pendingApplyTask;
      this.pendingApplyTask = null;
      if (
        queued &&
        this.active &&
        (!queued.syncMarker ||
          this.lastAppliedSyncMarkerByPane.get(queued.paneId) !== queued.syncMarker)
      ) {
        void this.applyPaneNow(queued.paneId, notifyUser, {
          force: true,
          syncMarker: queued.syncMarker,
          tempWallpaperId: queued.tempWallpaperId,
          tempWallpaperVersion: queued.tempWallpaperVersion,
          originalAssetId: queued.originalAssetId,
          originalWallpaperVersion: queued.originalWallpaperVersion,
          senderDisplayName: queued.senderDisplayName,
        });
      }
    }
    return appliedOk;
  }

  private async handleIncomingStickyNote(note: StickyNoteRecord): Promise<void> {
    const previewText =
      note.textContent ||
      (note.drawingOps.length > 0 ? 'Sent you a handwritten doodle' : 'New sticky note');

    let agentHandlingToasts = false;
    if (this.platformOs === 'windows' && isTauriRuntime()) {
      const st = await getWindowsSyncAgentStatus().catch(() => null);
      agentHandlingToasts = Boolean(st?.supported && st.running && st.wsConnected);
    }

    if (!agentHandlingToasts) {
      await sendNativeNotification({
        title: `Sticky Note from ${note.sender.displayName}`,
        body: previewText,
        category: 'sticky',
        dedupKey: `sticky:${note.id}`,
      });
    }

    if (isTauriRuntime() && this.config.stickyOverlayEnabled) {
      await showStickyOverlay(note).catch(() => {});
    }
  }
}

export const backgroundSync = new BackgroundSyncManager();
