import { useEffect, useState } from 'react';
import { Shield, Trash2, UserPlus, X } from 'lucide-react';
import type { FriendRecord, DelaMemberInfo, DelaRole } from '@dela/shared';
import { api } from '../../lib/api.js';

interface ShareDelaModalProps {
  delaId: string;
  delaTitle: string;
  onClose: () => void;
}

type ShareRole = Exclude<DelaRole, 'owner'>;

export function ShareDelaModal({
  delaId,
  delaTitle,
  onClose,
}: ShareDelaModalProps) {
  const [members, setMembers] = useState<DelaMemberInfo[]>([]);
  const [friends, setFriends] = useState<FriendRecord[]>([]);
  const [selectedFriendId, setSelectedFriendId] = useState('');
  const [inviteRole, setInviteRole] = useState<ShareRole>('editor');
  const [inviteCanWall, setInviteCanWall] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadData() {
    setError(null);
    try {
      const [memberList, friendsOverview] = await Promise.all([
        api.listDelaMembers(delaId),
        api.getFriendsOverview(),
      ]);
      setMembers(memberList);
      setFriends(friendsOverview.friends);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sharing settings');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadData();
  }, [delaId]);

  const memberIds = new Set(members.map((m) => m.userId));
  const invitableFriends = friends.filter((f) => !memberIds.has(f.user.id));

  async function handleInvite() {
    if (!selectedFriendId) return;
    setBusy(true);
    setError(null);
    try {
      await api.addDelaMember(delaId, {
        userId: selectedFriendId,
        role: inviteRole,
        canChangeWallpaper: inviteRole === 'editor' ? inviteCanWall : false,
      });
      setSelectedFriendId('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add collaborator');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateRole(
    userId: string,
    role: ShareRole,
    canChangeWallpaper: boolean,
  ) {
    setBusy(true);
    setError(null);
    try {
      await api.updateDelaMember(delaId, userId, {
        role,
        canChangeWallpaper: role === 'editor' ? canChangeWallpaper : false,
      });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update role');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(userId: string) {
    setBusy(true);
    setError(null);
    try {
      await api.removeDelaMember(delaId, userId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove member');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Share Dela"
    >
      <div className="dela-card modal-card modal-card--wide">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 14,
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: 18 }}>Share “{delaTitle}”</h3>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--text-secondary)' }}>
              Only accepted friends you explicitly invite can view or draw on this Dela.
            </p>
          </div>
          <button
            type="button"
            className="studio-icon-btn"
            onClick={onClose}
            aria-label="Close sharing dialog"
          >
            <X size={18} />
          </button>
        </div>

        {error && (
          <div className="dela-alert dela-alert--error" style={{ marginBottom: 12 }}>
            {error}
          </div>
        )}

        {loading ? (
          <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Loading collaborators…</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {/* Invite a Friend */}
            <div className="dela-card" style={{ padding: 14, background: 'var(--bg-subtle)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
                Invite an Accepted Friend
              </div>
              {invitableFriends.length === 0 ? (
                <p style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)' }}>
                  No additional friends available to invite. Add friends in the Friends tab first.
                </p>
              ) : (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <select
                    className="dela-input"
                    aria-label="Select friend to invite"
                    style={{ flex: '1 1 180px', padding: '8px 10px' }}
                    value={selectedFriendId}
                    onChange={(e) => setSelectedFriendId(e.target.value)}
                  >
                    <option value="">Choose friend…</option>
                    {invitableFriends.map((f) => (
                      <option key={f.user.id} value={f.user.id}>
                        {f.user.displayName} (@{f.user.username})
                      </option>
                    ))}
                  </select>

                  <select
                    className="studio-select"
                    aria-label="Collaborator role"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as ShareRole)}
                  >
                    <option value="editor">Editor (Can Draw)</option>
                    <option value="sticky_only">Sticky Notes Only</option>
                    <option value="viewer">Viewer (Read-Only)</option>
                  </select>

                  {inviteRole === 'editor' && (
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={inviteCanWall}
                        onChange={(e) => setInviteCanWall(e.target.checked)}
                      />
                      Change wallpaper
                    </label>
                  )}

                  <button
                    type="button"
                    className="dela-button dela-button--primary"
                    style={{ height: 36, padding: '0 14px', fontSize: 13 }}
                    disabled={!selectedFriendId || busy}
                    onClick={() => void handleInvite()}
                  >
                    <UserPlus size={14} /> Invite
                  </button>
                </div>
              )}
            </div>

            {/* Current Members */}
            <div>
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  marginBottom: 10,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Shield size={14} /> People with Access ({members.length})
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {members.map((m) => (
                  <div key={m.userId} className="person-row">
                    <div className="person-row__info">
                      <div className="avatar-circle avatar-circle--sm">
                        {(m.user.displayName || m.user.username).slice(0, 2).toUpperCase()}
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="person-row__name">{m.user.displayName}</div>
                        <div className="person-row__sub">@{m.user.username}</div>
                      </div>
                    </div>

                    <div className="person-row__actions">
                      {m.role === 'owner' ? (
                        <span className="dela-badge dela-badge--blue">Owner</span>
                      ) : (
                        <>
                          <select
                            className="studio-select"
                            aria-label={`Role for ${m.user.username}`}
                            disabled={busy}
                            value={m.role}
                            onChange={(e) =>
                              void handleUpdateRole(
                                m.userId,
                                e.target.value as ShareRole,
                                m.canChangeWallpaper,
                              )
                            }
                          >
                            <option value="editor">Editor</option>
                            <option value="sticky_only">Sticky Only</option>
                            <option value="viewer">Viewer</option>
                          </select>

                          {m.role === 'editor' && (
                            <label
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                fontSize: 11,
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <input
                                type="checkbox"
                                disabled={busy}
                                checked={m.canChangeWallpaper}
                                onChange={(e) =>
                                  void handleUpdateRole(
                                    m.userId,
                                    'editor',
                                    e.target.checked,
                                  )
                                }
                              />
                              Wallpaper
                            </label>
                          )}

                          <button
                            type="button"
                            className="studio-icon-btn"
                            disabled={busy}
                            onClick={() => void handleRemove(m.userId)}
                            title="Revoke access"
                            aria-label={`Remove ${m.user.username}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
