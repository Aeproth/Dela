import React, { useEffect, useState } from 'react';
import * as authImageModule from '../../lib/use-auth-image.js';

export interface AvatarIdentity {
  id?: string | null;
  username?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
}

const DEFAULT_AVATAR_GRADIENTS: ReadonlyArray<readonly [string, string]> = [
  ['#f18470', '#f7b290'],
  ['#4e9487', '#7ab5a9'],
  ['#e5927c', '#f3b79b'],
  ['#6a9a8b', '#93bdb0'],
  ['#d9877b', '#efb1a3'],
  ['#5b8c85', '#87b3ac'],
  ['#e89a78', '#f5c09e'],
  ['#6e948c', '#98bab3'],
];

function hashIdentity(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function getAvatarInitials(user: AvatarIdentity): string {
  const raw = (user.displayName || user.username || '?').trim();
  if (!raw) return '?';
  const parts = raw.split(/\s+/).filter(Boolean);
  const first = parts[0];
  const second = parts[1];
  if (first && second) {
    return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
  }
  return raw.slice(0, 2).toUpperCase();
}

export function getDefaultAvatarGradient(user: AvatarIdentity): string {
  const seed = user.id || user.username || user.displayName || 'dela-user';
  const idx = hashIdentity(seed) % DEFAULT_AVATAR_GRADIENTS.length;
  const pair = DEFAULT_AVATAR_GRADIENTS[idx] ?? DEFAULT_AVATAR_GRADIENTS[0]!;
  return `linear-gradient(135deg, ${pair[0]}, ${pair[1]})`;
}

interface UserAvatarProps {
  user: AvatarIdentity;
  /**
   * Optional explicit image URL override (e.g. an accepted friend's optimized
   * wallpaper thumbnail `/api/friends/:id/wallpaper-thumbnail?v=...`).
   * When omitted (`undefined`), falls back to `user.avatarUrl`.
   * When explicitly `null`, renders deterministic initials directly.
   */
  imageUrl?: string | null;
  size?: number;
  className?: string;
  alt?: string;
}

/**
 * Shared circular avatar used across MinimalHomeView, FriendsView, and ProfileView.
 * - For accepted friends, renders their optimized circular wallpaper thumbnail (`imageUrl`).
 * - For profiles & friend requests, renders the user's uploaded profile image (`user.avatarUrl`).
 * - Gracefully handles loading states and broken/missing images by rendering clean
 *   deterministic initials with zero broken image icons.
 */
export function UserAvatar({
  user,
  imageUrl,
  size = 40,
  className,
  alt,
}: UserAvatarProps) {
  const targetUrl = imageUrl !== undefined ? imageUrl : (user.avatarUrl ?? null);
  let imageSrc: string | null = null;
  let loading = false;
  let useStateHook: typeof authImageModule.useAuthenticatedImageState | null = null;
  try {
    const candidate = (
      authImageModule as {
        useAuthenticatedImageState?: typeof authImageModule.useAuthenticatedImageState;
      }
    ).useAuthenticatedImageState;
    if (typeof candidate === 'function') {
      useStateHook = candidate;
    }
  } catch {
    useStateHook = null;
  }
  if (useStateHook) {
    const res = useStateHook(targetUrl);
    imageSrc = res.url;
    loading = res.loading;
  } else {
    imageSrc = authImageModule.useAuthenticatedImage(targetUrl);
  }
  const [imgBroken, setImgBroken] = useState(false);

  useEffect(() => {
    setImgBroken(false);
  }, [targetUrl, imageSrc]);

  const showImage = Boolean(imageSrc) && !imgBroken;
  const label = alt ?? user.displayName ?? user.username ?? 'User';
  const fontSize = Math.max(11, Math.round(size * 0.36));

  return (
    <span
      className={className ? `avatar-circle ${className}` : 'avatar-circle'}
      data-avatar-state={showImage ? 'image' : loading ? 'loading' : 'fallback'}
      style={{
        width: size,
        height: size,
        minWidth: size,
        fontSize,
        background: showImage ? 'var(--bg-surface-strong)' : getDefaultAvatarGradient(user),
        color: '#ffffff',
        border: '1.5px solid rgba(255, 255, 255, 0.72)',
        overflow: 'hidden',
        opacity: loading && !showImage ? 0.85 : 1,
        transition: 'opacity 140ms ease',
      }}
    >
      {showImage && imageSrc ? (
        <img
          src={imageSrc}
          alt={label}
          onError={() => setImgBroken(true)}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block',
          }}
        />
      ) : (
        getAvatarInitials(user)
      )}
    </span>
  );
}
