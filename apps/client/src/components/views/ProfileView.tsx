import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  Camera,
  Check,
  FileText,
  LogOut,
  Monitor,
  Palette,
  RotateCcw,
  Shield,
  Smartphone,
  StickyNote,
  Trash2,
} from 'lucide-react';
import type {
  MonitorInfo,
  NativeIntegrationConfig,
  OverlayCorner,
  DelaSummary,
  PlatformCapabilities,
  SessionInfo,
  WallpaperFit,
  WallpaperTarget,
} from '@dela/shared';
import { api, ApiError, getApiBaseUrl } from '../../lib/api.js';
import { useAuth } from '../../lib/auth-context.js';
import { backgroundSync } from '../../lib/background-sync.js';
import { getExistingLocalDeviceId } from '../../lib/device.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import {
  applyAndroidWallpaperSurface,
  clearActiveTempWallpaper,
  DEFAULT_NATIVE_CONFIG,
  getAndroidSyncStatus,
  getMonitors,
  getNativeConfig,
  getOsWallpaper,
  hideStickyOverlay,
  isTauriRuntime,
  openAndroidBatterySettings,
  refreshAndroidStickyWidget,
  requestAndroidNotificationPermission,
  requestPinAndroidWidget,
  restoreOriginalWallpaper,
  sendNativeNotification,
  setAndroidLanService,
  showStickyOverlay,
  triggerAndroidSyncNow,
  updateNativeConfig,
  type AndroidSyncStatus,
} from '../../lib/platform.js';
import {
  DELA_THEMES,
  loadSavedTheme,
  saveAndApplyTheme,
  type DelaTheme,
} from '../../lib/theme.js';
import { UserAvatar } from '../common/UserAvatar.js';
import { MySharedWallpaperCard } from './MySharedWallpaperCard.js';
import { TrustedDevicesSection } from './TrustedDevicesSection.js';

interface ProfileViewProps {
  capabilities: PlatformCapabilities | null;
  theme?: DelaTheme;
  onSelectTheme?: (theme: DelaTheme) => void;
}

