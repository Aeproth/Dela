import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FriendsView } from '../components/views/FriendsView.js';
import { StickyNotesView } from '../components/views/StickyNotesView.js';
import { api } from '../lib/api.js';

vi.mock('../lib/api.js', () => ({
  api: {
    getFriendsOverview: vi.fn(),
    searchUsers: vi.fn(),
    sendFriendRequest: vi.fn(),
    acceptFriendRequest: vi.fn(),
    declineFriendRequest: vi.fn(),
    cancelFriendRequest: vi.fn(),
    removeFriend: vi.fn(),
    createInviteCode: vi.fn(),
    redeemInviteCode: vi.fn(),
    blockUser: vi.fn(),
    unblockUser: vi.fn(),
    createReport: vi.fn(),
    listStickyNotes: vi.fn(),
    createStickyNote: vi.fn(),
    updateStickyNote: vi.fn(),
    markStickyNoteRead: vi.fn(),
    deleteStickyNote: vi.fn(),
  },
}));

describe('Phase 3 Social & Sticky Notes UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  it('searches users and sends a friend request in FriendsView', async () => {
    vi.mocked(api.getFriendsOverview).mockResolvedValue({
      friends: [],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });
    vi.mocked(api.searchUsers).mockResolvedValue([
      {
        id: 'u-bob',
        username: 'bob',
        displayName: 'Bob',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
        relationship: 'none',
        friendshipId: null,
      },
    ]);
    vi.mocked(api.sendFriendRequest).mockResolvedValue({
      friendshipId: 'f-1',
      status: 'pending',
    });

    render(<FriendsView />);

    const searchInput = await screen.findByLabelText(
      'Search by username or display name',
    );
    fireEvent.change(searchInput, { target: { value: 'bob' } });
    fireEvent.click(screen.getByRole('button', { name: /Search/i }));

    expect(await screen.findByText('Bob')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add/i }));

    await waitFor(() => {
      expect(api.sendFriendRequest).toHaveBeenCalledWith('u-bob');
    });
  });

  it('composes and sends a Sticky Note to an accepted friend', async () => {
    const friend = {
      id: 'u-bob',
      username: 'bob',
      displayName: 'Bob',
      bio: '',
      statusText: '',
      avatarAssetId: null,
      avatarUrl: null,
    };
    const me = {
      id: 'u-alice',
      username: 'alice',
      displayName: 'Alice',
      bio: '',
      statusText: '',
      avatarAssetId: null,
      avatarUrl: null,
    };

    vi.mocked(api.getFriendsOverview).mockResolvedValue({
      friends: [{ friendshipId: 'f-1', since: '2026-12-01T00:00:00Z', user: friend }],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });
    vi.mocked(api.listStickyNotes).mockResolvedValue({ inbox: [], sent: [] });
    vi.mocked(api.createStickyNote).mockResolvedValue({
      id: 'sn-1',
      senderId: me.id,
      recipientId: friend.id,
      paneId: null,
      noteType: 'text',
      textContent: 'Don’t forget coffee!',
      drawingOps: [],
      previewAssetId: null,
      previewUrl: null,
      colorTheme: 'cream',
      deliveryMode: 'widget',
      deliveryStatus: 'delivered',
      isRead: false,
      readAt: null,
      expiresAt: null,
      createdAt: '2026-12-01T00:00:00Z',
      sender: me,
      recipient: friend,
    });

    render(<StickyNotesView userId="u-alice" />);

    const recipientSelect = await screen.findByLabelText('To Friend');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/i })).toBeInTheDocument();
    });

    fireEvent.change(recipientSelect, { target: { value: 'u-bob' } });
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'Don’t forget coffee!' },
    });
    fireEvent.change(screen.getByLabelText('Presentation Mode'), {
      target: { value: 'widget' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Send Sticky Note/i }));

    await waitFor(() => {
      expect(api.createStickyNote).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientId: 'u-bob',
          textContent: 'Don’t forget coffee!',
          deliveryMode: 'widget',
        }),
      );
    });
  });

  it('allows sender to edit an existing sent Sticky Note', async () => {
    const friend = {
      id: 'u-bob',
      username: 'bob',
      displayName: 'Bob',
      bio: '',
      statusText: '',
      avatarAssetId: null,
      avatarUrl: null,
    };
    const me = {
      id: 'u-alice',
      username: 'alice',
      displayName: 'Alice',
      bio: '',
      statusText: '',
      avatarAssetId: null,
      avatarUrl: null,
    };
    const sentNote = {
      id: 'sn-edit-1',
      senderId: me.id,
      recipientId: friend.id,
      paneId: null,
      noteType: 'text' as const,
      textContent: 'Original note',
      drawingOps: [],
      previewAssetId: null,
      previewUrl: null,
      colorTheme: 'cream' as const,
      deliveryMode: 'board' as const,
      deliveryStatus: 'delivered' as const,
      isRead: false,
      readAt: null,
      expiresAt: null,
      createdAt: '2026-12-05T10:00:00Z',
      sender: me,
      recipient: friend,
    };

    vi.mocked(api.getFriendsOverview).mockResolvedValue({
      friends: [{ friendshipId: 'f-1', since: '2026-12-01T00:00:00Z', user: friend }],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });
    vi.mocked(api.listStickyNotes).mockResolvedValue({ inbox: [], sent: [sentNote] });
    vi.mocked(api.updateStickyNote).mockResolvedValue({
      ...sentNote,
      textContent: 'Updated note text!',
    });

    render(<StickyNotesView userId="u-alice" />);

    fireEvent.click(await screen.findByRole('button', { name: /Sent \(1\)/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit sticky note' }));

    const msgInput = screen.getByLabelText('Message');
    expect(msgInput).toHaveValue('Original note');
    fireEvent.change(msgInput, { target: { value: 'Updated note text!' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Sticky Note/i }));

    await waitFor(() => {
      expect(api.updateStickyNote).toHaveBeenCalledWith(
        'sn-edit-1',
        expect.objectContaining({
          textContent: 'Updated note text!',
        }),
      );
    });
    expect(await screen.findByText('Updated note text!')).toBeInTheDocument();
  });
});
