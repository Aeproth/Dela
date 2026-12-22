import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileView } from '../components/views/ProfileView.js';
import { StickyNotesView } from '../components/views/StickyNotesView.js';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth-context.js';

vi.mock('../lib/api.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js');
  return {
    ...actual,
    getApiBaseUrl: vi.fn(() => 'https://pane.example.com'),
    api: {
      listSessions: vi.fn(),
      listPanes: vi.fn(),
      listTrustGrants: vi.fn(),
      getFriendsOverview: vi.fn(),
      listDevices: vi.fn(),
      listStickyNotes: vi.fn(),
      createReport: vi.fn(),
      markStickyNoteRead: vi.fn(),
      deleteStickyNote: vi.fn(),
      createStickyNote: vi.fn(),
    },
  };
});

vi.mock('../lib/auth-context.js', () => ({
  useAuth: vi.fn(),
}));

vi.mock('../components/views/TrustedDevicesSection.js', () => ({
  TrustedDevicesSection: () => <div data-testid="trusted-devices-stub" />,
}));

describe('F-09 GDPR Account Deletion & UGC Reporting UI', () => {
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

  it('exposes Privacy/Terms links and confirms password + DELETE before calling deleteAccount', async () => {
    const deleteAccountMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useAuth).mockReturnValue({
      user: {
        id: 'u-alice',
        email: 'alice@example.com',
        username: 'alice',
        displayName: 'Alice',
        bio: '',
        statusText: '',
        avatarAssetId: null,
        avatarUrl: null,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
      loading: false,
      securityNotice: null,
      vaultUnavailable: false,
      retrySessionRestore: vi.fn(),
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      deleteAccount: deleteAccountMock,
      updateProfile: vi.fn(),
      uploadAvatar: vi.fn(),
    });
    vi.mocked(api.listSessions).mockResolvedValue([]);
    vi.mocked(api.listPanes).mockResolvedValue([]);

    render(<ProfileView capabilities={null} />);

    const privacyLink = screen.getByRole('link', { name: 'Privacy Policy' });
    const termsLink = screen.getByRole('link', { name: 'Terms of Service' });
    expect(privacyLink).toHaveAttribute('href', 'https://pane.example.com/privacy');
    expect(termsLink).toHaveAttribute('href', 'https://pane.example.com/terms');

    // Section 5 & DEL 5.3: Simplified "My Wallpaper" card is at the very top above Theme & Profile,
    // and switching between Dark and Neon Pink applies & persists immediately.
    const wallHeading = screen.getByRole('heading', { name: /^My Wallpaper$/i });
    const themeHeading = screen.getByRole('heading', { name: /^Theme$/i });
    const profileHeading = screen.getByRole('heading', { name: /^Profile$/i });
    expect(
      wallHeading.compareDocumentPosition(themeHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      themeHeading.compareDocumentPosition(profileHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const auroraBtn = screen.getByRole('button', { name: /Aurora/i });
    const darkBtn = screen.getByRole('button', { name: /Dark/i });
    const neonBtn = screen.getByRole('button', { name: /Neon Pink/i });
    expect(auroraBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(neonBtn);
    expect(neonBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.getAttribute('data-theme')).toBe('neon-pink');
    expect(window.localStorage.getItem('pane.theme')).toBe('neon-pink');
    fireEvent.click(darkBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: /Delete Account/i }));

    const submitBtn = screen.getByRole('button', { name: /Permanently Delete My Account/i });
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Current Password'), {
      target: { value: 'StrongPass123!' },
    });
    fireEvent.change(screen.getByLabelText('Type DELETE to confirm'), {
      target: { value: 'delete' },
    });
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Type DELETE to confirm'), {
      target: { value: 'DELETE' },
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(deleteAccountMock).toHaveBeenCalledWith('StrongPass123!');
    });
  });

  it('allows reporting an inappropriate incoming sticky note (UGC moderation)', async () => {
    const sender = {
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
      friends: [{ friendshipId: 'f-1', since: '2026-12-01T00:00:00Z', user: sender }],
      incomingRequests: [],
      outgoingRequests: [],
      blocked: [],
    });
    vi.mocked(api.listStickyNotes).mockResolvedValue({
      inbox: [
        {
          id: 'sn-bad-1',
          senderId: sender.id,
          recipientId: me.id,
          paneId: null,
          noteType: 'text',
          textContent: 'Unwanted spam note',
          drawingOps: [],
          previewAssetId: null,
          previewUrl: null,
          colorTheme: 'cream',
          deliveryMode: 'widget',
          deliveryStatus: 'delivered',
          isRead: false,
          readAt: null,
          expiresAt: null,
          createdAt: '2026-12-05T10:00:00Z',
          sender,
          recipient: me,
        },
      ],
      sent: [],
    });
    vi.mocked(api.createReport).mockResolvedValue(undefined);

    render(<StickyNotesView userId="u-alice" />);

    const reportBtn = await screen.findByRole('button', { name: 'Report sticky note' });
    fireEvent.click(reportBtn);

    await waitFor(() => {
      expect(api.createReport).toHaveBeenCalledWith({
        reportedUserId: 'u-bob',
        targetType: 'sticky_note',
        targetId: 'sn-bad-1',
        reason: 'inappropriate_content',
        details: 'Reported directly from Sticky Notes inbox.',
      });
    });
  });
});
