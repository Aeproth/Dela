import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FriendsOverview,
  PaneDetail,
  PublicUserProfile,
  SendPaneResult,
} from '@pane/shared';
import { PaneStudioView } from '../components/studio/PaneStudioView.js';
import { api } from '../lib/api.js';
import { EMOJI_FONT_FAMILY } from '../lib/canvas-renderer.js';
import {
  EMOJI_CATALOG,
  EMOJI_CATEGORIES,
  applySkinTone,
  searchEmojis,
} from '../lib/emoji-catalog.js';

vi.mock('../lib/api.js', () => ({
  ApiError: class ApiError extends Error {},
  api: {
    getFriendsOverview: vi.fn(),
    listTrustGrants: vi.fn(),
    openPersonalPane: vi.fn(),
    openFriendPane: vi.fn(),
    getPane: vi.fn(),
    listPaneMembers: vi.fn(),
    appendOps: vi.fn(),
    sendPane: vi.fn(),
    fetchAssetBlob: vi.fn(),
  },
}));

vi.mock('../lib/use-auth-image.js', () => ({
  useAuthenticatedImage: () => null,
}));

vi.mock('../lib/platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/platform.js')>();
  return {
    ...actual,
    isTauriRuntime: () => true,
  };
});

const FRIEND_MAYA: PublicUserProfile = {
  id: 'u-maya',
  username: 'maya',
  displayName: 'Maya',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const FRIEND_ALEX: PublicUserProfile = {
  id: 'u-alex',
  username: 'alex',
  displayName: 'Alex',
  bio: '',
  statusText: '',
  avatarAssetId: null,
  avatarUrl: null,
};

const PERSONAL_PANE: PaneDetail = {
  id: 'pane-personal-1',
  ownerId: 'u-me',
  title: 'My Pane',
  kind: 'wallpaper',
  wallpaperTarget: 'both',
  backgroundAssetId: null,
  backgroundUrl: null,
  backgroundCrop: null,
  aspectRatio: '9:16',
  currentSeq: 1,
  role: 'owner',
  canChangeWallpaper: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ops: [],
};

function stubCanvas2D() {
  const ctxMock = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arcTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 50 })),
    drawImage: vi.fn(),
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ctxMock,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

