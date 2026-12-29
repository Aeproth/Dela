import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StickyNoteRecord } from '@dela/shared';
import { StickyOverlayWindow } from '../components/overlay/StickyOverlayWindow.js';
import { api } from '../lib/api.js';
import * as platform from '../lib/platform.js';

vi.mock('../lib/api.js', () => ({
  api: {
    listStickyNotes: vi.fn(),
    markStickyNoteRead: vi.fn(),
  },
  syncConfiguredServerUrlWithNative: vi.fn(async () => null),
  initializeAuthTokenStore: vi.fn(async () => {}),
}));

vi.mock('../lib/platform.js', async () => {
  const actual = await vi.importActual<typeof platform>('../lib/platform.js');
  return {
    ...actual,
    isTauriRuntime: vi.fn(() => false),
    getLatestOverlayNote: vi.fn(async () => null),
    getNativeConfig: vi.fn(async () => actual.DEFAULT_NATIVE_CONFIG),
    updateNativeConfig: vi.fn(async (next) => next),
    hideStickyOverlay: vi.fn(async () => {}),
    openMainToDela: vi.fn(async () => {}),
  };
});

const SAMPLE_NOTE: StickyNoteRecord = {
  id: 'sn-overlay-1',
  senderId: 'u-alice',
  recipientId: 'u-bob',
  delaId: 'dela-shared-42',
  noteType: 'text',
  textContent: 'Don’t forget dinner at 7! 🍝',
  drawingOps: [],
  previewAssetId: null,
  previewUrl: null,
  colorTheme: 'cream',
  deliveryMode: 'widget',
  deliveryStatus: 'delivered',
  isRead: false,
  readAt: null,
  expiresAt: null,
  createdAt: '2026-12-02T08:00:00Z',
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
};

describe('Phase 4 — Floating StickyOverlayWindow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listStickyNotes).mockResolvedValue({
      inbox: [SAMPLE_NOTE],
      sent: [],
    });
    vi.mocked(api.markStickyNoteRead).mockResolvedValue({
      ...SAMPLE_NOTE,
      isRead: true,
      deliveryStatus: 'read',
      readAt: '2026-12-02T08:01:00Z',
    });
  });

  it('displays incoming sticky note, opens associated Dela, and marks note as read', async () => {
    render(<StickyOverlayWindow />);

    expect(await screen.findByText('From Alice')).toBeInTheDocument();
    expect(screen.getByText('Don’t forget dinner at 7! 🍝')).toBeInTheDocument();

    // Open associated Dela button forwards exact delaId to native bridge
    fireEvent.click(screen.getByRole('button', { name: /Open Dela/i }));
    await waitFor(() => {
      expect(platform.openMainToDela).toHaveBeenCalledWith('dela-shared-42');
    });

    // Mark Read marks note read via API and hides overlay once queue is cleared
    fireEvent.click(screen.getByRole('button', { name: /Mark Read/i }));
    await waitFor(() => {
      expect(api.markStickyNoteRead).toHaveBeenCalledWith('sn-overlay-1');
      expect(platform.hideStickyOverlay).toHaveBeenCalledTimes(1);
    });
  });
});
