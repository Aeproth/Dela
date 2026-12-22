import React, { useCallback, useEffect, useState } from 'react';
import {
  Pause,
  Play,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  UserMinus,
} from 'lucide-react';
import type {
  DeviceRecord,
  FriendRecord,
  FriendWallpaperPermissionStatus,
  PaneSummary,
  PlatformCapabilities,
} from '@pane/shared';
import { api, ApiError } from '../../lib/api.js';
import {
  buildLocalDeviceRegistrationPayload,
  getExistingLocalDeviceId,
} from '../../lib/device.js';
import { syncAndroidTrustGrants } from '../../lib/platform.js';
import { realtimeClient } from '../../lib/realtime.js';
import { UserAvatar } from '../common/UserAvatar.js';

interface TrustedDevicesSectionProps {
  capabilities: PlatformCapabilities | null;
  panes: PaneSummary[];
}

function platformLabel(platform: string): string {
  switch (platform) {
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return 'Web';
  }
}

export function TrustedDevicesSection({
  capabilities,
  panes,
}: TrustedDevicesSectionProps) {
  void panes;
  const localDeviceId = getExistingLocalDeviceId();
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [friends, setFriends] = useState<FriendRecord[]>([]);
  const [statusNotice, setStatusNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    try {
      const [myDevices, grants, friendsOverview] = await Promise.all([
        api.listMyDevices(),
        api.listTrustGrants().catch(() => ({
          incomingForMyDevices: [],
          outgoingToFriends: [],
        })),
        api.getFriendsOverview(),
      ]);
      setDevices(myDevices);
      setFriends(friendsOverview.friends);

      if (capabilities?.os === 'android') {
        void syncAndroidTrustGrants(grants.incomingForMyDevices).catch(() => {});
      }
    } catch {
      // Keep current state cleanly if offline
    }
  }, [capabilities?.os]);

  useEffect(() => {
    void refreshAll();
    const unsub = realtimeClient.onMessage((msg) => {
      if (
        msg.type === 'trust_grant_updated' ||
        msg.type === 'trust_grant_revoked' ||
        msg.type === 'device_presence_changed' ||
        msg.type === 'friend_event' ||
        msg.type === 'shared_wallpaper_updated'
      ) {
        void refreshAll();
      }
    });
    return unsub;
  }, [refreshAll]);

  function showError(err: unknown, fallback: string) {
    if (err instanceof ApiError) {
      setStatusNotice({
        kind: 'error',
        text: err.issues?.[0]?.message ?? err.message,
      });
    } else if (err instanceof Error) {
      setStatusNotice({ kind: 'error', text: err.message });
    } else {
      setStatusNotice({ kind: 'error', text: fallback });
    }
  }

  async function handleRegisterCurrentDevice() {
    setBusy(true);
    setStatusNotice(null);
    try {
      const registered = await api.registerDevice(
        buildLocalDeviceRegistrationPayload(capabilities),
      );
      setStatusNotice({
        kind: 'success',
        text: `Synced "${registered.deviceName}" (${platformLabel(registered.platform)}).`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to sync current device');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateFriendPermission(
    friend: FriendRecord,
    nextStatus: FriendWallpaperPermissionStatus,
  ) {
    setBusy(true);
    setStatusNotice(null);
    try {
      await api.updateFriendWallpaperPermission(friend.user.id, nextStatus);
      setStatusNotice({
        kind: nextStatus === 'active' ? 'success' : 'info',
        text:
          nextStatus === 'paused'
            ? `Paused wallpaper updates from ${friend.user.displayName} (still friends; queued updates cleared).`
            : nextStatus === 'revoked'
              ? `Revoked wallpaper permission for ${friend.user.displayName} (still friends; queued updates cleared).`
              : `Wallpaper sharing active with ${friend.user.displayName}.`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to update wallpaper permission');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveFriend(friend: FriendRecord) {
    setBusy(true);
    setStatusNotice(null);
    try {
      await api.removeFriend(friend.user.id);
      setStatusNotice({
        kind: 'info',
        text: `Removed ${friend.user.displayName} from friends and revoked all wallpaper access.`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to remove friend');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveDevice(device: DeviceRecord) {
    setBusy(true);
    setStatusNotice(null);
    try {
      await api.revokeDevice(device.id);
      setStatusNotice({
        kind: 'info',
        text: `Removed device "${device.deviceName}".`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to remove device');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="pane-card profile-section"
      aria-label="Trusted Devices and Remote Screen Permissions"
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 12,
        }}
      >
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, margin: 0 }}>
          <ShieldCheck size={17} /> Wallpaper Sharing &amp; Devices
        </h3>
        <button
          type="button"
          className="pane-button pane-button--secondary"
          style={{ height: 32, fontSize: 12, padding: '0 12px' }}
          disabled={busy}
          onClick={() => void handleRegisterCurrentDevice()}
        >
          <Smartphone size={13} /> Sync This Device
        </button>
      </div>

      <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0 }}>
        Accepted friends automatically have mutual wallpaper sharing. Pause or revoke
        updates for any friend below without removing them, or remove a friendship
        completely.
      </p>

      {statusNotice && (
        <div
          className={`pane-alert ${
            statusNotice.kind === 'error'
              ? 'pane-alert--error'
              : statusNotice.kind === 'success'
                ? 'pane-alert--success'
                : 'pane-alert--info'
          }`}
          role="status"
          style={{ marginBottom: 14 }}
        >
          {statusNotice.text}
        </div>
      )}

      <div className="profile-grid">
        {/* Left column: Unified per-friend wallpaper sharing permissions */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>
            Friend Wallpaper Permissions ({friends.length})
          </div>

          {friends.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              Add friends to start sharing wallpapers automatically.
            </div>
          ) : (
            <div className="capability-list">
              {friends.map((friend) => {
                const status = friend.myWallpaperPermission ?? 'active';
                return (
                  <div
                    key={friend.friendshipId}
                    className="session-item"
                    style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        <UserAvatar
                          user={friend.user}
                          imageUrl={friend.wallpaperThumbUrl ?? null}
                          size={34}
                          className="avatar-circle--sm"
                        />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600 }}>
                            {friend.user.displayName}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                            @{friend.user.username}
                          </div>
                        </div>
                      </div>
                      <span
                        className={
                          status === 'active'
                            ? 'pane-badge pane-badge--green'
                            : status === 'paused'
                              ? 'pane-badge pane-badge--amber'
                              : 'pane-badge pane-badge--neutral'
                        }
                      >
                        {status === 'active'
                          ? 'Active'
                          : status === 'paused'
                            ? 'Paused'
                            : 'Revoked'}
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {status === 'active' ? (
                        <button
                          type="button"
                          className="pane-button pane-button--secondary"
                          style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateFriendPermission(friend, 'paused')
                          }
                        >
                          <Pause size={13} /> Pause
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="pane-button pane-button--primary"
                          style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateFriendPermission(friend, 'active')
                          }
                        >
                          <Play size={13} />{' '}
                          {status === 'revoked' ? 'Allow' : 'Resume'}
                        </button>
                      )}

                      {status !== 'revoked' && (
                        <button
                          type="button"
                          className="pane-button pane-button--ghost"
                          style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateFriendPermission(friend, 'revoked')
                          }
                        >
                          <ShieldOff size={13} /> Revoke
                        </button>
                      )}

                      <button
                        type="button"
                        className="pane-button pane-button--danger"
                        style={{ height: 30, fontSize: 12, padding: '0 10px', marginLeft: 'auto' }}
                        disabled={busy}
                        onClick={() => void handleRemoveFriend(friend)}
                      >
                        <UserMinus size={13} /> Remove Friend
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right column: My registered devices */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>
            My Registered Devices ({devices.length})
          </div>

          <div className="capability-list">
            {devices.map((device) => (
              <div key={device.id} className="session-item">
                <div>
                  <div style={{ fontWeight: 500 }}>
                    {device.deviceName}{' '}
                    <span className="pane-badge pane-badge--neutral">
                      {platformLabel(device.platform)}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                    {device.screenWidth && device.screenHeight
                      ? `${device.screenWidth}×${device.screenHeight} · `
                      : ''}
                    Transport: {device.pushProvider.toUpperCase()}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {typeof device.isOnline === 'boolean' && (
                    <span
                      className={
                        device.isOnline
                          ? 'pane-badge pane-badge--green'
                          : 'pane-badge pane-badge--neutral'
                      }
                    >
                      {device.isOnline ? 'Online' : 'Offline'}
                    </span>
                  )}
                  {device.id === localDeviceId && (
                    <span className="pane-badge pane-badge--blue">This device</span>
                  )}
                  <button
                    type="button"
                    className="pane-button pane-button--ghost"
                    style={{ height: 28, fontSize: 11, padding: '0 8px' }}
                    disabled={busy}
                    onClick={() => void handleRemoveDevice(device)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
