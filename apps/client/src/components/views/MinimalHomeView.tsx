import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  Home,
  Layers,
  Moon,
  PlusCircle,
  Search,
  Settings,
  Sun,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  collectReferencedAssetIds,
  reduceCanvasOps,
  type CanvasState,
  type DeviceTrustGrantRecord,
  type FriendRecord,
  type FriendSharedWallpaperResponse,
  type FriendsOverview,
  type DelaDetail,
  type PlatformCapabilities,
  type PublicUserProfile,
  type TemporaryWallpaperRecord,
  type UserProfile,
  type UserSearchResult,
} from '@dela/shared';
import { api } from '../../lib/api.js';
import { renderCanvasToContext } from '../../lib/canvas-renderer.js';
import {
  getExistingLocalDeviceId,
  subscribeLocalDeviceId,
} from '../../lib/device.js';
import {
  BackPriority,
  popNavigationStack,
  pushNavigationStack,
  useBackHandler,
} from '../../lib/navigation-back.js';
import {
  cacheOriginalWallpaperLocally,
  getAndroidLocalOriginalStatus,
  isTauriRuntime,
  syncAndroidTrustGrants,
  type AndroidLocalOriginalStatus,
} from '../../lib/platform.js';
import { realtimeClient, type RealtimeStatus } from '../../lib/realtime.js';
import {
  getNextTheme,
  getThemeOption,
  normalizeTheme,
  type DelaTheme,
} from '../../lib/theme.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';
import { UserAvatar } from '../common/UserAvatar.js';
import { DelaStudioView } from '../studio/DelaStudioView.js';
import { FriendsView } from './FriendsView.js';
import { DelasHomeView } from './DelasHomeView.js';
import { ProfileView } from './ProfileView.js';
import { StickyNotesView } from './StickyNotesView.js';
import { TemporaryWallpaperBanner } from './TemporaryWallpaperBanner.js';

interface MinimalHomeViewProps {
  user: UserProfile;
  capabilities: PlatformCapabilities | null;
  realtimeStatus: RealtimeStatus;
  theme: DelaTheme | 'light';
  onSelectTheme?: (theme: DelaTheme) => void;
  onToggleTheme: () => void;
  initialDelaId?: string | null;
  onConsumeInitialDela?: () => void;
}

interface ActiveStudioSession {
  delaId: string;
  recipientFriend: PublicUserProfile | null;
  isPersonalDela: boolean;
  initialFriendWallpaper?: FriendSharedWallpaperResponse | null;
}

const SECONDARY_STACK_STORAGE_PREFIX = 'dela.nav.secondaryStack.v1.';
type SecondaryViewName = 'settings' | 'notes' | 'friends' | 'delas';

