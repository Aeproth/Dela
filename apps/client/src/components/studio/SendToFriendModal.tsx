import React, { useEffect, useMemo, useState } from 'react';
import { Check, Lock, Search, Send, Users, X } from 'lucide-react';
import type {
  DeviceTrustGrantRecord,
  FriendRecord,
  PublicUserProfile,
} from '@pane/shared';
import { api } from '../../lib/api.js';
import { UserAvatar } from '../common/UserAvatar.js';

interface SendToFriendModalProps {
  sending: boolean;
  onConfirmSend: (friend: PublicUserProfile) => Promise<void>;
  onClose: () => void;
}

export function SendToFriendModal({
  sending,
  onConfirmSend,
  onClose,
}: SendToFriendModalProps) {
  const [friends, setFriends] = useState<FriendRecord[]>([]);
  const [outgoingGrants, setOutgoingGrants] = useState<DeviceTrustGrantRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedFriendId, setSelectedFriendId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.getFriendsOverview(),
      api.listTrustGrants().catch(() => ({
        incomingForMyDevices: [] as DeviceTrustGrantRecord[],
        outgoingToFriends: [] as DeviceTrustGrantRecord[],
      })),
    ])
      .then(([friendsRes, grantsRes]) => {
        if (!active) return;
        setFriends(friendsRes.friends);
        setOutgoingGrants(grantsRes.outgoingToFriends);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Could not load friends');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const filteredFriends = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter(
      (f) =>
        f.user.displayName.toLowerCase().includes(q) ||
        f.user.username.toLowerCase().includes(q),
    );
  }, [friends, query]);

  const selectedFriendRecord = useMemo(
    () => friends.find((f) => f.user.id === selectedFriendId) ?? null,
    [friends, selectedFriendId],
  );
  const selectedFriend = selectedFriendRecord?.user ?? null;

  function getPermissionInfo(item: FriendRecord): {
    label: string;
    tone: 'green' | 'amber' | 'neutral';
    detail: string;
  } {
    const grants = outgoingGrants.filter((g) => g.ownerUserId === item.user.id);
    if (
      item.friendWallpaperPermission === 'paused' ||
      (grants.length > 0 && grants.every((g) => g.status === 'paused'))
    ) {
      return {
        label: 'Paused',
        tone: 'amber',
        detail: 'Wallpaper updates are currently paused on their device.',
      };
    }
    if (item.friendWallpaperPermission === 'revoked') {
      return {
        label: 'Revoked',
        tone: 'neutral',
        detail: 'They have revoked wallpaper sharing permission.',
      };
    }
    return {
      label: 'Ready',
      tone: 'green',
      detail: 'Mutual wallpaper sharing active — delivers live or automatically on reconnect.',
    };
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Send canvas to a friend"
      onClick={(e) => {
        if (e.target === e.currentTarget && !sending) onClose();
      }}
    >
      <div
        className="pane-card modal-card"
        style={{ width: 'min(460px, 94vw)', display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Users size={18} />
            <h3 style={{ margin: 0, fontSize: 16 }}>Send to Friend</h3>
          </div>
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="Close Send to Friend"
            disabled={sending}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
          Choose a friend to receive a separate copy of your current canvas as their
          wallpaper. Your personal canvas stays private.
        </p>

        {friends.length > 4 && (
          <div style={{ position: 'relative' }}>
            <Search
              size={15}
              style={{
                position: 'absolute',
                left: 11,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-tertiary)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="search"
              className="pane-input"
              aria-label="Filter friends"
              placeholder="Search friends…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ paddingLeft: 34, height: 36, fontSize: 13 }}
            />
          </div>
        )}

        {error && (
          <div className="pane-alert pane-alert--error" role="alert">
            {error}
          </div>
        )}

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 260,
            overflowY: 'auto',
          }}
          role="listbox"
          aria-label="Friends list"
        >
          {loading ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '16px 4px' }}>
              Loading friends…
            </div>
          ) : filteredFriends.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '16px 4px' }}>
              {friends.length === 0
                ? 'You have no friends yet. Add a friend from the home screen first.'
                : 'No matching friends found.'}
            </div>
          ) : (
            filteredFriends.map((item) => {
              const perm = getPermissionInfo(item);
              const isSelected = selectedFriendId === item.user.id;
              return (
                <button
                  key={item.friendshipId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={sending}
                  onClick={() => setSelectedFriendId(item.user.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '10px 12px',
                    borderRadius: 12,
                    border: isSelected
                      ? '2px solid var(--accent)'
                      : '1px solid var(--border-subtle)',
                    background: isSelected
                      ? 'color-mix(in srgb, var(--accent) 10%, var(--surface-elevated))'
                      : 'var(--surface-elevated)',
                    cursor: 'pointer',
                    textAlign: 'left',
                    width: '100%',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <UserAvatar
                      user={item.user}
                      imageUrl={item.wallpaperThumbUrl ?? null}
                      size={38}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontWeight: 600,
                          fontSize: 14,
                          color: 'var(--text-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.user.displayName}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        @{item.user.username}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <span className={`pane-badge pane-badge--${perm.tone}`}>
                      {perm.label}
                    </span>
                    {isSelected && <Check size={16} color="var(--accent)" />}
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Clear confirmation preview of EXACTLY who will receive this image before sending */}
        {selectedFriendRecord && selectedFriend && (
          <div
            className="pane-alert pane-alert--info"
            role="status"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              margin: 0,
            }}
          >
            <div style={{ fontWeight: 600 }}>
              Recipient: {selectedFriend.displayName} (@{selectedFriend.username})
            </div>
            <div style={{ fontSize: 12 }}>
              {getPermissionInfo(selectedFriendRecord).detail}
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11,
                opacity: 0.85,
                marginTop: 2,
              }}
            >
              <Lock size={12} /> Sends a separate copy — your personal canvas stays private.
            </div>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="pane-button pane-button--ghost"
            disabled={sending}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pane-button pane-button--primary"
            disabled={sending || !selectedFriend}
            onClick={() => {
              if (selectedFriend) {
                void onConfirmSend(selectedFriend);
              }
            }}
          >
            <Send size={14} />{' '}
            {sending
              ? 'Sending…'
              : selectedFriend
                ? `Send to ${selectedFriend.displayName}`
                : 'Select a Friend'}
          </button>
        </div>
      </div>
    </div>
  );
}
