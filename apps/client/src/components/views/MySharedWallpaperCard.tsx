import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Monitor,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  PlatformCapabilities,
  SharedWallpaperRecord,
} from '@dela/shared';
import { api } from '../../lib/api.js';
import { backgroundSync } from '../../lib/background-sync.js';
import { getExistingLocalDeviceId } from '../../lib/device.js';
import {
  applyOriginalWallpaperLocally,
  clearActiveTempWallpaper,
  getAndroidTempWallpaperState,
  isTauriRuntime,
  readLocalDesktopWallpaper,
  restoreOriginalWallpaper,
  revertAndroidTempNow,
} from '../../lib/platform.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';

interface MySharedWallpaperCardProps {
  capabilities: PlatformCapabilities | null;
  onChanged?: () => void;
}

function formatErr(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return fallback;
}

export function MySharedWallpaperCard({
  capabilities,
  onChanged,
}: MySharedWallpaperCardProps) {
  const [shared, setShared] = useState<SharedWallpaperRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<'both' | 'home' | 'lock'>('both');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const previewUrl = useAuthenticatedImage(shared?.assetUrl ?? null);
  const isNative = isTauriRuntime();
  const isAndroidNative = isNative && capabilities?.os === 'android';
  const isDesktopNative =
    isNative &&
    capabilities != null &&
    capabilities.os !== 'android' &&
    capabilities.os !== 'ios';

  const loadShared = useCallback(async () => {
    if (typeof api.getMySharedWallpaper !== 'function') {
      setLoading(false);
      return;
    }
    try {
      const rec = await api.getMySharedWallpaper();
      setShared(rec);
    } catch {
      // Non-fatal
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShared();
  }, [loadShared]);

  async function uploadAndSaveWallpaper(
    file: File,
    sourceLabel: 'imported' | 'personal_canvas' | 'permanent_dela' = 'imported',
    autoApplyToDevice = true,
    target: 'both' | 'home' | 'lock' = 'both',
  ) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const asset = await api.uploadAsset(file, 'wallpaper');
      if (target !== 'lock' || !shared) {
        const res = await api.upsertMySharedWallpaper({
          assetId: asset.id,
          sharingEnabled: shared ? shared.sharingEnabled : true,
          sourceLabel,
        });
        setShared(res.sharedWallpaper);
      }

      if (autoApplyToDevice && isNative) {
        try {
          const outcome = await applyOriginalWallpaperLocally({
            assetId: asset.id,
            blob: file,
            os: capabilities?.os,
            target,
          });
          if (outcome.applied) {
            if (capabilities?.os === 'android') {
              if (target === 'home') {
                setNotice('Home screen original wallpaper updated.');
              } else if (target === 'lock') {
                setNotice(
                  outcome.lockApplied
                    ? 'Lock screen original wallpaper updated.'
                    : 'Saved Lock screen original backup (OS restricted direct apply).',
                );
              } else {
                setNotice(
                  outcome.lockApplied
                    ? 'Wallpaper updated on Home & Lock screen.'
                    : 'Home screen wallpaper updated (Lock screen restricted by OS).',
                );
              }
            } else {
              setNotice('Wallpaper updated.');
            }
          } else {
            setError(
              outcome.errorMessage ||
                'Saved wallpaper, but the OS did not confirm applying it.',
            );
          }
        } catch (applyErr) {
          setError(
            `Saved wallpaper, but failed to apply it: ${formatErr(applyErr, 'OS apply error')}`,
          );
        }
      } else {
        setNotice('Wallpaper saved.');
      }

      onChanged?.();
    } catch (err) {
      setError(formatErr(err, 'Failed to update wallpaper.'));
    } finally {
      setBusy(false);
    }
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const selectedTarget = pendingTarget;
    setPendingTarget('both');
    await uploadAndSaveWallpaper(file, 'imported', true, selectedTarget);
    if (inputRef.current) inputRef.current.value = '';
  }

  function openPickerForTarget(target: 'both' | 'home' | 'lock') {
    setPendingTarget(target);
    inputRef.current?.click();
  }

  async function handleImportDesktopWallpaper() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await readLocalDesktopWallpaper();
      if (!res.available || !res.base64) {
        setError(res.reason || 'Could not read current Windows wallpaper.');
        setBusy(false);
        return;
      }
      const binary = atob(res.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const mime = res.mimeType || 'image/jpeg';
      const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
      const file = new File([bytes], `windows-wallpaper.${ext}`, { type: mime });
      await uploadAndSaveWallpaper(file, 'imported', true);
    } catch (err) {
      setError(formatErr(err, 'Failed importing desktop wallpaper.'));
      setBusy(false);
    }
  }

  async function handleRestoreWallpaper() {
    setRestoring(true);
    setError(null);
    setNotice(null);
    const localDeviceId = getExistingLocalDeviceId();
    try {
      if (!isNative) {
        setError('Restoring device wallpaper requires the native Dela app.');
        return;
      }

      const activeTemps =
        typeof api.listActiveTemporaryWallpapers === 'function'
          ? await api.listActiveTemporaryWallpapers(localDeviceId).catch(() => [])
          : [];
      const activeTemp = activeTemps[0] ?? null;

      if (isAndroidNative) {
        const localTempState = await getAndroidTempWallpaperState().catch(() => null);
        const tempId =
          activeTemp?.id ?? localTempState?.activeTempWallpaper?.id ?? null;
        const originalAssetId =
          activeTemp?.originalAssetId ??
          localTempState?.activeTempWallpaper?.originalAssetId ??
          shared?.assetId ??
          null;

        const outcome = await revertAndroidTempNow({
          tempWallpaperId: tempId,
          originalAssetId,
          target: 'both',
        });

        if (!outcome.reverted) {
          setError(
            outcome.errorMessage ||
              'No saved original wallpaper backup is available to restore.',
          );
          return;
        }

        if (tempId && typeof api.confirmTemporaryWallpaperReverted === 'function') {
          await api
            .confirmTemporaryWallpaperReverted(tempId, {
              reverted: true,
              homeRestored: Boolean(outcome.homeRestored ?? true),
              lockRestored: Boolean(outcome.lockRestored ?? false),
              errorMessage: outcome.errorMessage ?? null,
            })
            .catch(() => {});
        }

        setNotice(
          outcome.lockRestored
            ? 'Original wallpaper restored on Home & Lock screen.'
            : 'Original wallpaper restored on Home screen.',
        );
        onChanged?.();
        return;
      }

      // Desktop (Windows/macOS/Linux) OS restoration from verified saved original backup
      if (activeTemp?.id) {
        backgroundSync.markTempRevertStarted(activeTemp.id);
      }
      let desktopRestored = false;
      try {
        const outcome = await restoreOriginalWallpaper(false);
        if (!outcome.applied) {
          setError('The operating system did not confirm wallpaper restoration.');
          return;
        }
        desktopRestored = true;

        if (activeTemp?.id) {
          await clearActiveTempWallpaper(activeTemp.id, false, false).catch(() => {});
          if (typeof api.confirmTemporaryWallpaperReverted === 'function') {
            await api
              .confirmTemporaryWallpaperReverted(activeTemp.id, {
                reverted: true,
                homeRestored: true,
                lockRestored: false,
              })
              .catch(() => {});
          }
        }
      } finally {
        if (activeTemp?.id) {
          backgroundSync.markTempRevertFinished(activeTemp.id, desktopRestored);
        }
      }

      setNotice('Original wallpaper restored.');
      onChanged?.();
    } catch (err) {
      setError(
        formatErr(
          err,
          'No saved original wallpaper backup is available to restore.',
        ),
      );
    } finally {
      setRestoring(false);
    }
  }

  async function handleToggleSharing(nextEnabled: boolean) {
    if (!shared) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.setMySharedWallpaperSharing(nextEnabled);
      setShared(updated);
      onChanged?.();
    } catch (err) {
      setError(formatErr(err, 'Failed updating sharing.'));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteMySharedWallpaper();
      setShared(null);
      setNotice('Wallpaper removed.');
      onChanged?.();
    } catch (err) {
      setError(formatErr(err, 'Failed removing wallpaper.'));
    } finally {
      setBusy(false);
    }
  }

  const controlsDisabled = busy || restoring;

  return (
    <section
      className="dela-card profile-section featured-wallpaper-card"
      aria-label="My Wallpaper"
    >
      <div className="featured-wallpaper-card__header">
        <h3 style={{ margin: 0, fontSize: 16 }}>My Wallpaper</h3>
      </div>

      {notice && (
        <div className="dela-alert dela-alert--success" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="dela-alert dela-alert--error" role="alert">
          {error}
        </div>
      )}

      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(e) => void handleFileSelect(e)}
      />

      {loading ? (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Loading…</div>
      ) : (
        <div className="featured-wallpaper-card__content">
          {shared && previewUrl && (
            <div className="featured-wallpaper-card__preview">
              <img src={previewUrl} alt="Current wallpaper" />
            </div>
          )}

          <div className="featured-wallpaper-card__primary-actions">
            <button
              type="button"
              className="dela-button dela-button--secondary"
              disabled={controlsDisabled}
              onClick={() => void handleRestoreWallpaper()}
            >
              <RotateCcw size={15} /> {restoring ? 'Restoring…' : 'Restore'}
            </button>
            <button
              type="button"
              className="dela-button dela-button--primary"
              disabled={controlsDisabled}
              onClick={() => openPickerForTarget('both')}
            >
              <Upload size={15} /> {busy ? 'Applying…' : 'Change Wallpaper'}
            </button>
          </div>

          {isAndroidNative && (
            <div className="featured-wallpaper-card__actions">
              <button
                type="button"
                className="dela-button dela-button--secondary minimal-sm-btn"
                disabled={controlsDisabled}
                onClick={() => openPickerForTarget('home')}
              >
                Home Original
              </button>
              <button
                type="button"
                className="dela-button dela-button--secondary minimal-sm-btn"
                disabled={controlsDisabled}
                onClick={() => openPickerForTarget('lock')}
              >
                Lock Original
              </button>
            </div>
          )}

          {isAndroidNative && (
            <p
              style={{
                margin: 0,
                fontSize: 12,
                color: 'var(--text-secondary)',
                lineHeight: 1.4,
              }}
            >
              Android cannot read system wallpapers automatically. Live wallpapers,
              launcher crop, and manufacturer effects may not restore identically.
            </p>
          )}

          {(shared || isDesktopNative) && (
            <div className="featured-wallpaper-card__actions">
              {shared && (
                <button
                  type="button"
                  className="dela-button dela-button--secondary minimal-sm-btn"
                  aria-pressed={shared.sharingEnabled}
                  disabled={controlsDisabled}
                  onClick={() => void handleToggleSharing(!shared.sharingEnabled)}
                >
                  {shared.sharingEnabled ? <Eye size={14} /> : <EyeOff size={14} />}
                  {shared.sharingEnabled ? 'Share' : 'Pause'}
                </button>
              )}
              {isDesktopNative && (
                <button
                  type="button"
                  className="dela-button dela-button--secondary minimal-sm-btn"
                  disabled={controlsDisabled}
                  onClick={() => void handleImportDesktopWallpaper()}
                >
                  <Monitor size={14} /> Use PC Wallpaper
                </button>
              )}
              {shared && (
                <button
                  type="button"
                  className="dela-button dela-button--danger minimal-sm-btn"
                  disabled={controlsDisabled}
                  onClick={() => void handleRemove()}
                  aria-label="Remove"
                  title="Remove"
                >
                  <Trash2 size={14} /> Remove
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
