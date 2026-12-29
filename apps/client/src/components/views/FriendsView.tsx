import React, { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  Check,
  Flag,
  KeyRound,
  Pause,
  Play,
  Search,
  Share2,
  ShieldOff,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  FriendRecord,
  FriendsOverview,
  FriendWallpaperPermissionStatus,
  InviteCodeInfo,
  UserSearchResult,
} from '@dela/shared';
import { api } from '../../lib/api.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import { realtimeClient } from '../../lib/realtime.js';
import { UserAvatar } from '../common/UserAvatar.js';

interface FriendsViewProps {
  onCountChange?: (incomingCount: number) => void;
}

export function FriendsView({ onCountChange }: FriendsViewProps) {
  const [overview, setOverview] = useState<FriendsOverview>({
    friends: [],
    incomingRequests: [],
    outgoingRequests: [],
    blocked: [],
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<UserSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [inviteCode, setInviteCode] = useState<InviteCodeInfo | null>(null);
  const [redeemInput, setRedeemInput] = useState('');
  const [reportTarget, setReportTarget] = useState<{
    userId: string;
    username: string;
  } | null>(null);
  useBackHandler(Boolean(reportTarget), BackPriority.MODAL, () => setReportTarget(null));
  const [reportReason, setReportReason] = useState<
    'spam' | 'harassment' | 'inappropriate_content' | 'unauthorized_access' | 'other'
  >('spam');
  const [reportDetails, setReportDetails] = useState('');
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [busyActionIds, setBusyActionIds] = useState<Record<string, boolean>>({});

  const loadOverview = useCallback(async () => {
    try {
      const data = await api.getFriendsOverview();
      setOverview(data);
      onCountChange?.(data.incomingRequests.length);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to load friends',
      });
    }
  }, [onCountChange]);

  useEffect(() => {
    void loadOverview();
    const unsub = realtimeClient.onMessage((msg) => {
      if (
        msg.type === 'friend_event' ||
        msg.type === 'shared_wallpaper_updated' ||
        msg.type === 'trust_grant_updated' ||
        msg.type === 'trust_grant_revoked'
      ) {
        void loadOverview();
      }
    });
    return unsub;
  }, [loadOverview]);

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    setFeedback(null);
    try {
      const users = await api.searchUsers(q);
      setSearchResults(users);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Search failed',
      });
    } finally {
      setSearching(false);
    }
  }

  async function handleSendRequest(userId: string) {
    if (busyActionIds[userId]) return;
    setBusyActionIds((prev) => ({ ...prev, [userId]: true }));
    setFeedback(null);
    try {
      const res = await api.sendFriendRequest(userId);
      setFeedback({
        kind: 'success',
        text:
          res.status === 'accepted'
            ? 'You are now friends with mutual wallpaper sharing enabled!'
            : 'Friend request sent.',
      });
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Could not send request',
      });
    } finally {
      setBusyActionIds((prev) => {
        const next = { ...prev };
        delete next[userId];
        return next;
      });
    }
  }

  async function handleRespond(requestId: string, accept: boolean) {
    if (busyActionIds[requestId]) return;
    setBusyActionIds((prev) => ({ ...prev, [requestId]: true }));
    setFeedback(null);
    try {
      if (accept) {
        await api.acceptFriendRequest(requestId);
        setFeedback({
          kind: 'success',
          text: 'Friend request accepted. Mutual wallpaper sharing is now active.',
        });
      } else {
        await api.declineFriendRequest(requestId);
        setFeedback({ kind: 'success', text: 'Friend request declined.' });
      }
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Action failed',
      });
    } finally {
      setBusyActionIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    }
  }

  async function handleSetWallpaperPermission(
    friend: FriendRecord,
    nextStatus: FriendWallpaperPermissionStatus,
  ) {
    const key = `perm:${friend.user.id}`;
    if (busyActionIds[key]) return;
    setBusyActionIds((prev) => ({ ...prev, [key]: true }));
    setFeedback(null);
    try {
      await api.updateFriendWallpaperPermission(friend.user.id, nextStatus);
      setFeedback({
        kind: 'success',
        text:
          nextStatus === 'paused'
            ? `Paused wallpaper updates from ${friend.user.displayName} (still friends; queued updates cleared).`
            : nextStatus === 'revoked'
              ? `Revoked wallpaper permission for ${friend.user.displayName} (still friends; queued updates cleared).`
              : `Resumed wallpaper sharing with ${friend.user.displayName}.`,
      });
      await loadOverview();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to update sharing permission',
      });
    } finally {
      setBusyActionIds((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  async function handleCancel(requestId: string) {
    try {
      await api.cancelFriendRequest(requestId);
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to cancel request',
      });
    }
  }

  async function handleRemoveFriend(friendUserId: string) {
    try {
      await api.removeFriend(friendUserId);
      setFeedback({
        kind: 'success',
        text: 'Friend removed and shared access revoked.',
      });
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to remove friend',
      });
    }
  }

  async function handleBlock(userId: string) {
    try {
      await api.blockUser(userId);
      setFeedback({
        kind: 'success',
        text: 'User blocked. Shared Delas and live sessions revoked.',
      });
      setSearchResults((prev) => prev.filter((u) => u.id !== userId));
      await loadOverview();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to block user',
      });
    }
  }

  async function handleUnblock(userId: string) {
    try {
      await api.unblockUser(userId);
      setFeedback({ kind: 'success', text: 'User unblocked.' });
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to unblock user',
      });
    }
  }

  async function handleGenerateInvite() {
    try {
      const code = await api.createInviteCode();
      setInviteCode(code);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Could not create invite code',
      });
    }
  }

  async function handleRedeemInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!redeemInput.trim()) return;
    setFeedback(null);
    try {
      await api.redeemInviteCode(redeemInput.trim());
      setRedeemInput('');
      setFeedback({ kind: 'success', text: 'Invite redeemed! You are now friends.' });
      await loadOverview();
      if (searchQuery.trim()) {
        await api
          .searchUsers(searchQuery.trim())
          .then(setSearchResults)
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Invalid invite code',
      });
    }
  }

  async function handleSubmitReport(e: React.FormEvent) {
    e.preventDefault();
    if (!reportTarget) return;
    try {
      await api.createReport({
        reportedUserId: reportTarget.userId,
        targetType: 'user',
        targetId: reportTarget.userId,
        reason: reportReason,
        details: reportDetails,
      });
      setReportTarget(null);
      setReportDetails('');
      setFeedback({
        kind: 'success',
        text: 'Report submitted for safety review.',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to submit report',
      });
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {feedback && (
        <div
          className={`dela-alert ${
            feedback.kind === 'success' ? 'dela-alert--success' : 'dela-alert--error'
          }`}
          role="status"
        >
          {feedback.text}
        </div>
      )}

      <div className="social-grid">
        {/* Left Column: Search Pill + Single Friends Card */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={handleSearch} className="glass-pill-form">
            <Search size={16} strokeWidth={1.8} className="glass-pill-form__icon" />
            <input
              className="glass-pill-form__input"
              aria-label="Search by username or display name"
              placeholder="Search @username…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <button
              type="submit"
              className="glass-pill-form__submit"
              aria-label="Search"
              title="Search"
              disabled={searching}
            >
              <Search size={15} strokeWidth={1.9} />
            </button>
          </form>

          {searchResults.length > 0 && (
            <section className="dela-card social-card" aria-label="Search results">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {searchResults.map((u) => (
                  <div key={u.id} className="person-row">
                    <div className="person-row__info">
                      <UserAvatar user={u} size={38} className="avatar-circle--sm" />
                      <div style={{ minWidth: 0 }}>
                        <div className="person-row__name">{u.displayName}</div>
                        <div className="person-row__sub">@{u.username}</div>
                      </div>
                    </div>
                    <div className="person-row__actions">
                      {u.relationship === 'friends' ? (
                        <span className="dela-badge dela-badge--green">Friends</span>
                      ) : u.relationship === 'outgoing_request' ? (
                        <span className="dela-badge dela-badge--neutral">Requested</span>
                      ) : u.relationship === 'incoming_request' && u.friendshipId ? (
                        <button
                          type="button"
                          className="dela-button dela-button--primary"
                          style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                          onClick={() => void handleRespond(u.friendshipId!, true)}
                        >
                          <Check size={13} /> Accept
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="dela-button dela-button--primary"
                          style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                          onClick={() => void handleSendRequest(u.id)}
                        >
                          <UserPlus size={13} /> Add
                        </button>
                      )}
                      <button
                        type="button"
                        className="circle-action-btn circle-action-btn--coral"
                        title="Block user"
                        aria-label={`Block ${u.username}`}
                        onClick={() => void handleBlock(u.id)}
                      >
                        <Ban size={14} strokeWidth={1.8} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="dela-card social-card">
            <div className="social-card__head">
              <h3 className="social-card__title">
                <Users size={16} strokeWidth={1.8} /> Friends
              </h3>
              <span className="social-count-pill">{overview.friends.length}</span>
            </div>
            {overview.friends.length === 0 ? (
              <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                No friends connected yet. Search a username or share an invite code to
                start sharing Delas.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {overview.friends.map((f) => {
                  const myPerm = f.myWallpaperPermission ?? 'active';
                  const isBusy = Boolean(busyActionIds[`perm:${f.user.id}`]);
                  return (
                    <div key={f.friendshipId} className="person-row">
                      <div className="person-row__info">
                        <UserAvatar
                          user={f.user}
                          imageUrl={f.wallpaperThumbUrl ?? null}
                          size={42}
                          className="avatar-circle--sm"
                        />
                        <div style={{ minWidth: 0 }}>
                          <div className="person-row__name">{f.user.displayName}</div>
                          <div className="person-row__sub">
                            @{f.user.username}
                            {myPerm === 'paused'
                              ? ' · Paused'
                              : myPerm === 'revoked'
                                ? ' · Revoked'
                                : ''}
                          </div>
                        </div>
                      </div>

                      <div className="person-row__actions">
                        {myPerm === 'active' ? (
                          <button
                            type="button"
                            className="circle-action-btn circle-action-btn--soft-teal"
                            disabled={isBusy}
                            title="Pause wallpaper sharing"
                            aria-label={`Pause wallpaper sharing for ${f.user.username}`}
                            onClick={() =>
                              void handleSetWallpaperPermission(f, 'paused')
                            }
                          >
                            <Pause size={14} strokeWidth={1.9} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="circle-action-btn circle-action-btn--teal"
                            disabled={isBusy}
                            title={myPerm === 'revoked' ? 'Allow sharing' : 'Resume sharing'}
                            aria-label={`Resume wallpaper sharing for ${f.user.username}`}
                            onClick={() =>
                              void handleSetWallpaperPermission(f, 'active')
                            }
                          >
                            <Play size={14} strokeWidth={1.9} />
                          </button>
                        )}

                        {myPerm !== 'revoked' && (
                          <button
                            type="button"
                            className="circle-action-btn circle-action-btn--coral"
                            disabled={isBusy}
                            title="Revoke wallpaper permission"
                            aria-label={`Revoke wallpaper sharing for ${f.user.username}`}
                            onClick={() =>
                              void handleSetWallpaperPermission(f, 'revoked')
                            }
                          >
                            <ShieldOff size={14} strokeWidth={1.8} />
                          </button>
                        )}

                        <button
                          type="button"
                          className="circle-action-btn circle-action-btn--coral"
                          title="Block user"
                          aria-label={`Block ${f.user.username}`}
                          onClick={() => void handleBlock(f.user.id)}
                        >
                          <Ban size={14} strokeWidth={1.8} />
                        </button>

                        <button
                          type="button"
                          className="circle-action-btn circle-action-btn--neutral"
                          title="Remove friend"
                          aria-label={`Remove friend ${f.user.username}`}
                          onClick={() => void handleRemoveFriend(f.user.id)}
                        >
                          <UserMinus size={14} strokeWidth={1.8} />
                        </button>

                        <button
                          type="button"
                          className="circle-action-btn circle-action-btn--neutral"
                          title="Report user"
                          aria-label={`Report ${f.user.username}`}
                          onClick={() =>
                            setReportTarget({
                              userId: f.user.id,
                              username: f.user.username,
                            })
                          }
                        >
                          <Flag size={13} strokeWidth={1.8} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Incoming, Invite Codes & Blocked */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <section className="dela-card social-card">
            <div className="social-card__head">
              <h3 className="social-card__title">
                <UserPlus size={16} strokeWidth={1.8} /> Incoming
              </h3>
              {overview.incomingRequests.length > 0 ? (
                <span
                  className="social-count-pill social-count-pill--alert"
                  aria-label={`${overview.incomingRequests.length} pending friend requests`}
                >
                  {overview.incomingRequests.length}
                </span>
              ) : (
                <span className="social-count-pill">0</span>
              )}
            </div>
            {overview.incomingRequests.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {overview.incomingRequests.map((req) => (
                  <div key={req.id} className="person-row">
                    <div className="person-row__info">
                      <UserAvatar user={req.user} size={38} className="avatar-circle--sm" />
                      <div>
                        <div className="person-row__name">{req.user.displayName}</div>
                        <div className="person-row__sub">@{req.user.username}</div>
                      </div>
                    </div>
                    <div className="person-row__actions">
                      <button
                        type="button"
                        className="dela-button dela-button--primary"
                        style={{ height: 32, padding: '0 10px', fontSize: 12 }}
                        disabled={Boolean(busyActionIds[req.id])}
                        onClick={() => void handleRespond(req.id, true)}
                      >
                        <Check size={13} /> Accept
                      </button>
                      <button
                        type="button"
                        className="circle-action-btn circle-action-btn--neutral"
                        aria-label={`Decline request from ${req.user.displayName}`}
                        disabled={Boolean(busyActionIds[req.id])}
                        onClick={() => void handleRespond(req.id, false)}
                      >
                        <X size={14} strokeWidth={1.8} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {overview.outgoingRequests.length > 0 && (
              <>
                <div className="social-card__head" style={{ marginTop: 4 }}>
                  <h3 className="social-card__title">Sent</h3>
                  <span className="social-count-pill">{overview.outgoingRequests.length}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {overview.outgoingRequests.map((req) => (
                    <div key={req.id} className="person-row">
                      <div className="person-row__info">
                        <UserAvatar user={req.user} size={36} className="avatar-circle--sm" />
                        <div>
                          <div className="person-row__name">{req.user.displayName}</div>
                          <div className="person-row__sub">@{req.user.username}</div>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="dela-button dela-button--ghost"
                        style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                        onClick={() => void handleCancel(req.id)}
                      >
                        Cancel
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>

          <section className="dela-card social-card">
            <div className="social-card__head">
              <h3 className="social-card__title">
                <KeyRound size={16} strokeWidth={1.8} /> Invite Codes
              </h3>
            </div>
            <button
              type="button"
              className="dela-button dela-button--secondary"
              style={{ width: '100%' }}
              onClick={() => void handleGenerateInvite()}
            >
              <Share2 size={15} strokeWidth={1.8} /> Generate Code
            </button>

            {inviteCode && (
              <div className="dela-alert dela-alert--info">
                <strong>{inviteCode.code}</strong> · 72h ({inviteCode.maxUses} uses)
              </div>
            )}

            <form onSubmit={handleRedeemInvite} className="glass-pill-form">
              <input
                className="glass-pill-form__input"
                aria-label="Enter invite code"
                placeholder="DELA-XXXXX"
                value={redeemInput}
                onChange={(e) => setRedeemInput(e.target.value)}
              />
              <button
                type="submit"
                className="glass-pill-form__submit"
                aria-label="Redeem"
                title="Redeem invite code"
              >
                <KeyRound size={15} strokeWidth={1.9} />
              </button>
            </form>
          </section>

          {overview.blocked.length > 0 && (
            <section className="dela-card social-card">
              <h3>Blocked Users ({overview.blocked.length})</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {overview.blocked.map((b) => (
                  <div key={b.user.id} className="person-row">
                    <div className="person-row__info">
                      <UserAvatar user={b.user} size={36} className="avatar-circle--sm" />
                      <div>
                        <div className="person-row__name">{b.user.displayName}</div>
                        <div className="person-row__sub">@{b.user.username}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="dela-button dela-button--secondary"
                      style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                      onClick={() => void handleUnblock(b.user.id)}
                    >
                      Unblock
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>

      {reportTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Report user">
          <form className="dela-card modal-card" onSubmit={handleSubmitReport}>
            <h3 style={{ margin: '0 0 12px', fontSize: 17 }}>
              Report @{reportTarget.username}
            </h3>
            <div className="auth-form">
              <div className="dela-field">
                <label htmlFor="report-reason">Reason</label>
                <select
                  id="report-reason"
                  className="dela-input"
                  value={reportReason}
                  onChange={(e) =>
                    setReportReason(e.target.value as typeof reportReason)
                  }
                >
                  <option value="spam">Spam</option>
                  <option value="harassment">Harassment</option>
                  <option value="inappropriate_content">Inappropriate content</option>
                  <option value="unauthorized_access">Unauthorized access attempt</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div className="dela-field">
                <label htmlFor="report-details">Details (optional)</label>
                <textarea
                  id="report-details"
                  className="dela-textarea"
                  value={reportDetails}
                  onChange={(e) => setReportDetails(e.target.value)}
                  maxLength={500}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="dela-button dela-button--secondary"
                  onClick={() => setReportTarget(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="dela-button dela-button--danger">
                  Submit Report
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
