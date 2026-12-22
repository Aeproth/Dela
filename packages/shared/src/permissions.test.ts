import { describe, expect, it } from 'vitest';
import {
  canDrawOnPane,
  canManageMembers,
  canModifyWallpaper,
  canRemoteUpdateDevice,
  canSendStickyToPane,
  canViewPane,
} from './permissions.js';

describe('permissions matrix', () => {
  it('denies all actions to non-members', () => {
    expect(canViewPane(null)).toBe(false);
    expect(canDrawOnPane(null)).toBe(false);
    expect(canSendStickyToPane(null)).toBe(false);
    expect(canModifyWallpaper(null)).toBe(false);
    expect(canManageMembers(null)).toBe(false);
  });

  it('enforces viewer vs sticky_only vs editor vs owner capabilities', () => {
    const viewer = { role: 'viewer' as const, canChangeWallpaper: false };
    expect(canViewPane(viewer)).toBe(true);
    expect(canDrawOnPane(viewer)).toBe(false);
    expect(canSendStickyToPane(viewer)).toBe(false);
    expect(canModifyWallpaper(viewer)).toBe(false);

    const sticky = { role: 'sticky_only' as const, canChangeWallpaper: false };
    expect(canDrawOnPane(sticky)).toBe(false);
    expect(canSendStickyToPane(sticky)).toBe(true);

    const editorNoWall = { role: 'editor' as const, canChangeWallpaper: false };
    expect(canDrawOnPane(editorNoWall)).toBe(true);
    expect(canModifyWallpaper(editorNoWall)).toBe(false);

    const editorWithWall = { role: 'editor' as const, canChangeWallpaper: true };
    expect(canModifyWallpaper(editorWithWall)).toBe(true);
    expect(canManageMembers(editorWithWall)).toBe(false);

    const owner = { role: 'owner' as const, canChangeWallpaper: false };
    expect(canModifyWallpaper(owner)).toBe(true);
    expect(canManageMembers(owner)).toBe(true);
  });

  it('enforces persistent per-device trust grant scopes and revocation status', () => {
    expect(canRemoteUpdateDevice(null, 'any')).toBe(false);
    expect(
      canRemoteUpdateDevice(
        { status: 'paused', allowWallpaper: true, allowHomeStickies: true },
        'wallpaper',
      ),
    ).toBe(false);
    expect(
      canRemoteUpdateDevice(
        { status: 'paused', allowWallpaper: true, allowHomeStickies: true },
        'any',
      ),
    ).toBe(false);
    expect(
      canRemoteUpdateDevice(
        { status: 'revoked', allowWallpaper: true, allowHomeStickies: true },
        'any',
      ),
    ).toBe(false);
    expect(
      canRemoteUpdateDevice(
        { status: 'active', allowWallpaper: true, allowHomeStickies: false },
        'wallpaper',
      ),
    ).toBe(true);
    expect(
      canRemoteUpdateDevice(
        { status: 'active', allowWallpaper: true, allowHomeStickies: false },
        'stickies',
      ),
    ).toBe(false);
  });
});