function readPersistedSecondaryStack(userId: string): SecondaryViewName[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(`${SECONDARY_STACK_STORAGE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SecondaryViewName =>
        item === 'settings' || item === 'notes' || item === 'friends' || item === 'delas',
    );
  } catch {
    return [];
  }
}

function writePersistedSecondaryStack(userId: string, stack: SecondaryViewName[]): void {
  if (typeof window === 'undefined') return;
  try {
    const key = `${SECONDARY_STACK_STORAGE_PREFIX}${userId}`;
    if (stack.length === 0) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(stack));
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

/**
 * Small round profile button top-left showing a live miniature preview of the user's
 * own personal canvas/background (falling back cleanly to avatar or initials).
 */
function PersonalCanvasAvatarButton({
  user,
  personalDela,
  onClick,
}: {
  user: UserProfile;
  personalDela: DelaDetail | null;
  onClick: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const userAvatarSrc = useAuthenticatedImage(user.avatarUrl);

  const canvasState: CanvasState | null = useMemo(() => {
    if (!personalDela) return null;
    const reduced = reduceCanvasOps(personalDela.id, personalDela.ops);
    return {
      ...reduced,
      backgroundAssetId: reduced.backgroundAssetId ?? personalDela.backgroundAssetId,
      backgroundCrop: reduced.backgroundCrop ?? personalDela.backgroundCrop,
    };
  }, [personalDela]);

  const bgUrl = canvasState?.backgroundAssetId
    ? `/api/assets/${canvasState.backgroundAssetId}`
    : null;
  const bgObjectUrl = useAuthenticatedImage(bgUrl);
  const [bgImageEl, setBgImageEl] = useState<HTMLImageElement | null>(null);
  const [assetImages, setAssetImages] = useState<Map<string, HTMLImageElement>>(
    () => new Map(),
  );

  useEffect(() => {
    if (!bgObjectUrl) {
      setBgImageEl(null);
      return;
    }
    let active = true;
    const img = new Image();
    img.onload = () => {
      if (active) setBgImageEl(img);
    };
    img.src = bgObjectUrl;
    return () => {
      active = false;
    };
  }, [bgObjectUrl]);

  useEffect(() => {
    if (!canvasState) return;
    const ids = collectReferencedAssetIds(canvasState, false);
    if (ids.length === 0) return;
    let active = true;
    const nextMap = new Map<string, HTMLImageElement>();
    void Promise.all(
      ids.map(async (id) => {
        try {
          const blob = await api.fetchAssetBlob(`/api/assets/${id}`);
          const url = URL.createObjectURL(blob);
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => {
              URL.revokeObjectURL(url);
              resolve(el);
            };
            el.onerror = (err) => {
              URL.revokeObjectURL(url);
              reject(err);
            };
            el.src = url;
          });
          nextMap.set(id, img);
        } catch {
          // Non-fatal preview asset skip
        }
      }),
    ).then(() => {
      if (active) setAssetImages(nextMap);
    });
    return () => {
      active = false;
    };
  }, [canvasState]);

  const hasCanvasVisuals = Boolean(
    canvasState &&
      (canvasState.backgroundAssetId ||
        canvasState.objectOrder.some((id) => !canvasState.objects[id]?.deleted)),
  );

  useEffect(() => {
    if (!hasCanvasVisuals || !canvasState || !canvasRef.current) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;
    renderCanvasToContext(ctx, 96, 96, canvasState, {
      backgroundImage: bgImageEl,
      assetImages,
      selectedObjectId: null,
      showPhoneSafeZones: false,
    });
  }, [hasCanvasVisuals, canvasState, bgImageEl, assetImages]);

  const initials = (user.displayName || user.username).slice(0, 2).toUpperCase();

  return (
    <button
      type="button"
      className="minimal-avatar-btn"
      onClick={onClick}
      aria-label="Open my canvas"
      title="Your canvas & wallpaper"
    >
      {hasCanvasVisuals ? (
        <canvas
          ref={canvasRef}
          width={96}
          height={96}
          className="minimal-avatar-canvas"
        />
      ) : userAvatarSrc ? (
        <img src={userAvatarSrc} alt={user.displayName} />
      ) : (
        <span>{initials}</span>
      )}
    </button>
  );
}

export function MinimalHomeView({
  user,
  capabilities,
  realtimeStatus,
  theme,
  onSelectTheme,
  onToggleTheme,
  initialDelaId,
  onConsumeInitialDela,
}: MinimalHomeViewProps) {
  // Internal realtimeStatus is kept on props for callers, while decorative status
  // text is intentionally omitted from the home UI.
  void realtimeStatus;
  const activeTheme = normalizeTheme(theme);
  const [activeStudio, setActiveStudio] = useState<ActiveStudioSession | null>(null);
  const [secondaryViewStack, setSecondaryViewStack] = useState<SecondaryViewName[]>(() =>
    readPersistedSecondaryStack(user.id),
  );
  const secondaryView =
    secondaryViewStack.length > 0
      ? secondaryViewStack[secondaryViewStack.length - 1]!
      : null;

  useEffect(() => {
    writePersistedSecondaryStack(user.id, secondaryViewStack);
  }, [user.id, secondaryViewStack]);

  const openSecondaryView = useCallback((next: SecondaryViewName) => {
    setSecondaryViewStack((prev) => pushNavigationStack(prev, next));
  }, []);

  const popSecondaryView = useCallback(() => {
    setSecondaryViewStack((prev) => popNavigationStack(prev));
  }, []);

  const [unreadNotesCount, setUnreadNotesCount] = useState(0);

  const [personalDela, setPersonalDela] = useState<DelaDetail | null>(null);
  const [friendsOverview, setFriendsOverview] = useState<FriendsOverview | null>(null);
  const [incomingGrants, setIncomingGrants] = useState<DeviceTrustGrantRecord[]>([]);
  const [outgoingGrants, setOutgoingGrants] = useState<DeviceTrustGrantRecord[]>([]);
  const [activeTempWallpapers, setActiveTempWallpapers] = useState<
    TemporaryWallpaperRecord[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [busyRequestIds, setBusyRequestIds] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localOrigStatus, setLocalOrigStatus] =
    useState<AndroidLocalOriginalStatus | null>(null);
  const [savingOnboardingOrig, setSavingOnboardingOrig] = useState(false);
  const onboardingOrigInputRef = useRef<HTMLInputElement | null>(null);

  // Unified search bar (filters accepted friends + searches new users to add)
  const [searchQuery, setSearchQuery] = useState('');
  const [directoryResults, setDirectoryResults] = useState<UserSearchResult[]>([]);
  const [searchingDirectory, setSearchingDirectory] = useState(false);

  const [localDeviceId, setLocalDeviceId] = useState<string | null>(() =>
    getExistingLocalDeviceId(),
  );
  useEffect(() => subscribeLocalDeviceId(setLocalDeviceId), []);
  const isAndroidNative = isTauriRuntime() && capabilities?.os === 'android';

  const refreshHomeData = useCallback(async () => {
    try {
      const [friendsData, grantsData, personalData, notesData, tempData] =
        await Promise.all([
          api.getFriendsOverview(),
          api.listTrustGrants().catch(() => ({
            incomingForMyDevices: [] as DeviceTrustGrantRecord[],
            outgoingToFriends: [] as DeviceTrustGrantRecord[],
          })),
          api.openPersonalDela().catch(() => null),
          typeof api.listStickyNotes === 'function'
            ? api.listStickyNotes().catch(() => null)
            : Promise.resolve(null),
          typeof api.listActiveTemporaryWallpapers === 'function'
            ? api.listActiveTemporaryWallpapers(localDeviceId).catch(() => [])
            : Promise.resolve([] as TemporaryWallpaperRecord[]),
        ]);
      setFriendsOverview(friendsData);
      setIncomingGrants(grantsData.incomingForMyDevices);
      setOutgoingGrants(grantsData.outgoingToFriends);
      setActiveTempWallpapers(tempData);
      if (personalData) setPersonalDela(personalData);
      if (notesData) {
        const nowMs = Date.now();
        setUnreadNotesCount(
          notesData.inbox.filter((n) => {
            if (n.isRead) return false;
            if (!n.expiresAt) return true;
            const expMs = Date.parse(n.expiresAt);
            return !Number.isFinite(expMs) || expMs > nowMs;
          }).length,
        );
      }
      if (isAndroidNative) {
        void syncAndroidTrustGrants(grantsData.incomingForMyDevices).catch(() => {});
        if (typeof getAndroidLocalOriginalStatus === 'function') {
          void getAndroidLocalOriginalStatus()
            .then((st) => setLocalOrigStatus(st))
            .catch(() => {});
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load Dela home');
    } finally {
      setLoading(false);
    }
  }, [isAndroidNative, localDeviceId]);

  useEffect(() => {
    void refreshHomeData();
  }, [refreshHomeData]);

  // Open a specific dela if requested via desktop floating sticky note overlay
  useEffect(() => {
    if (!initialDelaId) return;
    setSecondaryViewStack([]);
    setActiveStudio({
      delaId: initialDelaId,
      recipientFriend: null,
      isPersonalDela: false,
    });
    onConsumeInitialDela?.();
  }, [initialDelaId, onConsumeInitialDela]);

  // Android system/gesture back steps back cleanly through the secondary view stack
  useBackHandler(
    secondaryViewStack.length > 0 && !activeStudio,
    BackPriority.VIEW,
    () => {
      popSecondaryView();
      void refreshHomeData();
    },
  );

  // Live refresh on friend requests, trust grants, and incoming sticky notes
  useEffect(() => {
    const unsub = realtimeClient.onMessage((msg) => {
      if (
        msg.type === 'friend_event' ||
        msg.type === 'trust_grant_updated' ||
        msg.type === 'trust_grant_revoked' ||
        msg.type === 'sticky_note_received' ||
        msg.type === 'sticky_note_deleted' ||
        msg.type === 'sticky_note_read' ||
        msg.type === 'temp_wallpaper_updated' ||
        msg.type === 'shared_wallpaper_updated'
      ) {
        void refreshHomeData();
      }
    });
    let cancelled = false;
    let unlistenOverlay: (() => void) | undefined;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          if (cancelled) return;
          const fn = await listen('dela:sticky-notes-changed', () => {
            void refreshHomeData();
          });
          if (cancelled) {
            fn();
          } else {
            unlistenOverlay = fn;
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      unsub();
      unlistenOverlay?.();
    };
  }, [refreshHomeData]);

  // Search non-friend users cleanly right inside the same search bar
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed.length < 2) {
      setDirectoryResults([]);
      setSearchingDirectory(false);
      return;
    }

    let active = true;
    setSearchingDirectory(true);
    const timer = setTimeout(() => {
      void api
        .searchUsers(trimmed)
        .then((users) => {
          if (active) {
            setDirectoryResults(users.filter((u) => u.relationship !== 'friends'));
          }
        })
        .catch(() => {
          if (active) setDirectoryResults([]);
        })
        .finally(() => {
          if (active) setSearchingDirectory(false);
        });
    }, 220);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  async function handleSelectOnboardingOriginal(
    e: React.ChangeEvent<HTMLInputElement>,
  ) {
    const file = e.target.files?.[0];
    if (!file) return;
    setSavingOnboardingOrig(true);
    setError(null);
    setNotice(null);
    try {
      const asset = await api.uploadAsset(file, 'wallpaper');
      await api.upsertMySharedWallpaper({
        assetId: asset.id,
        sharingEnabled: true,
        sourceLabel: 'imported',
      });
      if (typeof cacheOriginalWallpaperLocally === 'function') {
        const res = await cacheOriginalWallpaperLocally({
          assetId: asset.id,
          blob: file,
          os: capabilities?.os,
          target: 'both',
        });
        setNotice(
          res.triggeredPendingSync
            ? 'Original wallpaper saved — applying pending friend wallpaper now.'
            : 'Original wallpaper saved safely for 24-hour auto-restore.',
        );
      } else {
        setNotice('Original wallpaper saved.');
      }
      await refreshHomeData();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to save original wallpaper',
      );
    } finally {
      setSavingOnboardingOrig(false);
      if (onboardingOrigInputRef.current) onboardingOrigInputRef.current.value = '';
    }
  }

  async function handleOpenPersonalCanvas() {
    setError(null);
    setOpeningId('personal');
    try {
      const detail = personalDela ?? (await api.openPersonalDela());
      setPersonalDela(detail);
      setActiveStudio({
        delaId: detail.id,
        recipientFriend: null,
        isPersonalDela: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open your canvas');
    } finally {
      setOpeningId(null);
    }
  }

  async function handleOpenFriendCanvas(friend: PublicUserProfile) {
    setError(null);
    setOpeningId(friend.id);
    try {
      if (typeof api.openFriendDelaWithWallpaper === 'function') {
        const res = await api.openFriendDelaWithWallpaper(friend.id);
        setActiveStudio({
          delaId: res.dela.id,
          recipientFriend: friend,
          isPersonalDela: false,
          initialFriendWallpaper: res.friendSharedWallpaper,
        });
      } else {
        const detail = await api.openFriendDela(friend.id);
        setActiveStudio({
          delaId: detail.id,
          recipientFriend: friend,
          isPersonalDela: false,
          initialFriendWallpaper: null,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open shared Dela');
    } finally {
      setOpeningId(null);
    }
  }

  async function handleAddFriend(targetUserId: string) {
    if (busyRequestIds[targetUserId]) return;
    setBusyRequestIds((prev) => ({ ...prev, [targetUserId]: true }));
    setError(null);
    try {
      const res = await api.sendFriendRequest(targetUserId);
      setNotice(
        res.status === 'accepted'
          ? 'Friend request accepted!'
          : 'Friend request sent.',
      );
      setDirectoryResults((prev) =>
        prev.map((u) =>
          u.id === targetUserId
            ? {
                ...u,
                relationship:
                  res.status === 'accepted' ? 'friends' : 'outgoing_request',
              }
            : u,
        ),
      );
      await refreshHomeData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send friend request');
    } finally {
      setBusyRequestIds((prev) => {
        const next = { ...prev };
        delete next[targetUserId];
        return next;
      });
    }
  }

  async function handleAcceptFriendRequest(requestId: string) {
    if (busyRequestIds[requestId]) return;
    setBusyRequestIds((prev) => ({ ...prev, [requestId]: true }));
    setError(null);
    try {
      await api.acceptFriendRequest(requestId);
      setNotice('Friend added.');
      setDirectoryResults((prev) =>
        prev.filter((u) => u.friendshipId !== requestId),
      );
      await refreshHomeData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not accept request');
    } finally {
      setBusyRequestIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    }
  }

  async function handleDeclineFriendRequest(requestId: string) {
    if (busyRequestIds[requestId]) return;
    setBusyRequestIds((prev) => ({ ...prev, [requestId]: true }));
    setError(null);
    try {
      await api.declineFriendRequest(requestId);
      await refreshHomeData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not decline request');
    } finally {
      setBusyRequestIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    }
  }

  // Active Drawing Studio view (reuses existing full-featured DelaStudioView)
  if (activeStudio) {
    return (
      <div className="minimal-studio-shell">
        <DelaStudioView
          delaId={activeStudio.delaId}
          userId={user.id}
          recipientFriend={activeStudio.recipientFriend}
          isPersonalDela={activeStudio.isPersonalDela}
          capabilities={capabilities}
          initialFriendWallpaper={activeStudio.initialFriendWallpaper ?? null}
          onBack={() => {
            setActiveStudio(null);
            void refreshHomeData();
          }}
        />
      </div>
    );
  }

  const friends = friendsOverview?.friends ?? [];
  const incomingFriendRequests = friendsOverview?.incomingRequests ?? [];

  const renderFloatingBottomNav = () => (
    <nav className="floating-bottom-nav" aria-label="Main navigation">
      <button
        type="button"
        className={`floating-bottom-nav__btn${secondaryView === null ? ' floating-bottom-nav__btn--active' : ''}`}
        aria-label="Home"
        aria-current={secondaryView === null ? 'page' : undefined}
        onClick={() => {
          setSecondaryViewStack([]);
          void refreshHomeData();
        }}
      >
        <Home size={20} strokeWidth={1.8} />
        {secondaryView === null && <span className="floating-bottom-nav__dot" />}
      </button>

      <button
        type="button"
        className={`floating-bottom-nav__btn${secondaryView === 'friends' ? ' floating-bottom-nav__btn--active' : ''}`}
        aria-label="Friends, Invites and Safety"
        aria-current={secondaryView === 'friends' ? 'page' : undefined}
        onClick={() => openSecondaryView('friends')}
      >
        <Users size={20} strokeWidth={1.8} />
        {incomingFriendRequests.length > 0 && (
          <span
            className="floating-bottom-nav__badge"
            aria-label={`${incomingFriendRequests.length} pending friend requests`}
          >
            {incomingFriendRequests.length > 9 ? '9+' : incomingFriendRequests.length}
          </span>
        )}
        {secondaryView === 'friends' && <span className="floating-bottom-nav__dot" />}
      </button>

      <button
        type="button"
        className="floating-bottom-nav__btn"
        aria-label="Open Studio"
        title="Open your canvas"
        onClick={() => void handleOpenPersonalCanvas()}
      >
        <PlusCircle size={21} strokeWidth={1.8} />
      </button>

      <button
        type="button"
        className={`floating-bottom-nav__btn${secondaryView === 'notes' ? ' floating-bottom-nav__btn--active' : ''}`}
        aria-label="Notifications"
        aria-current={secondaryView === 'notes' ? 'page' : undefined}
        onClick={() => openSecondaryView('notes')}
      >
        <Bell size={20} strokeWidth={1.8} />
        {unreadNotesCount > 0 && (
          <span className="floating-bottom-nav__badge">
            {unreadNotesCount > 9 ? '9+' : unreadNotesCount}
          </span>
        )}
        {secondaryView === 'notes' && <span className="floating-bottom-nav__dot" />}
      </button>

      <button
        type="button"
        className={`floating-bottom-nav__btn${secondaryView === 'settings' ? ' floating-bottom-nav__btn--active' : ''}`}
        aria-label="Settings"
        aria-current={secondaryView === 'settings' ? 'page' : undefined}
        onClick={() => openSecondaryView('settings')}
      >
        <Settings size={20} strokeWidth={1.8} />
        {secondaryView === 'settings' && <span className="floating-bottom-nav__dot" />}
      </button>
    </nav>
  );

  // Secondary full-featured views (Sticky Notes, Friends & Safety, Group Delas, Settings)
  if (secondaryView) {
    // Friends screen renders its own single "Friends" card heading — omit redundant top label
    const viewTitle =
      secondaryView === 'notes'
        ? 'Sticky Notes'
        : secondaryView === 'friends'
          ? ''
          : secondaryView === 'delas'
            ? 'All Delas'
            : 'Settings';

    return (
      <div className="minimal-settings-shell">
        <div className="minimal-settings-topbar">
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="Back"
            onClick={() => {
              popSecondaryView();
              void refreshHomeData();
            }}
          >
            <ArrowLeft size={16} strokeWidth={1.8} /> Back
          </button>
          {viewTitle && <span className="minimal-settings-title">{viewTitle}</span>}
          {secondaryView === 'settings' ? (
            <button
              type="button"
              className="studio-icon-btn"
              onClick={() => openSecondaryView('delas')}
              title="Manage all personal and group shared Delas"
            >
              <Layers size={15} strokeWidth={1.8} /> All Delas
            </button>
          ) : (
            <button
              type="button"
              className="minimal-icon-btn"
              style={{ position: 'relative' }}
              onClick={() => openSecondaryView('notes')}
              aria-label="Sticky Notes"
              title="Sticky Notes & Notifications"
            >
              <Bell size={18} strokeWidth={1.8} />
              {unreadNotesCount > 0 && (
                <span
                  className="notif-badge-dot"
                  aria-label={`${unreadNotesCount} unread sticky notes`}
                >
                  {unreadNotesCount > 9 ? '9+' : unreadNotesCount}
                </span>
              )}
            </button>
          )}
        </div>
        <div className="minimal-settings-body">
          {secondaryView === 'notes' && (
            <StickyNotesView
              userId={user.id}
              onUnreadChange={setUnreadNotesCount}
            />
          )}
          {secondaryView === 'friends' && (
            <FriendsView
              onCountChange={(count) => {
                if (friendsOverview && friendsOverview.incomingRequests.length !== count) {
                  void refreshHomeData();
                }
              }}
            />
          )}
          {secondaryView === 'delas' && (
            <DelasHomeView
              user={user}
              capabilities={capabilities}
              onOpenDela={(delaId) =>
                setActiveStudio({
                  delaId,
                  recipientFriend: null,
                  isPersonalDela: false,
                })
              }
              onOpenProfile={() => openSecondaryView('settings')}
            />
          )}
          {secondaryView === 'settings' && (
            <ProfileView
              capabilities={capabilities}
              theme={activeTheme}
              onSelectTheme={onSelectTheme}
            />
          )}
        </div>
        {renderFloatingBottomNav()}
      </div>
    );
  }

  const queryLower = searchQuery.trim().toLowerCase();
  const filteredFriends = queryLower
    ? friends.filter(
        (f) =>
          f.user.displayName.toLowerCase().includes(queryLower) ||
          f.user.username.toLowerCase().includes(queryLower),
      )
    : friends;

  function getFriendTrustBadge(item: FriendRecord): {
    label: string;
    tone: 'ready' | 'paused' | 'revoked' | null;
  } {
    if (item.myWallpaperPermission === 'paused' || item.friendWallpaperPermission === 'paused') {
      return { label: 'Paused', tone: 'paused' };
    }
    if (item.myWallpaperPermission === 'revoked' || item.friendWallpaperPermission === 'revoked') {
      return { label: 'Revoked', tone: 'revoked' };
    }
    const outgoing = outgoingGrants.filter((g) => g.ownerUserId === item.user.id);
    if (outgoing.some((g) => g.status === 'active')) {
      return { label: 'Ready', tone: 'ready' };
    }
    const incoming = incomingGrants.filter(
      (g) =>
        g.granteeUserId === item.user.id &&
        (!localDeviceId || g.deviceId === localDeviceId),
    );
    if (incoming.some((g) => g.status === 'active')) {
      return { label: 'Ready', tone: 'ready' };
    }
    return { label: '', tone: null };
  }

  return (
    <div className="minimal-home-root">
      <div className="minimal-home-container">
        {/* Minimal Header: Personal Canvas Avatar top-left + Discreet Settings top-right */}
        <header className="minimal-home-header">
          <div className="minimal-home-header__left">
            <PersonalCanvasAvatarButton
              user={user}
              personalDela={personalDela}
              onClick={() => void handleOpenPersonalCanvas()}
            />
          </div>

          <div className="minimal-home-header__actions">
            <button
              type="button"
              className="minimal-icon-btn"
              onClick={onToggleTheme}
              aria-label={`Switch to ${getThemeOption(getNextTheme(activeTheme)).label} theme`}
              title={`Theme: ${getThemeOption(activeTheme).label} (tap for ${getThemeOption(getNextTheme(activeTheme)).label})`}
            >
              {getThemeOption(activeTheme).isLight ? (
                <Moon size={17} strokeWidth={1.8} />
              ) : (
                <Sun size={17} strokeWidth={1.8} />
              )}
            </button>
            <button
              type="button"
              className="minimal-icon-btn"
              style={{ position: 'relative' }}
              onClick={() => openSecondaryView('notes')}
              aria-label="Sticky Notes"
              title="Sticky Notes & Notifications"
            >
              <Bell size={18} strokeWidth={1.8} />
              {unreadNotesCount > 0 && (
                <span
                  className="notif-badge-dot"
                  aria-label={`${unreadNotesCount} unread sticky notes`}
                >
                  {unreadNotesCount > 9 ? '9+' : unreadNotesCount}
                </span>
              )}
            </button>
          </div>
        </header>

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

        {/* Android Original Wallpaper Onboarding Card (required on Android 13+ before 24h temporary applies) */}
        {isAndroidNative &&
          localOrigStatus?.supported &&
          (!localOrigStatus.hasHomeOriginal || localOrigStatus.waitingForOriginal) && (
            <section
              className="dela-card"
              aria-label="Original wallpaper setup"
              style={{ marginBottom: 12, padding: 14 }}
            >
              <input
                ref={onboardingOrigInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(e) => void handleSelectOnboardingOriginal(e)}
              />
              <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 4 }}>
                {localOrigStatus.waitingForOriginal
                  ? 'Friend wallpaper waiting — choose your original wallpaper'
                  : 'Choose your original wallpaper'}
              </div>
              <p
                style={{
                  margin: '0 0 10px',
                  fontSize: 12.5,
                  color: 'var(--text-secondary)',
                  lineHeight: 1.4,
                }}
              >
                Pick your current wallpaper so Dela can safely restore it after 24 hours.
                Live wallpapers, launcher crop, and OEM effects may not restore identically.
              </p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="dela-button dela-button--primary minimal-sm-btn"
                  disabled={savingOnboardingOrig}
                  onClick={() => onboardingOrigInputRef.current?.click()}
                >
                  {savingOnboardingOrig ? 'Saving…' : 'Choose Original Wallpaper'}
                </button>
                <button
                  type="button"
                  className="dela-button dela-button--secondary minimal-sm-btn"
                  disabled={savingOnboardingOrig}
                  onClick={() => openSecondaryView('settings')}
                >
                  Home / Lock Options
                </button>
              </div>
            </section>
          )}

        {/* Active 24-Hour Temporary Wallpapers (recipient controls: Save, Keep, Restore) */}
        <TemporaryWallpaperBanner
          records={activeTempWallpapers}
          capabilities={capabilities}
          onChanged={() => void refreshHomeData()}
          onRevokeGrant={async (grantId, senderName) => {
            await api.revokeTrustGrant(grantId);
            setNotice(`Revoked wallpaper permission for ${senderName}.`);
            await refreshHomeData();
          }}
        />

        {/* Incoming Friend Requests (single approval step: accepting grants mutual wallpaper sharing) */}
        {incomingFriendRequests.length > 0 && (
          <section className="minimal-approval-stack" aria-label="Incoming friend requests">
            {incomingFriendRequests.map((req) => (
              <div key={req.id} className="minimal-approval-card">
                <div className="minimal-approval-card__text">
                  <UserAvatar user={req.user} size={38} />
                  <div>
                    <strong>{req.user.displayName}</strong>{' '}
                    <span style={{ color: 'var(--text-secondary)' }}>
                      @{req.user.username}
                    </span>
                    <span className="minimal-approval-sub">Friend request</span>
                  </div>
                </div>
                <div className="minimal-approval-card__actions">
                  <button
                    type="button"
                    className="dela-button dela-button--primary minimal-sm-btn"
                    disabled={Boolean(busyRequestIds[req.id])}
                    onClick={() => void handleAcceptFriendRequest(req.id)}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="minimal-icon-btn minimal-icon-btn--sm"
                    disabled={Boolean(busyRequestIds[req.id])}
                    onClick={() => void handleDeclineFriendRequest(req.id)}
                    aria-label={`Decline friend request from ${req.user.displayName}`}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {/* Single Clean Search Bar */}
        <div className="minimal-search-wrap">
          <Search size={16} strokeWidth={1.8} className="minimal-search-icon" />
          <input
            type="search"
            className="minimal-search-input"
            aria-label="Search friends"
            placeholder="Search…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="minimal-search-clear"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
            >
              <X size={15} strokeWidth={1.8} />
            </button>
          )}
          <span className="minimal-search-badge" aria-hidden="true">
            <Search size={15} strokeWidth={1.9} />
          </span>
        </div>

        {/* Simple Friend List (each accepted friend's circular avatar displays their latest active wallpaper thumbnail) */}
        <section className="minimal-friend-list" aria-label="Friends">
          {loading ? (
            <div className="minimal-empty-state">Loading friends…</div>
          ) : filteredFriends.length === 0 ? (
            <div className="minimal-empty-state">
              {friends.length === 0
                ? 'No friends yet. Search by @username above to add a friend.'
                : 'No matching friends.'}
            </div>
          ) : (
            filteredFriends.map((item) => {
              const badge = getFriendTrustBadge(item);
              const isOpening = openingId === item.user.id;
              return (
                <button
                  key={item.friendshipId}
                  type="button"
                  className="minimal-friend-row"
                  disabled={openingId !== null}
                  onClick={() => void handleOpenFriendCanvas(item.user)}
                >
                  <div className="minimal-friend-row__main">
                    <UserAvatar
                      user={item.user}
                      imageUrl={item.wallpaperThumbUrl ?? null}
                      size={44}
                    />
                    <div className="minimal-friend-row__meta">
                      <span className="minimal-friend-row__name">
                        {item.user.displayName}
                      </span>
                      <span className="minimal-friend-row__handle">
                        @{item.user.username}
                      </span>
                    </div>
                  </div>
                  <div className="minimal-friend-row__right">
                    {badge.tone && (
                      <span
                        className={`dela-badge ${
                          badge.tone === 'ready'
                            ? 'dela-badge--green'
                            : badge.tone === 'paused'
                              ? 'dela-badge--amber'
                              : 'dela-badge--neutral'
                        }`}
                      >
                        {badge.label}
                      </span>
                    )}
                    <span className="minimal-friend-row__chevron">
                      {isOpening ? '…' : <ChevronRight size={17} />}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </section>

        {/* Inline Add-Friend Matches (only when user types in search bar) */}
        {searchQuery.trim().length >= 2 && (
          <section className="minimal-directory-section" aria-label="Add people">
            <div className="minimal-section-label">
              {searchingDirectory ? 'Searching people…' : 'Add people'}
            </div>
            {!searchingDirectory && directoryResults.length === 0 ? (
              <div className="minimal-directory-empty">
                No new users found for “{searchQuery.trim()}”.
              </div>
            ) : (
              directoryResults.map((person) => (
                <div key={person.id} className="minimal-directory-row">
                  <div className="minimal-friend-row__main">
                    <UserAvatar user={person} size={38} />
                    <div className="minimal-friend-row__meta">
                      <span className="minimal-friend-row__name">
                        {person.displayName}
                      </span>
                      <span className="minimal-friend-row__handle">
                        @{person.username}
                      </span>
                    </div>
                  </div>
                  {person.relationship === 'outgoing_request' ? (
                    <span className="dela-badge dela-badge--amber">Requested</span>
                  ) : person.relationship === 'incoming_request' &&
                    person.friendshipId ? (
                    <button
                      type="button"
                      className="dela-button dela-button--primary minimal-sm-btn"
                      disabled={Boolean(busyRequestIds[person.friendshipId])}
                      onClick={() =>
                        void handleAcceptFriendRequest(person.friendshipId!)
                      }
                    >
                      Accept
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="dela-button dela-button--secondary minimal-sm-btn"
                      disabled={Boolean(busyRequestIds[person.id])}
                      onClick={() => void handleAddFriend(person.id)}
                    >
                      <UserPlus size={14} /> Add
                    </button>
                  )}
                </div>
              ))
            )}
          </section>
        )}
      </div>
      {renderFloatingBottomNav()}
    </div>
  );
}
