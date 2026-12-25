import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCheck,
  Clock,
  Eraser,
  Flag,
  Pencil,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DeliveryMode,
  FriendRecord,
  StickyColorTheme,
  StickyNoteRecord,
  StrokeObject,
} from '@pane/shared';
import { api } from '../../lib/api.js';
import { clearLatestOverlayNote, isTauriRuntime } from '../../lib/platform.js';
import { realtimeClient } from '../../lib/realtime.js';

function countActiveUnreadNotes(notes: StickyNoteRecord[]): number {
  const nowMs = Date.now();
  return notes.filter((n) => {
    if (n.isRead) return false;
    if (!n.expiresAt) return true;
    const expMs = Date.parse(n.expiresAt);
    return !Number.isFinite(expMs) || expMs > nowMs;
  }).length;
}

interface StickyNotesViewProps {
  userId: string;
  onUnreadChange?: (count: number) => void;
}

const THEMES: Array<{ id: StickyColorTheme; label: string; bg: string }> = [
  { id: 'cream', label: 'Cream', bg: '#fff9e6' },
  { id: 'sky', label: 'Sky', bg: '#e8f4ff' },
  { id: 'rose', label: 'Rose', bg: '#ffeef2' },
  { id: 'mint', label: 'Mint', bg: '#e9faef' },
  { id: 'lavender', label: 'Lavender', bg: '#f4eeff' },
  { id: 'charcoal', label: 'Ink', bg: '#1d1f24' },
];

const DELIVERY_MODES: Array<{ id: DeliveryMode; label: string }> = [
  { id: 'board', label: 'In-App Board' },
  { id: 'widget', label: 'Home Widget' },
  { id: 'notification', label: 'Notification Preview' },
  { id: 'lockscreen', label: 'Lock Screen' },
];

const QUICK_EMOJIS = ['✨', '❤️', '☕', '☀️', '🫶', '🎉', '📌', '😊'];

function StickyDoodlePreview({
  strokes,
  dark,
}: {
  strokes: StrokeObject[];
  dark: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = 240;
    const h = 150;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      if (s.points.length === 0) continue;
      ctx.strokeStyle = dark && s.color === '#141517' ? '#f5f5f7' : s.color;
      ctx.lineWidth = Math.max(2, s.size * w);
      ctx.beginPath();
      const first = s.points[0]!;
      ctx.moveTo(first.x * w, first.y * h);
      for (let i = 1; i < s.points.length; i += 1) {
        ctx.lineTo(s.points[i]!.x * w, s.points[i]!.y * h);
      }
      if (s.points.length === 1) {
        ctx.lineTo(first.x * w + 0.5, first.y * h + 0.5);
      }
      ctx.stroke();
    }
  }, [strokes, dark]);

  return (
    <div
      style={{
        borderRadius: 12,
        overflow: 'hidden',
        background: dark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.55)',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: 110, display: 'block' }}
      />
    </div>
  );
}