describe('Personal Canvas Send to Friend & Expanded Noto Emoji Picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    stubCanvas2D();

    const overview: FriendsOverview = {
      friends: [
        { friendshipId: 'f-1', since: '2026-12-01T00:00:00Z', user: FRIEND_MAYA },
        { friendshipId: 'f-2', since: '2026-12-02T00:00:00Z', user: FRIEND_ALEX },
      ],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    };
    vi.mocked(api.getFriendsOverview).mockResolvedValue(overview);
    vi.mocked(api.listTrustGrants).mockResolvedValue({
      incomingForMyDevices: [],
      outgoingToFriends: [],
    });
    vi.mocked(api.getPane).mockResolvedValue(PERSONAL_PANE);
    vi.mocked(api.listPaneMembers).mockResolvedValue([]);
    vi.mocked(api.appendOps).mockResolvedValue({ ops: [], currentSeq: 2 });
  });

  it('shows both Set My Wallpaper and Send to Friend on personal canvas with explicit recipient confirmation before sending', async () => {
    const sentResult: SendPaneResult = {
      status: 'sent',
      paneId: 'pane-shared-maya',
      recipientUserId: 'u-maya',
      recipientDisplayName: 'Maya',
      seq: 3,
      deliveredLiveCount: 1,
      queuedOfflineCount: 0,
      requestedApprovalCount: 0,
      devices: [
        {
          deviceId: 'dev-maya-and',
          deviceName: 'Maya Phone',
          platform: 'android',
          outcome: 'sent_live',
          grantId: 'grant-maya-1',
          transport: 'fcm',
        },
      ],
    };
    vi.mocked(api.sendPane).mockResolvedValue(sentResult);

    render(
      <PaneStudioView
        paneId={PERSONAL_PANE.id}
        userId="u-me"
        isPersonalPane={true}
        onBack={vi.fn()}
      />,
    );

    const setWallBtn = await screen.findByRole('button', {
      name: /set my wallpaper/i,
    });
    const sendFriendBtn = screen.getByRole('button', {
      name: /send to friend/i,
    });
    expect(setWallBtn).toBeInTheDocument();
    expect(sendFriendBtn).toBeInTheDocument();

    // Open Send to Friend modal
    fireEvent.click(sendFriendBtn);
    await screen.findByRole('dialog', { name: /send canvas to a friend/i });

    // Select Maya from the friend list -> explicit confirmation box shows recipient & privacy notice
    const mayaBtn = await screen.findByRole('option', { name: /maya/i });
    fireEvent.click(mayaBtn);

    expect(screen.getByText(/Recipient: Maya \(@maya\)/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Sends a separate copy — your personal canvas stays private/i),
    ).toBeInTheDocument();

    // Confirm send -> invokes existing api.sendPane with personal pane ID + recipient friend ID
    const confirmBtn = screen.getByRole('button', { name: /send to maya/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(api.sendPane).toHaveBeenCalledWith(PERSONAL_PANE.id, 'u-maya');
    });
    expect(await screen.findByText('Pane sent!')).toBeInTheDocument();
  });

  it('provides categorized Unicode emoji library with bilingual search, skin tones, ZWJ support, and Noto font stack', () => {
    expect(EMOJI_CATALOG.length).toBeGreaterThanOrEqual(350);
    expect(EMOJI_CATEGORIES.length).toBe(9);
    expect(EMOJI_FONT_FAMILY.startsWith('"PaneNotoColorEmoji"')).toBe(true);

    // Bilingual search (English & Swedish)
    expect(searchEmojis('coffee').some((e) => e.emoji === '☕')).toBe(true);
    expect(searchEmojis('kaffe').some((e) => e.emoji === '☕')).toBe(true);
    expect(searchEmojis('hjärta').some((e) => e.emoji === '❤️')).toBe(true);
    expect(searchEmojis('zwj').some((e) => e.emoji === '❤️‍🔥')).toBe(true);

    // Skin-tone modifier handling for plain, VS16, and ZWJ emojis
    expect(applySkinTone({ emoji: '👍', skinTone: true }, 'medium')).toBe('👍🏽');
    expect(applySkinTone({ emoji: '✌️', skinTone: true }, 'medium')).toBe('✌🏽');
    expect(applySkinTone({ emoji: '🤷‍♀️', skinTone: true }, 'medium')).toBe('🤷🏽‍♀️');
    expect(applySkinTone({ emoji: '❤️', skinTone: false }, 'dark')).toBe('❤️');
  });

  it('filters emojis, applies skin tones, and inserts ZWJ sequences onto canvas in PaneStudioView', async () => {
    render(
      <PaneStudioView
        paneId={PERSONAL_PANE.id}
        userId="u-me"
        isPersonalPane={true}
        onBack={vi.fn()}
      />,
    );

    // Switch to Emoji tool
    const emojiToolBtn = await screen.findByRole('button', {
      name: /emoji and stickers/i,
    });
    fireEvent.click(emojiToolBtn);

    // Select medium skin tone
    const mediumToneRadio = screen.getByRole('radio', { name: /medium skin tone/i });
    fireEvent.click(mediumToneRadio);

    // Search for thumbs up in Swedish
    const searchInput = screen.getByRole('searchbox', { name: /search emojis/i });
    fireEvent.change(searchInput, { target: { value: 'tummen upp' } });

    const thumbsBtn = await screen.findByRole('button', { name: '👍🏽' });
    expect(thumbsBtn.getAttribute('title')).toBe('Thumbs Up');
    fireEvent.click(thumbsBtn);

    await waitFor(() => {
      expect(api.appendOps).toHaveBeenCalled();
    });
    const firstCallOps = vi.mocked(api.appendOps).mock.calls[0]?.[1] as Array<{
      opType: string;
      payload?: { object?: { value?: string } };
    }>;
    expect(firstCallOps[0]?.opType).toBe('add_object');
    expect(firstCallOps[0]?.payload?.object?.value).toBe('👍🏽');

    // Re-open Emoji tool (placing an emoji switches to Select so user can position it)
    fireEvent.click(emojiToolBtn);

    // Custom emoji input supports long ZWJ sequences without 8-char truncation
    const customInput = screen.getByLabelText(/custom emoji/i);
    fireEvent.change(customInput, { target: { value: '👨‍👩‍👧‍👦' } });
    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    await waitFor(() => {
      expect(api.appendOps).toHaveBeenCalledTimes(2);
    });
    const secondCallOps = vi.mocked(api.appendOps).mock.calls[1]?.[1] as Array<{
      payload?: { object?: { value?: string } };
    }>;
    expect(secondCallOps[0]?.payload?.object?.value).toBe('👨‍👩‍👧‍👦');
  });
});
