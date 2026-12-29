import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  Pin,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  TEMPORARY_WALLPAPER_DURATION_MS,
  type PlatformCapabilities,
  type TemporaryWallpaperRecord,
} from '@dela/shared';
import { api } from '../../lib/api.js';
import {
  backgroundSync,
  renderDelaToWallpaperPng,
} from '../../lib/background-sync.js';
import {
  clearActiveTempWallpaper,
  getWindowsSyncAgentStatus,
  isTauriRuntime,
  keepAndroidTempPermanent,
  restoreOriginalWallpaper,
  revertAndroidTempNow,
  saveImageToGalleryOrPictures,
  triggerAndroidSyncNow,
  triggerWindowsSyncNow,
} from '../../lib/platform.js';

interface TemporaryWallpaperBannerProps {
  records: TemporaryWallpaperRecord[];
  capabilities: PlatformCapabilities | null;
  onChanged: () => void;
  onRevokeGrant?: (grantId: string, senderName: string) => Promise<void>;
}

function formatHoursOnly(remainingMs: number): string {
  const clamped = Math.max(0, remainingMs);
  const hours = Math.floor(clamped / 3_600_000);
  if (hours >= 1) return `${hours} h left`;
  return '< 1 h left';
}

function formatErr(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return fallback;
}

function HoursProgressRing({ progress }: { progress: number }) {
  const clamped = Math.max(0, Math.min(1, progress));
  const size = 34;
  const stroke = 3;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - clamped);

  return (
    <svg
      className="your-dela-ring"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle
        className="your-dela-ring__track"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeWidth={stroke}
        fill="none"
      />
      <circle
        className="your-dela-ring__fill"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

export function TemporaryWallpaperBanner({
  records,
  capabilities,
  onChanged,
}: TemporaryWallpaperBannerProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    id: string;
    kind: 'keep' | 'restore';
  } | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (records.length === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [records.length]);

  if (records.length === 0) return null;

  const isAndroidNative = isTauriRuntime() && capabilities?.os === 'android';

  async function handleSaveToGallery(rec: TemporaryWallpaperRecord) {
    setBusyId(rec.id);
    setFeedback(null);
    try {
      const rendered = await renderDelaToWallpaperPng(rec.delaId, null);
      await saveImageToGalleryOrPictures({
        blob: rendered.blob,
        fileName: `dela-${rec.sender.username}-${rec.delaTitle}`,
        os: capabilities?.os,
      });
      await api.markTemporaryWallpaperSaved(rec.id).catch(() => {});
      setFeedback({
        tone: 'success',
        text: 'Saved copy to your gallery.',
      });
      onChanged();
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: formatErr(err, 'Could not save image.'),
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleKeepPermanent(rec: TemporaryWallpaperRecord) {
    setBusyId(rec.id);
    setFeedback(null);
    try {
      // Promote kept Dela image to become recipient's NEW permanent original on server + device
      let permanentAssetId: string | null = null;
      try {
        if (typeof api.uploadAsset === 'function') {
          const rendered = await renderDelaToWallpaperPng(rec.delaId, null);
          const file = new File(
            [rendered.blob],
            `dela-kept-permanent-${rec.id}.png`,
            { type: 'image/png' },
          );
          const uploaded = await api.uploadAsset(file, 'wallpaper');
          permanentAssetId = uploaded?.id ?? null;
        }
      } catch {
        permanentAssetId = null;
      }

      if (permanentAssetId) {
        await api.keepTemporaryWallpaperPermanent(rec.id, { permanentAssetId });
      } else {
        await api.keepTemporaryWallpaperPermanent(rec.id);
      }

      if (isAndroidNative) {
        await keepAndroidTempPermanent(rec.id, permanentAssetId).catch(() => {});
      } else if (isTauriRuntime()) {
        await clearActiveTempWallpaper(rec.id, true, true).catch(() => {});
      }
      setConfirmAction(null);
      setFeedback({
        tone: 'success',
        text: 'Kept as your permanent wallpaper.',
      });
      onChanged();
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: formatErr(err, 'Could not keep wallpaper.'),
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRestoreOriginalNow(rec: TemporaryWallpaperRecord) {
    setBusyId(rec.id);
    setFeedback(null);
    backgroundSync.markTempRevertStarted(rec.id);
    let revertSucceeded = false;
    try {
      if (isAndroidNative) {
        // Run native restore FIRST (respectManualWallpaperChange = false) BEFORE notifying
        // the server's /revert-now endpoint so server WS `expired_pending_revert` NEVER races
        // DelaLanSyncService with `respectManualWallpaperChange = true`.
        const res = await revertAndroidTempNow({
          tempWallpaperId: rec.id,
          originalAssetId: rec.originalAssetId,
          target: 'both',
        });
        revertSucceeded = Boolean(res.reverted);
        await api.revertTemporaryWallpaperNow(rec.id).catch(() => {});
        await api
          .confirmTemporaryWallpaperReverted(rec.id, {
            reverted: res.reverted,
            homeRestored: Boolean(res.homeRestored),
            lockRestored: Boolean(res.lockRestored),
            errorMessage: res.errorMessage ?? null,
          })
          .catch(() => {});
        setFeedback({
          tone: res.reverted ? 'success' : 'error',
          text: res.reverted
            ? res.homeRestored && !res.lockRestored
              ? 'Original Home wallpaper restored (Lock restricted by OS).'
              : 'Original wallpaper restored.'
            : res.errorMessage || 'Could not restore original wallpaper.',
        });
      } else if (isTauriRuntime()) {
        try {
          // Run native Windows restore FIRST (preserveManualChange = false) BEFORE /revert-now
          // so `--sync-agent` never races it with a manual-change-skipping WS check!
          const res = await restoreOriginalWallpaper(false);
          await clearActiveTempWallpaper(rec.id, false, false).catch(() => {});
          await api.revertTemporaryWallpaperNow(rec.id).catch(() => {});
          await api
            .confirmTemporaryWallpaperReverted(rec.id, {
              reverted: Boolean(res?.applied ?? true),
              homeRestored: Boolean(res?.applied ?? true),
              lockRestored: false,
            })
            .catch(() => {});
          revertSucceeded = Boolean(res?.applied ?? true);
          setFeedback({
            tone: 'success',
            text: 'Original wallpaper restored.',
          });
        } catch (restoreErr) {
          const msg = formatErr(
            restoreErr,
            'Could not restore original wallpaper.',
          );
          await api.revertTemporaryWallpaperNow(rec.id).catch(() => {});
          await api
            .confirmTemporaryWallpaperReverted(rec.id, {
              reverted: false,
              homeRestored: false,
              lockRestored: false,
              errorMessage: msg,
            })
            .catch(() => {});
          setFeedback({ tone: 'error', text: msg });
        }
      } else {
        await api.revertTemporaryWallpaperNow(rec.id);
        setFeedback({
          tone: 'info',
          text: 'Restore requested for your device.',
        });
      }
      setConfirmAction(null);
      onChanged();
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: formatErr(err, 'Failed to restore wallpaper.'),
      });
    } finally {
      backgroundSync.markTempRevertFinished(rec.id, revertSucceeded);
      setBusyId(null);
    }
  }

  async function handleDecline(rec: TemporaryWallpaperRecord) {
    setBusyId(rec.id);
    setFeedback(null);
    try {
      await api.declineTemporaryWallpaper(rec.id);
      setFeedback({
        tone: 'info',
        text: 'Update declined.',
      });
      onChanged();
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: formatErr(err, 'Failed to decline update.'),
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleApplyPending(rec: TemporaryWallpaperRecord) {
    setBusyId(rec.id);
    setFeedback(null);
    try {
      if (isAndroidNative) {
        const res = await triggerAndroidSyncNow(rec.delaId);
        if (res && res.supported && res.scheduled === false) {
          setFeedback({
            tone: 'error',
            text: 'Could not schedule wallpaper sync right now.',
          });
          return;
        }
      } else if (isTauriRuntime()) {
        const agentStatus = await getWindowsSyncAgentStatus().catch(() => ({
          supported: false,
          running: false,
        }));
        if (agentStatus.supported && agentStatus.running) {
          const syncRes = await triggerWindowsSyncNow();
          if (!syncRes.synced) {
            setFeedback({
              tone: 'error',
              text: 'Background sync agent could not apply the wallpaper right now.',
            });
            onChanged();
            return;
          }
        } else {
          const ok = await backgroundSync.applyDelaNow(rec.delaId, false, {
            force: true,
            tempWallpaperId: rec.id,
            tempWallpaperVersion: rec.version,
            originalAssetId: rec.originalAssetId,
            originalWallpaperVersion: rec.originalWallpaperVersion,
            senderDisplayName: rec.sender.displayName,
          });
          if (!ok) {
            setFeedback({
              tone: 'error',
              text: 'Could not apply wallpaper. Check your saved original wallpaper backup and try again.',
            });
            onChanged();
            return;
          }
        }
      }
      setFeedback({
        tone: 'info',
        text: 'Applying wallpaper…',
      });
      onChanged();
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: formatErr(err, 'Could not apply wallpaper.'),
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="your-dela-stack" aria-label="Your Dela">
      {feedback && (
        <div
          className={`dela-alert ${
            feedback.tone === 'error'
              ? 'dela-alert--error'
              : feedback.tone === 'success'
                ? 'dela-alert--success'
                : 'dela-alert--info'
          }`}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </div>
      )}

      {records.map((rec) => {
        const isBusy = busyId === rec.id;
        const durationMs = rec.durationMs || TEMPORARY_WALLPAPER_DURATION_MS;
        const remainingMs = rec.revertAt
          ? Math.max(0, Date.parse(rec.revertAt) - nowMs)
          : (rec.remainingMs ?? 0);
        const progress =
          rec.status === 'pending'
            ? 1
            : rec.status === 'expired_pending_revert' || rec.status === 'revert_failed'
              ? 0
              : Math.max(0, Math.min(1, remainingMs / Math.max(1, durationMs)));

        const timeLabel =
          rec.status === 'pending'
            ? rec.applyError
              ? 'Backup required'
              : 'Pending'
            : rec.status === 'expired_pending_revert'
              ? 'Restoring…'
              : rec.status === 'revert_failed'
                ? 'Restore failed'
                : formatHoursOnly(remainingMs);

        const conciseError =
          rec.status === 'revert_failed'
            ? rec.revertError || 'Could not restore original wallpaper.'
            : rec.status === 'pending' && rec.applyError
              ? rec.applyError
              : null;

        return (
          <div key={rec.id} className="dela-card your-dela-card">
            <div className="your-dela-card__head">
              <div className="your-dela-card__meta">
                {conciseError ? (
                  <span className="your-dela-card__error-icon" aria-hidden="true">
                    <AlertTriangle size={18} />
                  </span>
                ) : (
                  <HoursProgressRing progress={progress} />
                )}
                <div>
                  <strong className="your-dela-card__title">Your Dela</strong>
                  <span className="your-dela-card__time">{timeLabel}</span>
                </div>
              </div>
            </div>

            {conciseError && (
              <div
                className="dela-alert dela-alert--error"
                role="alert"
                style={{ margin: 0, fontSize: 12, padding: '8px 12px' }}
              >
                {conciseError}
              </div>
            )}

            {confirmAction?.id === rec.id ? (
              <div className="your-dela-card__confirm">
                <span>
                  {confirmAction.kind === 'keep'
                    ? 'Make this your permanent wallpaper?'
                    : 'Restore your original wallpaper now?'}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="dela-button dela-button--ghost minimal-sm-btn"
                    disabled={isBusy}
                    onClick={() => setConfirmAction(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dela-button dela-button--primary minimal-sm-btn"
                    disabled={isBusy}
                    onClick={() =>
                      void (confirmAction.kind === 'keep'
                        ? handleKeepPermanent(rec)
                        : handleRestoreOriginalNow(rec))
                    }
                  >
                    <Check size={13} />{' '}
                    {confirmAction.kind === 'keep' ? 'Keep' : 'Restore'}
                  </button>
                </div>
              </div>
            ) : rec.status === 'pending' ? (
              <div className="your-dela-card__actions your-dela-card__actions--two">
                <button
                  type="button"
                  className="dela-button dela-button--primary minimal-sm-btn"
                  disabled={isBusy}
                  onClick={() => void handleApplyPending(rec)}
                >
                  <Check size={14} /> Apply
                </button>
                <button
                  type="button"
                  className="dela-button dela-button--secondary minimal-sm-btn"
                  disabled={isBusy}
                  onClick={() => void handleDecline(rec)}
                >
                  <X size={14} /> Decline
                </button>
              </div>
            ) : (
              <div className="your-dela-card__actions">
                <button
                  type="button"
                  className="dela-button dela-button--secondary your-dela-btn"
                  disabled={isBusy}
                  aria-label="Save"
                  title="Save to gallery"
                  onClick={() => void handleSaveToGallery(rec)}
                >
                  <Download size={16} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className="dela-button dela-button--secondary your-dela-btn"
                  disabled={isBusy}
                  aria-label="Keep"
                  title="Keep permanently"
                  onClick={() => setConfirmAction({ id: rec.id, kind: 'keep' })}
                >
                  <Pin size={16} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className="dela-button dela-button--primary your-dela-btn"
                  disabled={isBusy}
                  aria-label="Restore"
                  title="Restore original wallpaper"
                  onClick={() => setConfirmAction({ id: rec.id, kind: 'restore' })}
                >
                  <RotateCcw size={16} strokeWidth={1.8} />
                </button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