export function StickyNotesView({
  userId,
  onUnreadChange,
}: StickyNotesViewProps) {
  const [tab, setTab] = useState<'inbox' | 'sent'>('inbox');
  const [inbox, setInbox] = useState<StickyNoteRecord[]>([]);
  const [sent, setSent] = useState<StickyNoteRecord[]>([]);
  const [friends, setFriends] = useState<FriendRecord[]>([]);
  const [recipientId, setRecipientId] = useState('');
  const [textContent, setTextContent] = useState('');
  const [colorTheme, setColorTheme] = useState<StickyColorTheme>('cream');
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>('board');
  const [expiresInHours, setExpiresInHours] = useState<string>('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [strokes, setStrokes] = useState<StrokeObject[]>([]);
  const [penColor, setPenColor] = useState('#141517');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const doodleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStrokeRef = useRef<StrokeObject | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [notesData, friendsData] = await Promise.all([
        api.listStickyNotes(),
        api.getFriendsOverview(),
      ]);
      setInbox(notesData.inbox);
      setSent(notesData.sent);
      setFriends(friendsData.friends);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to load sticky notes',
      });
    }
  }, []);

  useEffect(() => {
    onUnreadChange?.(countActiveUnreadNotes(inbox));
  }, [inbox, onUnreadChange]);

  useEffect(() => {
    void loadAll();
    const unsubMsg = realtimeClient.onMessage((msg) => {
      if (msg.type === 'sticky_note_received') {
        setInbox((prev) => {
          if (prev.some((n) => n.id === msg.note.id)) return prev;
          return [msg.note, ...prev];
        });
      } else if (msg.type === 'sticky_note_updated') {
        setInbox((prev) =>
          prev.map((n) => (n.id === msg.note.id ? msg.note : n)),
        );
        setSent((prev) =>
          prev.map((n) => (n.id === msg.note.id ? msg.note : n)),
        );
      } else if (msg.type === 'sticky_note_deleted') {
        setInbox((prev) => prev.filter((n) => n.id !== msg.noteId));
        setSent((prev) => prev.filter((n) => n.id !== msg.noteId));
        setEditingNoteId((curr) => (curr === msg.noteId ? null : curr));
      } else if (msg.type === 'sticky_note_read') {
        setInbox((prev) =>
          prev.map((n) =>
            n.id === msg.noteId
              ? { ...n, isRead: true, readAt: msg.readAt, deliveryStatus: 'read' as const }
              : n,
          ),
        );
        setSent((prev) =>
          prev.map((n) =>
            n.id === msg.noteId
              ? { ...n, isRead: true, readAt: msg.readAt, deliveryStatus: 'read' as const }
              : n,
          ),
        );
      }
    });
    // Event-driven catch-up when reconnecting from offline mode (zero polling)
    const unsubStatus = realtimeClient.onStatusChange((status) => {
      if (status === 'connected') {
        void loadAll();
      }
    });
    let cancelled = false;
    let unlistenOverlay: (() => void) | undefined;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          if (cancelled) return;
          const fn = await listen('pane:sticky-notes-changed', () => {
            void loadAll();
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
      unsubMsg();
      unsubStatus();
      unlistenOverlay?.();
    };
  }, [loadAll, onUnreadChange]);

  // Repaint mini doodle pad
  const paintPad = useCallback(
    (extraStroke: StrokeObject | null = null) => {
      const canvas = doodleCanvasRef.current;
      if (!canvas) return;
      const w = 300;
      const h = 210;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const list = extraStroke ? [...strokes, extraStroke] : strokes;
      for (const s of list) {
        if (s.points.length === 0) continue;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = Math.max(2, s.size * w);
        ctx.beginPath();
        const first = s.points[0]!;
        ctx.moveTo(first.x * w, first.y * h);
        for (let i = 1; i < s.points.length; i += 1) {
          ctx.lineTo(s.points[i]!.x * w, s.points[i]!.y * h);
        }
        if (s.points.length === 1) {
          ctx.lineTo(first.x * w + 0.5, first.y * h + 0.5);
        }
        ctx.stroke();
      }
    },
    [strokes],
  );

  useEffect(() => {
    paintPad(null);
  }, [paintPad]);

  function onPadDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    const stroke: StrokeObject = {
      id: `sn-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      type: 'stroke',
      authorId: userId,
      brush: 'pen',
      color: colorTheme === 'charcoal' && penColor === '#141517' ? '#ffffff' : penColor,
      size: 0.014,
      opacity: 1,
      points: [{ x: nx, y: ny }],
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    activeStrokeRef.current = stroke;
    paintPad(stroke);
  }

  function onPadMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const active = activeStrokeRef.current;
    if (!active) return;
    if (active.points.length >= 1950) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const last = active.points[active.points.length - 1];
    if (last && Math.hypot(nx - last.x, ny - last.y) < 0.008) {
      return;
    }
    const next: StrokeObject = {
      ...active,
      points: [...active.points, { x: nx, y: ny }],
    };
    activeStrokeRef.current = next;
    paintPad(next);
  }

  function onPadUp() {
    const active = activeStrokeRef.current;
    activeStrokeRef.current = null;
    if (active) {
      setStrokes((prev) => [...prev.slice(-29), active]);
    }
  }

  function startEditingNote(note: StickyNoteRecord) {
    setEditingNoteId(note.id);
    setRecipientId(note.recipientId);
    setTextContent(note.textContent);
    setStrokes(note.drawingOps);
    setColorTheme(note.colorTheme);
    setDeliveryMode(note.deliveryMode);
    setFeedback(null);
  }

  function cancelEditingNote() {
    setEditingNoteId(null);
    setTextContent('');
    setStrokes([]);
  }

  async function handleSendNote(e: React.FormEvent) {
    e.preventDefault();
    if (!editingNoteId && !recipientId) {
      setFeedback({ kind: 'error', text: 'Select a friend first.' });
      return;
    }
    if (!textContent.trim() && strokes.length === 0) {
      setFeedback({ kind: 'error', text: 'Write a message or sketch a doodle first.' });
      return;
    }

    setSending(true);
    setFeedback(null);
    try {
      if (editingNoteId) {
        const updated = await api.updateStickyNote(editingNoteId, {
          textContent: textContent.trim(),
          drawingOps: strokes,
          colorTheme,
          deliveryMode,
        });
        setSent((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
        setEditingNoteId(null);
        setTextContent('');
        setStrokes([]);
        setFeedback({
          kind: 'success',
          text: 'Sticky note updated and synced.',
        });
        return;
      }

      const parsedHours = expiresInHours ? Number.parseInt(expiresInHours, 10) : null;
      const note = await api.createStickyNote({
        recipientId,
        noteType: strokes.length > 0 && textContent.trim() ? 'mixed' : strokes.length > 0 ? 'drawing' : 'text',
        textContent: textContent.trim(),
        drawingOps: strokes,
        colorTheme,
        deliveryMode,
        ...(parsedHours && parsedHours > 0 ? { expiresInHours: parsedHours } : {}),
      });
      setSent((prev) => [note, ...prev]);
      setTextContent('');
      setStrokes([]);
      setFeedback({
        kind: 'success',
        text:
          note.deliveryStatus === 'delivered'
            ? 'Sticky note delivered live!'
            : 'Sticky note queued — will deliver as soon as your friend connects.',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Could not send sticky note',
      });
    } finally {
      setSending(false);
    }
  }

  async function handleMarkRead(noteId: string) {
    try {
      const updated = await api.markStickyNoteRead(noteId);
      setInbox((prev) => prev.map((n) => (n.id === noteId ? updated : n)));
      if (isTauriRuntime()) {
        void clearLatestOverlayNote();
        void import('@tauri-apps/api/event')
          .then(({ emit }) => emit('pane:sticky-notes-changed', { noteId }))
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to mark note as read.',
      });
    }
  }

  async function handleDelete(noteId: string) {
    try {
      await api.deleteStickyNote(noteId);
      setInbox((prev) => prev.filter((n) => n.id !== noteId));
      setSent((prev) => prev.filter((n) => n.id !== noteId));
      if (isTauriRuntime()) {
        void clearLatestOverlayNote();
        void import('@tauri-apps/api/event')
          .then(({ emit }) => emit('pane:sticky-notes-changed', { noteId }))
          .catch(() => {});
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete sticky note.',
      });
    }
  }

  async function handleReportNote(note: StickyNoteRecord) {
    setFeedback(null);
    try {
      await api.createReport({
        reportedUserId: note.sender.id,
        targetType: 'sticky_note',
        targetId: note.id,
        reason: 'inappropriate_content',
        details: 'Reported directly from Sticky Notes inbox.',
      });
      setFeedback({
        kind: 'success',
        text: `Sticky note from ${note.sender.displayName} was reported. You can also block this user in Friends.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to submit report.',
      });
    }
  }

  const activeNotes = tab === 'inbox' ? inbox : sent;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {feedback && (
        <div
          className={`pane-alert ${
            feedback.kind === 'success' ? 'pane-alert--success' : 'pane-alert--error'
          }`}
          role="status"
        >
          {feedback.text}
        </div>
      )}

      <div className="sticky-layout">
        {/* Left: Sticky Note Composer */}
        <form className="pane-card social-card" onSubmit={handleSendNote}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <h3>{editingNoteId ? 'Edit Sticky Note' : 'Send a Sticky Note'}</h3>
            {editingNoteId && (
              <button
                type="button"
                className="pane-button pane-button--ghost"
                style={{ height: 28, padding: '0 10px', fontSize: 12 }}
                onClick={cancelEditingNote}
              >
                <X size={13} /> Cancel
              </button>
            )}
          </div>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)' }}>
            Leave a note or quick doodle on a friend’s screen without changing their wallpaper.
          </p>

          <div className="pane-field">
            <label htmlFor="sticky-recipient">To Friend</label>
            <select
              id="sticky-recipient"
              className="pane-input"
              value={recipientId}
              disabled={Boolean(editingNoteId)}
              onChange={(e) => setRecipientId(e.target.value)}
              required={!editingNoteId}
            >
              <option value="">Select accepted friend…</option>
              {friends.map((f) => (
                <option key={f.user.id} value={f.user.id}>
                  {f.user.displayName} (@{f.user.username})
                </option>
              ))}
            </select>
          </div>

          <div className="pane-field">
            <label htmlFor="sticky-text">Message</label>
            <textarea
              id="sticky-text"
              className="pane-textarea"
              placeholder="Thinking of you! Grab coffee later?"
              value={textContent}
              onChange={(e) => setTextContent(e.target.value)}
              maxLength={280}
              style={{ minHeight: 68 }}
            />
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
              {QUICK_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  className="emoji-btn"
                  style={{ width: 32, height: 30, fontSize: 15 }}
                  onClick={() => setTextContent((prev) => `${prev}${em}`)}
                >
                  {em}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 6,
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)' }}>
                Handwritten Doodle (optional)
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {['#141517', '#007aff', '#ff2d55', '#34c759'].map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`Doodle pen ${c}`}
                    onClick={() => setPenColor(c)}
                    style={{
                      width: 16,
                      height: 16,
                      borderRadius: '50%',
                      background: c,
                      border: penColor === c ? '2px solid #0071e3' : '1px solid rgba(0,0,0,0.2)',
                      cursor: 'pointer',
                    }}
                  />
                ))}
                <button
                  type="button"
                  className="studio-icon-btn"
                  style={{ height: 26, minWidth: 26, padding: '0 6px', fontSize: 11 }}
                  onClick={() => setStrokes([])}
                >
                  <Eraser size={12} /> Clear
                </button>
              </div>
            </div>
            <div
              className={`sticky-doodle-box sticky-theme--${colorTheme}`}
            >
              <canvas
                ref={doodleCanvasRef}
                aria-label="Sticky note doodle canvas"
                onPointerDown={onPadDown}
                onPointerMove={onPadMove}
                onPointerUp={onPadUp}
                onPointerCancel={onPadUp}
              />
            </div>
          </div>

          <div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
              Paper Theme
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {THEMES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="swatch-btn"
                  title={t.label}
                  aria-label={`Theme ${t.label}`}
                  aria-pressed={colorTheme === t.id}
                  style={{ background: t.bg }}
                  onClick={() => setColorTheme(t.id)}
                />
              ))}
            </div>
          </div>

          <div className="pane-field">
            <label htmlFor="sticky-delivery">Presentation Mode</label>
            <select
              id="sticky-delivery"
              className="pane-input"
              value={deliveryMode}
              onChange={(e) => setDeliveryMode(e.target.value as DeliveryMode)}
            >
              {DELIVERY_MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {!editingNoteId && (
            <div className="pane-field">
              <label htmlFor="sticky-expiry">Auto-Expire</label>
              <select
                id="sticky-expiry"
                className="pane-input"
                value={expiresInHours}
                onChange={(e) => setExpiresInHours(e.target.value)}
              >
                <option value="">Keep until deleted</option>
                <option value="24">24 hours</option>
                <option value="168">7 days</option>
              </select>
            </div>
          )}

          <button
            type="submit"
            className="pane-button pane-button--primary"
            disabled={sending || (!editingNoteId && friends.length === 0)}
          >
            <Send size={15} />{' '}
            {sending
              ? editingNoteId
                ? 'Updating…'
                : 'Sending…'
              : editingNoteId
                ? 'Update Sticky Note'
                : 'Send Sticky Note'}
          </button>
        </form>

        {/* Right: Sticky Notes Board */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="auth-segmented" style={{ maxWidth: 280, marginBottom: 0 }}>
            <button
              type="button"
              aria-selected={tab === 'inbox'}
              onClick={() => setTab('inbox')}
            >
              Inbox ({inbox.length})
            </button>
            <button
              type="button"
              aria-selected={tab === 'sent'}
              onClick={() => setTab('sent')}
            >
              Sent ({sent.length})
            </button>
          </div>

          {activeNotes.length === 0 ? (
            <section className="pane-card canvas-stage-placeholder" style={{ minHeight: 280 }}>
              <h3 style={{ fontSize: 18 }}>
                {tab === 'inbox' ? 'Your Sticky Board is Clear' : 'No Sent Notes Yet'}
              </h3>
              <p>
                {tab === 'inbox'
                  ? 'Notes and handwritten doodles from friends will appear here in real time.'
                  : 'Send a handwritten note or reminder to any accepted friend.'}
              </p>
            </section>
          ) : (
            <div className="sticky-board-grid">
              {activeNotes.map((note) => (
                <article
                  key={note.id}
                  className={`sticky-note-card sticky-theme--${note.colorTheme}`}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <div style={{ fontSize: 12, fontWeight: 600 }}>
                      {tab === 'inbox'
                        ? `From ${note.sender.displayName}`
                        : `To ${note.recipient.displayName}`}
                    </div>
                    <span
                      style={{
                        fontSize: 11,
                        opacity: 0.72,
                        textTransform: 'capitalize',
                      }}
                    >
                      {note.deliveryMode}
                    </span>
                  </div>

                  {note.drawingOps.length > 0 && (
                    <StickyDoodlePreview
                      strokes={note.drawingOps}
                      dark={note.colorTheme === 'charcoal'}
                    />
                  )}

                  {note.textContent && (
                    <p
                      style={{
                        margin: 0,
                        fontSize: 15,
                        lineHeight: 1.45,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                      }}
                    >
                      {note.textContent}
                    </p>
                  )}

                  <div
                    style={{
                      marginTop: 'auto',
                      paddingTop: 8,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      opacity: 0.75,
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {note.deliveryStatus === 'read' ? (
                        <>
                          <CheckCheck size={13} /> Read
                        </>
                      ) : note.deliveryStatus === 'delivered' ? (
                        <>
                          <Check size={13} /> Delivered
                        </>
                      ) : (
                        <>
                          <Clock size={13} /> Queued
                        </>
                      )}
                    </span>

                    <div style={{ display: 'flex', gap: 6 }}>
                      {tab === 'inbox' && !note.isRead && (
                        <button
                          type="button"
                          className="pane-button pane-button--secondary"
                          style={{ height: 26, padding: '0 10px', fontSize: 11 }}
                          onClick={() => void handleMarkRead(note.id)}
                        >
                          Mark Read
                        </button>
                      )}
                      {tab === 'sent' && (
                        <button
                          type="button"
                          className="studio-icon-btn"
                          style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
                          aria-label="Edit sticky note"
                          title="Edit sticky note"
                          onClick={() => startEditingNote(note)}
                        >
                          <Pencil size={13} />
                        </button>
                      )}
                      {tab === 'inbox' && (
                        <button
                          type="button"
                          className="studio-icon-btn"
                          style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
                          aria-label="Report sticky note"
                          title="Report inappropriate sticky note"
                          onClick={() => void handleReportNote(note)}
                        >
                          <Flag size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="studio-icon-btn"
                        style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
                        aria-label="Delete sticky note"
                        onClick={() => void handleDelete(note.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
