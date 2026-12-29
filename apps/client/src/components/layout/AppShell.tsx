import React from 'react';
import {
  Layers,
  Monitor,
  Moon,
  StickyNote,
  Sun,
  User,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { PlatformCapabilities, UserProfile } from '@dela/shared';
import type { RealtimeStatus } from '../../lib/realtime.js';
import { useAuthenticatedImage } from '../../lib/use-auth-image.js';

export type NavTab = 'delas' | 'friends' | 'notes' | 'profile';

interface AppShellProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  user: UserProfile;
  capabilities: PlatformCapabilities | null;
  realtimeStatus: RealtimeStatus;
  unreadNotesCount: number;
  incomingRequestsCount: number;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  children: React.ReactNode;
}

const TAB_META: Record<NavTab, { label: string; title: string }> = {
  delas: { label: 'Delas', title: 'Shared Delas' },
  friends: { label: 'Friends', title: 'Friends & Permissions' },
  notes: { label: 'Notes', title: 'Sticky Notes' },
  profile: { label: 'Profile', title: 'Profile & Device' },
};

export function AppShell({
  activeTab,
  onSelectTab,
  user,
  capabilities,
  realtimeStatus,
  unreadNotesCount,
  incomingRequestsCount,
  theme,
  onToggleTheme,
  children,
}: AppShellProps) {
  const avatarSrc = useAuthenticatedImage(user.avatarUrl);
  const initials = (user.displayName || user.username).slice(0, 2).toUpperCase();

  return (
    <div className="app-shell">
      <aside className="app-sidebar" aria-label="Primary navigation">
        <div>
          <div className="sidebar-header">
            <div className="brand-mark" aria-hidden="true">
              <Layers size={18} strokeWidth={2} />
            </div>
            <span className="sidebar-title">Dela</span>
          </div>

          <nav className="nav-list">
            <button
              type="button"
              className="nav-item"
              aria-current={activeTab === 'delas' ? 'page' : undefined}
              onClick={() => onSelectTab('delas')}
            >
              <Layers size={18} strokeWidth={1.8} />
              <span>Delas</span>
            </button>

            <button
              type="button"
              className="nav-item"
              aria-current={activeTab === 'friends' ? 'page' : undefined}
              onClick={() => onSelectTab('friends')}
            >
              <Users size={18} strokeWidth={1.8} />
              <span>Friends</span>
              {incomingRequestsCount > 0 && (
                <span className="nav-count-pill">{incomingRequestsCount}</span>
              )}
            </button>

            <button
              type="button"
              className="nav-item"
              aria-current={activeTab === 'notes' ? 'page' : undefined}
              onClick={() => onSelectTab('notes')}
            >
              <StickyNote size={18} strokeWidth={1.8} />
              <span>Notes</span>
              {unreadNotesCount > 0 && (
                <span className="nav-count-pill">{unreadNotesCount}</span>
              )}
            </button>

            <button
              type="button"
              className="nav-item"
              aria-current={activeTab === 'profile' ? 'page' : undefined}
              onClick={() => onSelectTab('profile')}
            >
              <User size={18} strokeWidth={1.8} />
              <span>Profile</span>
            </button>
          </nav>
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="nav-item"
            onClick={() => onSelectTab('profile')}
            title="Open profile"
          >
            <div className="avatar-circle avatar-circle--sm">
              {avatarSrc ? <img src={avatarSrc} alt={user.displayName} /> : initials}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {user.displayName}
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--text-tertiary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                @{user.username}
              </div>
            </div>
          </button>
        </div>
      </aside>

      <div className="app-main">
        <header className="app-topbar">
          <h2>{TAB_META[activeTab].title}</h2>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              className={
                realtimeStatus === 'connected'
                  ? 'dela-badge dela-badge--green'
                  : realtimeStatus === 'offline'
                    ? 'dela-badge dela-badge--amber'
                    : 'dela-badge dela-badge--neutral'
              }
            >
              {realtimeStatus === 'connected' ? (
                <>
                  <Wifi size={12} /> Live
                </>
              ) : realtimeStatus === 'offline' ? (
                <>
                  <WifiOff size={12} /> Offline
                </>
              ) : (
                <>
                  <Wifi size={12} /> {realtimeStatus === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}
                </>
              )}
            </span>

            {capabilities && (
              <span
                className={
                  capabilities.runtime === 'tauri-native'
                    ? 'dela-badge dela-badge--green'
                    : 'dela-badge dela-badge--neutral'
                }
                title={capabilities.wallpaperLimitationNote ?? 'Native desktop integration ready'}
              >
                <Monitor size={13} />
                {capabilities.runtime === 'tauri-native'
                  ? `Native (${capabilities.os})`
                  : 'Browser Preview'}
              </span>
            )}

            <button
              type="button"
              className="dela-button dela-button--ghost"
              style={{ width: 38, height: 38, padding: 0 }}
              onClick={onToggleTheme}
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} appearance`}
              title="Toggle appearance"
            >
              {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
            </button>
          </div>
        </header>

        <div className="app-content">{children}</div>
      </div>
    </div>
  );
}
