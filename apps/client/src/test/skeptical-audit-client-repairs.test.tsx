import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { StickyNoteRecord, TextObject } from '@dela/shared';
import * as platform from '../lib/platform.js';
import {
  __resetTokenStoreForTests,
  api,
  clearLocalAuthSession,
  loadStoredTokens,
  setConfiguredServerUrl,
} from '../lib/api.js';
import {
  getExistingLocalDeviceId,
  rotateStableLocalDeviceId,
  subscribeLocalDeviceId,
} from '../lib/device.js';
import { getObjectBounds } from '../lib/canvas-renderer.js';
import { StickyOverlayWindow } from '../components/overlay/StickyOverlayWindow.js';
import { TextComposerModal, DEFAULT_TEXT_DRAFT } from '../components/studio/TextComposerModal.js';

describe('Skeptical Audit — Batch 4 Client Regression Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    __resetTokenStoreForTests();
    setConfiguredServerUrl('http://127.0.0.1:4100');
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('FE-C1 & M-6: rotateStableLocalDeviceId forces native device ID replacement and notifies subscribers', async () => {
    const spyNative = vi
      .spyOn(platform, 'getOrCreateNativeDeviceId')
      .mockImplementation(async (preferredId) => preferredId ?? null);

    const notified: Array<string | null> = [];
    const unsub = subscribeLocalDeviceId((id) => notified.push(id));

    const rotated = await rotateStableLocalDeviceId('android');
    unsub();

    expect(rotated.startsWith('dev-and-')).toBe(true);
    expect(spyNative).toHaveBeenCalledWith(rotated, true);
    expect(getExistingLocalDeviceId()).toBe(rotated);
    expect(notified).toEqual([rotated]);
  });

  it('FE-M1: authedFetch re-hydration discards stale tokens if logout fires mid-IPC and strips refreshToken when native-managed', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    let resolveLoad!: (val: platform.SecureTokenLoadResult) => void;
    const loadPromise = new Promise<platform.SecureTokenLoadResult>((resolve) => {
      resolveLoad = resolve;
    });

    vi.spyOn(platform, 'getAndroidSyncedTokens').mockResolvedValue({ supported: false });
    vi.spyOn(platform, 'loadSecureAuthTokens').mockReturnValue(loadPromise);
    vi.spyOn(platform, 'clearSecureAuthTokens').mockResolvedValue({
      supported: true,
      cleared: true,
      backend: 'mock',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const meReq = api.getMe().catch(() => null);
    // Simulate explicit logout firing while native Keystore load is in flight
    await clearLocalAuthSession();
    resolveLoad({
      supported: true,
      tokens: {
        accessToken: 'stale-access-token',
        refreshToken: 'secret-refresh-token',
        expiresInSeconds: 900,
      },
      corrupted: false,
      nativeRefreshManaged: true,
      error: null,
      backend: 'android-keystore',
    });
    await meReq;

    // Logout must NOT be resurrected by the late IPC resolution!
    expect(loadStoredTokens()).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Now test normal native-managed rehydration without logout: refreshToken MUST be stripped in JS
    vi.spyOn(platform, 'loadSecureAuthTokens').mockResolvedValue({
      supported: true,
      tokens: {
        accessToken: 'fresh-native-access',
        refreshToken: 'must-never-leak-to-js',
        expiresInSeconds: 900,
      },
      corrupted: false,
      nativeRefreshManaged: true,
      error: null,
      backend: 'android-keystore',
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'u1', username: 'alice', displayName: 'Alice' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await api.getMe();
    const stored = loadStoredTokens();
    expect(stored?.accessToken).toBe('fresh-native-access');
    expect(stored?.refreshToken).toBe('');
  });

  it('FE-H3: getObjectBounds wraps long multi-word text so selection box fits canvas width and grows vertically', () => {
    const longText: TextObject = {
      id: 'txt-long',
      type: 'text',
      authorId: 'u1',
      content: 'This is a very long caption written on OnePlus 9 to verify automatic word wrap bounds',
      color: '#ffffff',
      backgroundColor: '#141517',
      fontFamily: 'sans',
      fontSize: 0.068,
      align: 'center',
      x: 0.5,
      y: 0.5,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    const shortText: TextObject = { ...longText, id: 'txt-short', content: 'Hi' };

    const longBounds = getObjectBounds(longText, 9 / 16);
    const shortBounds = getObjectBounds(shortText, 9 / 16);

    expect(longBounds.width).toBeLessThanOrEqual(0.96);
    expect(longBounds.height).toBeGreaterThan(shortBounds.height * 2);
  });

  it('FE-H5: StickyOverlayWindow clears stale cached note when server reports it read/deleted and surfaces mark-read errors', async () => {
    const staleNote: StickyNoteRecord = {
      id: 'sn-stale-1',
      senderId: 'u-alice',
      recipientId: 'u-bob',
      sender: {
        id: 'u-alice',
        username: 'alice',
        displayName: 'Alice',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
      },
      recipient: {
        id: 'u-bob',
        username: 'bob',
        displayName: 'Bob',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
      },
      delaId: null,
      noteType: 'text',
      textContent: 'Already read note should never resurrect',
      drawingOps: [],
      previewAssetId: null,
      previewUrl: null,
      colorTheme: 'cream',
      deliveryMode: 'widget',
      deliveryStatus: 'delivered',
      isRead: false,
      readAt: null,
      expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
    };

    const unreadNote: StickyNoteRecord = {
      ...staleNote,
      id: 'sn-live-2',
      textContent: 'Fresh unread note',
    };

    vi.spyOn(platform, 'getLatestOverlayNote').mockResolvedValue(staleNote);
    const clearSpy = vi.spyOn(platform, 'clearLatestOverlayNote').mockResolvedValue();
    vi.spyOn(platform, 'getNativeConfig').mockResolvedValue({ ...platform.DEFAULT_NATIVE_CONFIG });
    vi.spyOn(api, 'listStickyNotes').mockResolvedValue({
      inbox: [{ ...staleNote, isRead: true }, unreadNote],
      sent: [],
    });
    vi.spyOn(api, 'markStickyNoteRead').mockRejectedValue(new Error('Network offline'));

    render(<StickyOverlayWindow />);

    expect(await screen.findByText('Fresh unread note')).toBeInTheDocument();
    expect(screen.queryByText('Already read note should never resurrect')).not.toBeInTheDocument();
    expect(clearSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Mark Read/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Network offline');
  });

  it('FE-M3: TextComposerModal size slider prevents default on mouseDown/pointerDown so text input retains focus', () => {
    const onChange = vi.fn();
    render(
      <TextComposerModal
        draft={{ ...DEFAULT_TEXT_DRAFT, content: 'Hello' }}
        onChange={onChange}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const slider = screen.getByLabelText('Size') as HTMLInputElement;
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 20,
      right: 100,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const mouseEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    slider.dispatchEvent(mouseEvent);
    expect(mouseEvent.defaultPrevented).toBe(true);

    fireEvent.change(slider, { target: { value: '0.11' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ fontSize: 0.11 }));
  });
});