export function ProfileView({
  capabilities,
  theme: controlledTheme,
  onSelectTheme,
}: ProfileViewProps) {
  const { user, updateProfile, uploadAvatar, logout, deleteAccount } = useAuth();
  const [localTheme, setLocalTheme] = useState<DelaTheme>(() =>
    controlledTheme ?? loadSavedTheme(),
  );
  const currentTheme: DelaTheme = controlledTheme ?? localTheme;

  function handleSelectTheme(next: DelaTheme) {
    const applied = saveAndApplyTheme(next);
    setLocalTheme(applied);
    onSelectTheme?.(applied);
  }

  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [username, setUsername] = useState(user?.username ?? '');
  const [bio, setBio] = useState(user?.bio ?? '');
  const [statusText, setStatusText] = useState(user?.statusText ?? '');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  useBackHandler(showDeleteConfirm, BackPriority.MODAL, () => setShowDeleteConfirm(false));
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Phase 4 & Phase C: Native desktop / Android integration state
  const isNative = isTauriRuntime();
  const isAndroidNative = isNative && capabilities?.os === 'android';
  const [nativeConfig, setNativeConfig] = useState<NativeIntegrationConfig>(
    DEFAULT_NATIVE_CONFIG,
  );
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [osWallpaper, setOsWallpaper] = useState<string | null>(null);
  const [delas, setDelas] = useState<DelaSummary[]>([]);
  const [nativeStatus, setNativeStatus] = useState<string | null>(null);
  const [androidStatus, setAndroidStatus] = useState<AndroidSyncStatus | null>(null);
  const [androidDelaId, setAndroidDelaId] = useState<string>('');
  const [androidWallTarget, setAndroidWallTarget] = useState<WallpaperTarget>('both');
  const [androidBusy, setAndroidBusy] = useState(false);

  useEffect(() => {
    if (!user) return;
    setDisplayName(user.displayName);
    setUsername(user.username);
    setBio(user.bio);
    setStatusText(user.statusText);
  }, [user]);

  useEffect(() => {
    api
      .listSessions()
      .then(setSessions)
      .catch(() => setSessions([]));
    api
      .listDelas()
      .then(setDelas)
      .catch(() => setDelas([]));

    if (isNative) {
      void getNativeConfig().then(setNativeConfig).catch(() => {});
      if (!isAndroidNative) {
        void getMonitors().then(setMonitors).catch(() => {});
        void getOsWallpaper().then(setOsWallpaper).catch(() => {});
      } else {
        void getAndroidSyncStatus().then(setAndroidStatus).catch(() => {});
      }
    }
  }, [isNative, isAndroidNative]);

  useEffect(() => {
    if (!androidDelaId && delas.length > 0) {
      setAndroidDelaId(delas[0]!.id);
    }
  }, [delas, androidDelaId]);

  if (!user) return null;

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setMessage(null);
    setSaving(true);
    try {
      await updateProfile({ displayName, username, bio, statusText });
      setMessage({ kind: 'success', text: 'Profile saved.' });
    } catch (err) {
      if (err instanceof ApiError) {
        setMessage({
          kind: 'error',
          text: err.issues?.[0]?.message ?? err.message,
        });
      } else {
        setMessage({ kind: 'error', text: 'Failed to save profile.' });
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleAvatarChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setMessage(null);
    setUploading(true);
    try {
      await uploadAvatar(file);
      setMessage({ kind: 'success', text: 'Avatar updated.' });
    } catch (err) {
      setMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Avatar upload failed.',
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleDeleteAccount(event: React.FormEvent) {
    event.preventDefault();
    setDeleteError(null);
    if (deleteConfirmText.trim() !== 'DELETE') {
      setDeleteError('Type DELETE in all capitals to confirm permanent account deletion.');
      return;
    }
    if (!deletePassword) {
      setDeleteError('Enter your current password to confirm.');
      return;
    }
    setDeletingAccount(true);
    try {
      await deleteAccount(deletePassword);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : 'Unable to delete account right now.',
      );
      setDeletingAccount(false);
    }
  }

  async function patchNativeConfig(patch: Partial<NativeIntegrationConfig>) {
    setNativeStatus(null);
    const merged = { ...nativeConfig, ...patch };
    setNativeConfig(merged);
    try {
      const saved = await updateNativeConfig(merged);
      setNativeConfig(saved);
      backgroundSync.setConfig(saved);
      setNativeStatus('Desktop integration settings saved.');
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Failed saving native settings',
      );
    }
  }

  async function handleRestoreWallpaper() {
    setNativeStatus(null);
    const localDeviceId = getExistingLocalDeviceId();
    const activeRecords =
      localDeviceId && typeof api.listActiveTemporaryWallpapers === 'function'
        ? await api.listActiveTemporaryWallpapers(localDeviceId).catch(() => [])
        : [];
    for (const rec of activeRecords) {
      backgroundSync.markTempRevertStarted(rec.id);
    }
    let succeeded = false;
    try {
      const res = await restoreOriginalWallpaper(false);
      succeeded = Boolean(res?.applied ?? true);
      setOsWallpaper(res.path);
      if (activeRecords.length > 0) {
        for (const rec of activeRecords) {
          await clearActiveTempWallpaper(rec.id, false, false).catch(() => {});
          await api
            .confirmTemporaryWallpaperReverted(rec.id, {
              reverted: succeeded,
              homeRestored: succeeded,
              lockRestored: false,
            })
            .catch(() => {});
        }
      } else {
        await clearActiveTempWallpaper(null, false, false).catch(() => {});
      }
      setNativeStatus(`Restored previous wallpaper: ${res.path}`);
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'No saved previous wallpaper found.',
      );
    } finally {
      for (const rec of activeRecords) {
        backgroundSync.markTempRevertFinished(rec.id, succeeded);
      }
    }
  }

  async function handleTestNotification() {
    setNativeStatus(null);
    try {
      const res = await sendNativeNotification({
        title: 'Dela Notifications Active',
        body: 'Incoming Sticky Notes and shared Wallpaper updates will appear here.',
        category: 'general',
      });
      setNativeStatus(
        res.shown
          ? `Notification sent via ${res.backend}.`
          : res.suppressedByPreference
            ? 'Notifications are currently disabled in your preferences.'
            : `Notification unavailable (${res.backend}).`,
      );
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Notification failed.',
      );
    }
  }

  async function refreshAndroidState() {
    if (!isAndroidNative) return;
    const status = await getAndroidSyncStatus().catch(() => null);
    if (status) setAndroidStatus(status);
  }

  async function handleAndroidApplyWallpaper() {
    if (!androidDelaId) return;
    setAndroidBusy(true);
    setNativeStatus(null);
    try {
      const surface = await api.getDelaSurface(androidDelaId, 'android_wallpaper');
      const res = await applyAndroidWallpaperSurface({
        delaId: androidDelaId,
        target: androidWallTarget,
        surface,
      });
      setNativeStatus(`Applied via ${res.method} (${res.width}×${res.height}).`);
      await refreshAndroidState();
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Failed to apply Android wallpaper.',
      );
    } finally {
      setAndroidBusy(false);
    }
  }

  async function handleAndroidRefreshWidget() {
    if (!androidDelaId) return;
    setAndroidBusy(true);
    setNativeStatus(null);
    try {
      const surface = await api.getDelaSurface(androidDelaId, 'android_sticky_widget');
      const res = await refreshAndroidStickyWidget({
        delaId: androidDelaId,
        surface,
      });
      setNativeStatus(
        res.updatedWidgets && res.updatedWidgets > 0
          ? `Updated ${res.updatedWidgets} Home Screen Sticky Board widget(s).`
          : 'Saved Sticky Board snapshot. Pin the Dela Sticky Board widget to your Home Screen to view it.',
      );
      await refreshAndroidState();
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Failed updating Sticky Board widget.',
      );
    } finally {
      setAndroidBusy(false);
    }
  }

  async function handleAndroidPinWidget() {
    setNativeStatus(null);
    try {
      const res = await requestPinAndroidWidget();
      setNativeStatus(res.message);
      await refreshAndroidState();
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Could not open widget pin dialog.',
      );
    }
  }

  async function handleToggleAndroidLanService(enabled: boolean) {
    setAndroidBusy(true);
    setNativeStatus(null);
    try {
      if (enabled) {
        await requestAndroidNotificationPermission().catch(() => {});
      }
      await setAndroidLanService(enabled);
      setNativeStatus(
        enabled
          ? 'LAN background sync started. Approved friend updates will apply automatically after ~2.5s.'
          : 'LAN background sync stopped.',
      );
      await refreshAndroidState();
    } catch (err) {
      setNativeStatus(
        err instanceof Error ? err.message : 'Failed toggling LAN background sync.',
      );
    } finally {
      setAndroidBusy(false);
    }
  }

  async function handleAndroidSyncNow() {
    setAndroidBusy(true);
    setNativeStatus(null);
    try {
      await triggerAndroidSyncNow(androidDelaId || null);
      setNativeStatus('Scheduled immediate Android WorkManager sync.');
      await refreshAndroidState();
    } catch (err) {
      setNativeStatus(err instanceof Error ? err.message : 'Failed triggering sync.');
    } finally {
      setAndroidBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Prominent My Shared Original Wallpaper right at the top of Settings / Profile */}
      <MySharedWallpaperCard capabilities={capabilities} />

      {/* Theme Selector: 5 selectable themes (Dark default, Light, Neon Pink, Aurora, Sunset) */}
      <section className="dela-card profile-section" aria-label="Theme">
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <Palette size={17} /> Theme
        </h3>
        <div className="theme-selector-grid" role="group" aria-label="App theme">
          {DELA_THEMES.map((option) => (
            <button
              key={option.id}
              type="button"
              className="theme-choice-card"
              aria-pressed={currentTheme === option.id}
              onClick={() => handleSelectTheme(option.id)}
            >
              <span
                className={`theme-choice-swatch theme-choice-swatch--${option.id}`}
                aria-hidden="true"
              />
              <span>
                <span className="theme-choice-card__title">{option.label}</span>
                <span className="theme-choice-card__sub">{option.subtitle}</span>
              </span>
            </button>
          ))}
        </div>
      </section>

      <div className="profile-grid">
        <section className="dela-card profile-section">
          <h3>Profile</h3>

          <div className="avatar-row">
            <UserAvatar user={user} size={56} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 15, fontWeight: 600 }}>{user.displayName}</div>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                @{user.username} · {user.email}
              </div>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  onChange={handleAvatarChange}
                />
                <button
                  type="button"
                  className="dela-button dela-button--secondary"
                  style={{ height: 34, padding: '0 14px', fontSize: 13 }}
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Camera size={14} />
                  {uploading ? 'Uploading…' : 'Change Photo'}
                </button>
              </div>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleSave}>
            {message && (
              <div
                className={`dela-alert ${
                  message.kind === 'success' ? 'dela-alert--success' : 'dela-alert--error'
                }`}
                role="status"
              >
                {message.text}
              </div>
            )}

            <div className="dela-field">
              <label htmlFor="profile-display-name">Display Name</label>
              <input
                id="profile-display-name"
                className="dela-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={48}
                required
              />
            </div>

            <div className="dela-field">
              <label htmlFor="profile-username">Username</label>
              <input
                id="profile-username"
                className="dela-input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                maxLength={24}
                required
              />
            </div>

            <div className="dela-field">
              <label htmlFor="profile-status">Status</label>
              <input
                id="profile-status"
                className="dela-input"
                placeholder="e.g. Open to doodles"
                value={statusText}
                onChange={(e) => setStatusText(e.target.value)}
                maxLength={60}
              />
            </div>

            <div className="dela-field">
              <label htmlFor="profile-bio">Bio</label>
              <textarea
                id="profile-bio"
                className="dela-textarea"
                placeholder="A short note about you"
                value={bio}
                onChange={(e) => setBio(e.target.value)}
                maxLength={160}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
              <button
                type="submit"
                className="dela-button dela-button--primary"
                disabled={saving}
              >
                <Check size={15} />
                {saving ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
        </section>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <section className="dela-card profile-section">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Smartphone size={17} /> Device Capabilities
            </h3>

            {capabilities ? (
              <div className="capability-list">
                <div className="capability-row">
                  <span>Runtime</span>
                  <span
                    className={
                      capabilities.runtime === 'tauri-native'
                        ? 'dela-badge dela-badge--green'
                        : 'dela-badge dela-badge--amber'
                    }
                  >
                    {capabilities.runtime === 'tauri-native'
                      ? `Native (${capabilities.os})`
                      : 'Browser'}
                  </span>
                </div>
                <div className="capability-row">
                  <span>Desktop Wallpaper</span>
                  <span className="dela-badge dela-badge--neutral">
                    {capabilities.canSetDesktopWallpaper ? 'Active (Native)' : 'Unavailable'}
                  </span>
                </div>
                <div className="capability-row">
                  <span>System Tray &amp; Floating Notes</span>
                  <span className="dela-badge dela-badge--neutral">
                    {capabilities.canShowSystemTray ? 'Active (Native)' : 'Desktop Only'}
                  </span>
                </div>
                <div className="capability-row">
                  <span>Home / Lock Screen</span>
                  <span className="dela-badge dela-badge--neutral">
                    {capabilities.canSetLockWallpaper
                      ? 'Home + Lock'
                      : capabilities.canSetHomeWallpaper
                        ? 'Home Only'
                        : 'OS Restricted / Desktop'}
                  </span>
                </div>
                {capabilities.wallpaperLimitationNote && (
                  <div className="dela-alert dela-alert--info">
                    {capabilities.wallpaperLimitationNote}
                  </div>
                )}
              </div>
            ) : (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                Detecting platform capabilities…
              </p>
            )}
          </section>

          <section className="dela-card profile-section">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Shield size={17} /> Active Sessions ({sessions.length})
            </h3>

            <div className="capability-list" style={{ marginBottom: 16 }}>
              {sessions.map((session) => (
                <div key={session.id} className="session-item">
                  <div>
                    <div style={{ fontWeight: 500 }}>{session.deviceName}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                      Signed in {new Date(session.createdAt).toLocaleString()}
                    </div>
                  </div>
                  {session.isCurrent && (
                    <span className="dela-badge dela-badge--green">This device</span>
                  )}
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                onClick={() => void logout(false)}
              >
                <LogOut size={15} /> Sign Out
              </button>
              <button
                type="button"
                className="dela-button dela-button--danger"
                onClick={() => void logout(true)}
              >
                Sign Out All Devices
              </button>
            </div>
          </section>
        </div>
      </div>

      {/* Phase A: Persistent One-Time Remote Wallpaper & Home Screen Trust Grants */}
      <TrustedDevicesSection capabilities={capabilities} delas={delas} />

      {/* F-09 / GDPR & Google Play Compliance: Legal Policies & Permanent Account Deletion */}
      <section className="dela-card profile-section">
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <FileText size={17} /> Privacy &amp; Account
        </h3>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 16 }}>
          <a
            href={`${getApiBaseUrl()}/privacy`}
            target="_blank"
            rel="noopener noreferrer"
            className="dela-button dela-button--secondary"
            style={{ height: 34, fontSize: 13, textDecoration: 'none' }}
          >
            Privacy Policy
          </a>
          <a
            href={`${getApiBaseUrl()}/terms`}
            target="_blank"
            rel="noopener noreferrer"
            className="dela-button dela-button--secondary"
            style={{ height: 34, fontSize: 13, textDecoration: 'none' }}
          >
            Terms of Service
          </a>
          <button
            type="button"
            className="dela-button dela-button--danger"
            style={{ height: 34, fontSize: 13 }}
            onClick={() => {
              setShowDeleteConfirm((prev) => !prev);
              setDeleteError(null);
            }}
          >
            <Trash2 size={14} /> {showDeleteConfirm ? 'Cancel Deletion' : 'Delete Account'}
          </button>
        </div>

        {showDeleteConfirm && (
          <form
            onSubmit={handleDeleteAccount}
            style={{
              borderTop: '1px solid var(--border-subtle)',
              paddingTop: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              maxWidth: 460,
            }}
          >
            <div className="dela-alert dela-alert--error" style={{ fontSize: 12 }}>
              <strong>Permanent action:</strong> Deleting your account immediately and permanently
              erases your profile, uploaded photos/files, owned Delas, Sticky Notes, friendships,
              devices, push tokens, and active trust grants. This cannot be undone.
            </div>
            {deleteError && (
              <div className="dela-alert dela-alert--error" role="alert">
                {deleteError}
              </div>
            )}
            <div className="dela-field">
              <label htmlFor="delete-account-password">Current Password</label>
              <input
                id="delete-account-password"
                className="dela-input"
                type="password"
                autoComplete="current-password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                required
              />
            </div>
            <div className="dela-field">
              <label htmlFor="delete-account-confirm">Type DELETE to confirm</label>
              <input
                id="delete-account-confirm"
                className="dela-input"
                type="text"
                placeholder="DELETE"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                required
              />
            </div>
            <button
              type="submit"
              className="dela-button dela-button--danger"
              disabled={deletingAccount || deleteConfirmText.trim() !== 'DELETE'}
            >
              {deletingAccount ? 'Deleting account…' : 'Permanently Delete My Account'}
            </button>
          </form>
        )}
      </section>

      {/* Phase C: Native Android WallpaperManager, Resizable Sticky Board Widget & Background Sync */}
      {isAndroidNative ? (
        <section className="dela-card profile-section">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Smartphone size={17} /> Android Wallpaper, Sticky Board Widget &amp; Sync
          </h3>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {nativeStatus && (
              <div className="dela-alert dela-alert--info" role="status">
                {nativeStatus}
              </div>
            )}

            <div className="capability-list">
              <div className="capability-row">
                <span>Internet Push (Firebase FCM)</span>
                <span
                  className={
                    androidStatus?.fcmConfigured &&
                    androidStatus?.fcmTokenRegistered &&
                    androidStatus?.serverFcmConfigured
                      ? 'dela-badge dela-badge--green'
                      : androidStatus?.fcmConfigured
                        ? 'dela-badge dela-badge--amber'
                        : 'dela-badge dela-badge--neutral'
                  }
                >
                  {androidStatus?.fcmConfigured &&
                  androidStatus?.fcmTokenRegistered &&
                  androidStatus?.serverFcmConfigured
                    ? 'Active (FCM Push)'
                    : androidStatus?.fcmConfigured && androidStatus?.fcmTokenRegistered
                      ? 'App Ready (Server FCM Unconfigured)'
                      : androidStatus?.fcmConfigured
                        ? 'Waiting for FCM Token'
                        : 'Not Configured (LAN Mode)'}
                </span>
              </div>
              <div className="capability-row">
                <span>LAN Background Sync Service</span>
                <span
                  className={
                    androidStatus?.lanServiceRunning
                      ? 'dela-badge dela-badge--green'
                      : 'dela-badge dela-badge--neutral'
                  }
                >
                  {androidStatus?.lanServiceRunning
                    ? androidStatus.lanSocketConnected
                      ? 'Connected (Live)'
                      : 'Running (Reconnecting)'
                    : 'Off'}
                </span>
              </div>
              <div className="capability-row">
                <span>Active Trusted Friends (Local Cache)</span>
                <span className="dela-badge dela-badge--neutral">
                  {androidStatus?.activeTrustGrantsCount ?? 0}
                </span>
              </div>
              <div className="capability-row">
                <span>Placed Sticky Board Widgets</span>
                <span className="dela-badge dela-badge--neutral">
                  {androidStatus?.widgetCount ?? 0}
                </span>
              </div>
              <div className="capability-row">
                <span>Battery Optimization</span>
                <span
                  className={
                    androidStatus?.ignoringBatteryOptimizations
                      ? 'dela-badge dela-badge--green'
                      : 'dela-badge dela-badge--amber'
                  }
                >
                  {androidStatus?.ignoringBatteryOptimizations
                    ? 'Unrestricted'
                    : 'Optimized (May Delay Sync)'}
                </span>
              </div>
            </div>

            <div className="dela-field">
              <label htmlFor="android-dela-select">Dela for Wallpaper / Sticky Board</label>
              <select
                id="android-dela-select"
                className="dela-input"
                value={androidDelaId}
                onChange={(e) => setAndroidDelaId(e.target.value)}
              >
                {delas.length === 0 && <option value="">No Delas yet</option>}
                {delas.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} ({p.aspectRatio})
                  </option>
                ))}
              </select>
            </div>

            <div className="dela-field">
              <label htmlFor="android-wall-target">Android Wallpaper Target</label>
              <select
                id="android-wall-target"
                className="dela-input"
                value={androidWallTarget}
                onChange={(e) => setAndroidWallTarget(e.target.value as WallpaperTarget)}
              >
                <option value="both">Home + Lock Screen (Recommended)</option>
                <option value="home">Home Screen Only</option>
                <option value="lock">Lock Screen Only</option>
              </select>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="dela-button dela-button--primary"
                disabled={androidBusy || !androidDelaId}
                onClick={() => void handleAndroidApplyWallpaper()}
              >
                Apply as Android Wallpaper
              </button>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                disabled={androidBusy || !androidDelaId}
                onClick={() => void handleAndroidRefreshWidget()}
              >
                <StickyNote size={14} /> Update Sticky Board Widget
              </button>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                disabled={androidBusy}
                onClick={() => void handleAndroidPinWidget()}
              >
                Pin Sticky Board Widget
              </button>
            </div>

            <label className="capability-row" style={{ cursor: 'pointer' }}>
              <span>Keep LAN Background Sync active (Foreground Service)</span>
              <input
                type="checkbox"
                disabled={androidBusy}
                checked={Boolean(androidStatus?.lanServiceEnabled)}
                onChange={(e) => void handleToggleAndroidLanService(e.target.checked)}
              />
            </label>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                disabled={androidBusy}
                onClick={() => void handleAndroidSyncNow()}
              >
                Sync Pending Updates Now
              </button>
              <button
                type="button"
                className="dela-button dela-button--secondary"
                onClick={() =>
                  void requestAndroidNotificationPermission().then(() =>
                    refreshAndroidState(),
                  )
                }
              >
                <Bell size={14} /> Notification Permission
              </button>
              <button
                type="button"
                className="dela-button dela-button--ghost"
                onClick={() => void openAndroidBatterySettings().catch(() => {})}
              >
                Battery Optimization Settings
              </button>
            </div>

            {androidStatus?.lastSyncError && (
              <div className="dela-alert dela-alert--error">
                Last sync issue: {androidStatus.lastSyncError}
              </div>
            )}

            <div className="dela-alert dela-alert--info">
              Android grants <code>SET_WALLPAPER</code> on install, so once you approve a
              trusted friend above, their updates apply automatically (~2.5s after their
              last edit) without repeated system popups. To keep background LAN updates
              responsive when the app is closed, enable LAN Background Sync and set Dela
              to Unrestricted in Android Battery Optimization settings.
            </div>
          </div>
        </section>
      ) : (
      /* Phase 4: Native Desktop Wallpaper, System Tray, Autostart, Notifications & Sticky Overlay */
      <section className="dela-card profile-section">
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Monitor size={17} /> Desktop &amp; Background Integrations
        </h3>

        {!isNative ? (
          <div className="dela-alert dela-alert--info">
            You are viewing Dela in a web browser. Open the native{' '}
            <strong>Dela Desktop</strong> app (<code>dela-desktop.exe</code>) to apply real
            Windows desktop wallpapers, run background System Tray sync, receive native
            Windows Toast Notifications, and pin floating desktop Sticky Notes.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {nativeStatus && (
              <div className="dela-alert dela-alert--info" role="status">
                {nativeStatus}
              </div>
            )}

            <div className="profile-grid">
              {/* Wallpaper & Monitors */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  Shared Desktop Wallpaper
                </div>

                <div className="dela-field">
                  <label htmlFor="native-wall-dela">Auto-Sync Wallpaper Dela</label>
                  <select
                    id="native-wall-dela"
                    className="dela-input"
                    value={nativeConfig.autoApplyDelaId ?? ''}
                    onChange={(e) =>
                      void patchNativeConfig({
                        autoApplyDelaId: e.target.value || null,
                        autoApplyEnabled: Boolean(e.target.value),
                      })
                    }
                  >
                    <option value="">None (Manual only)</option>
                    {delas.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title} ({p.aspectRatio})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="dela-field">
                  <label htmlFor="native-monitor">Target Monitor</label>
                  <select
                    id="native-monitor"
                    className="dela-input"
                    value={nativeConfig.monitorId ?? ''}
                    onChange={(e) =>
                      void patchNativeConfig({
                        monitorId: e.target.value || null,
                      })
                    }
                  >
                    <option value="">All Monitors</option>
                    {monitors.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="dela-field">
                  <label htmlFor="native-fit">Display Fit</label>
                  <select
                    id="native-fit"
                    className="dela-input"
                    value={nativeConfig.wallpaperFit}
                    onChange={(e) =>
                      void patchNativeConfig({
                        wallpaperFit: e.target.value as WallpaperFit,
                      })
                    }
                  >
                    <option value="fill">Fill (Recommended)</option>
                    <option value="fit">Fit</option>
                    <option value="stretch">Stretch</option>
                    <option value="center">Center</option>
                    <option value="tile">Tile</option>
                    <option value="span">Span Across Monitors</option>
                  </select>
                </div>

                {osWallpaper && (
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)', wordBreak: 'break-all' }}>
                    Current OS wallpaper: {osWallpaper}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {nativeConfig.autoApplyDelaId && (
                    <button
                      type="button"
                      className="dela-button dela-button--primary"
                      style={{ height: 34, fontSize: 13 }}
                      onClick={() =>
                        void backgroundSync
                          .applyDelaNow(nativeConfig.autoApplyDelaId!, false, { force: true })
                          .then(() => getOsWallpaper().then(setOsWallpaper))
                      }
                    >
                      Apply Selected Dela Now
                    </button>
                  )}
                  <button
                    type="button"
                    className="dela-button dela-button--secondary"
                    style={{ height: 34, fontSize: 13 }}
                    onClick={() => void handleRestoreWallpaper()}
                  >
                    <RotateCcw size={14} /> Restore Original Wallpaper
                  </button>
                </div>
              </div>

              {/* Background, Startup, Notifications & Overlay */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  Background, Notifications &amp; Floating Sticky Notes
                </div>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Keep syncing in System Tray when window closes</span>
                  <input
                    type="checkbox"
                    checked={nativeConfig.minimizeToTrayOnClose}
                    onChange={(e) =>
                      void patchNativeConfig({
                        minimizeToTrayOnClose: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Start Dela silently when Windows signs in (opt-in)</span>
                  <input
                    type="checkbox"
                    checked={nativeConfig.launchOnStartup}
                    onChange={(e) =>
                      void patchNativeConfig({
                        launchOnStartup: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Enable Native Windows Notifications</span>
                  <input
                    type="checkbox"
                    checked={nativeConfig.notificationsEnabled}
                    onChange={(e) =>
                      void patchNativeConfig({
                        notificationsEnabled: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Notify on incoming Sticky Notes</span>
                  <input
                    type="checkbox"
                    disabled={!nativeConfig.notificationsEnabled}
                    checked={nativeConfig.notifyOnStickyNote}
                    onChange={(e) =>
                      void patchNativeConfig({
                        notifyOnStickyNote: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Notify when collaborator updates Wallpaper</span>
                  <input
                    type="checkbox"
                    disabled={!nativeConfig.notificationsEnabled}
                    checked={nativeConfig.notifyOnWallpaperUpdate}
                    onChange={(e) =>
                      void patchNativeConfig({
                        notifyOnWallpaperUpdate: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Show Floating Sticky Note on desktop</span>
                  <input
                    type="checkbox"
                    checked={nativeConfig.stickyOverlayEnabled}
                    onChange={(e) =>
                      void patchNativeConfig({
                        stickyOverlayEnabled: e.target.checked,
                      })
                    }
                  />
                </label>

                <label className="capability-row" style={{ cursor: 'pointer' }}>
                  <span>Keep Floating Sticky Note Always on Top</span>
                  <input
                    type="checkbox"
                    disabled={!nativeConfig.stickyOverlayEnabled}
                    checked={nativeConfig.stickyOverlayAlwaysOnTop}
                    onChange={(e) =>
                      void patchNativeConfig({
                        stickyOverlayAlwaysOnTop: e.target.checked,
                      })
                    }
                  />
                </label>

                <div className="dela-field">
                  <label htmlFor="overlay-corner">Overlay Default Position</label>
                  <select
                    id="overlay-corner"
                    className="dela-input"
                    value={nativeConfig.stickyOverlayCorner}
                    onChange={(e) =>
                      void patchNativeConfig({
                        stickyOverlayCorner: e.target.value as OverlayCorner,
                      })
                    }
                  >
                    <option value="bottom-right">Bottom Right</option>
                    <option value="top-right">Top Right</option>
                    <option value="bottom-left">Bottom Left</option>
                    <option value="top-left">Top Left</option>
                  </select>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="dela-button dela-button--secondary"
                    style={{ height: 34, fontSize: 13 }}
                    onClick={() => void handleTestNotification()}
                  >
                    <Bell size={14} /> Test Notification
                  </button>
                  <button
                    type="button"
                    className="dela-button dela-button--secondary"
                    style={{ height: 34, fontSize: 13 }}
                    onClick={() => void showStickyOverlay()}
                  >
                    <StickyNote size={14} /> Show Overlay
                  </button>
                  <button
                    type="button"
                    className="dela-button dela-button--ghost"
                    style={{ height: 34, fontSize: 13 }}
                    onClick={() => void hideStickyOverlay()}
                  >
                    Hide Overlay
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
      )}
    </div>
  );
}
