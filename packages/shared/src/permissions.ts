import type { DelaRole, TrustGrantStatus } from './types.js';

export interface DelaMemberPermission {
  role: DelaRole;
  canChangeWallpaper: boolean;
}

export interface DeviceTrustGrantPermission {
  status: TrustGrantStatus;
  allowWallpaper: boolean;
  allowHomeStickies: boolean;
}

export function canViewDela(member: DelaMemberPermission | null): boolean {
  return member !== null;
}

export function canDrawOnDela(member: DelaMemberPermission | null): boolean {
  if (!member) return false;
  return member.role === 'owner' || member.role === 'editor';
}

export function canSendStickyToDela(member: DelaMemberPermission | null): boolean {
  if (!member) return false;
  return (
    member.role === 'owner' ||
    member.role === 'editor' ||
    member.role === 'sticky_only'
  );
}

export function canModifyWallpaper(member: DelaMemberPermission | null): boolean {
  if (!member) return false;
  return member.role === 'owner' || (member.role === 'editor' && member.canChangeWallpaper);
}

export function canManageMembers(member: DelaMemberPermission | null): boolean {
  return member?.role === 'owner';
}

export function canRemoteUpdateDevice(
  grant: DeviceTrustGrantPermission | null,
  scope: 'wallpaper' | 'stickies' | 'any' = 'any',
): boolean {
  if (!grant || grant.status !== 'active') return false;
  if (scope === 'wallpaper') return grant.allowWallpaper;
  if (scope === 'stickies') return grant.allowHomeStickies;
  return grant.allowWallpaper || grant.allowHomeStickies;
}
