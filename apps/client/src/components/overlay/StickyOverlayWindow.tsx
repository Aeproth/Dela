import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Pin,
  PinOff,
  X,
} from 'lucide-react';
import type { StickyNoteRecord, StrokeObject } from '@dela/shared';
import {
  api,
  initializeAuthTokenStore,
  syncConfiguredServerUrlWithNative,
} from '../../lib/api.js';
import {
  clearLatestOverlayNote,
  getLatestOverlayNote,
  getNativeConfig,
  hideStickyOverlay,
  isTauriRuntime,
  openMainToDela,
  updateNativeConfig,
} from '../../lib/platform.js';

function OverlayDoodleCanvas({
  strokes,
  dark,
}: {
  strokes: StrokeObject[];
  dark: boolean;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const w = 260;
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
      if (s.points.length === 1) {
        ctx.lineTo(first.x * w + 0.5, first.y * h + 0.5);
      } else {
        for (let i = 1; i < s.points.length; i += 1) {
          ctx.lineTo(s.points[i]!.x * w, s.points[i]!.y * h);
        }
      }
      ctx.stroke();
    }
  }, [strokes, dark]);

  return (
    <div
      style={{
        borderRadius: 14,
        overflow: 'hidden',
        background: dark ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.55)',
      }}
    >
      <canvas ref={ref} style={{ width: '100%', height: 120, display: 'block' }} />
    </div>
  );
}

/**
 * Native frameless floating Sticky Note overlay window rendered inside
 * the dedicated Tauri "sticky-overlay" window (`index.html?window=sticky-overlay`).
 */
export function StickyOverlayWindow() {
  const [notes, setNotes] = useState<StickyNoteRecord[]>([]);
  const [index, setIndex] = useState(0);
  const [pinned, setPinned] = useState(true);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadNotes = useCallback(async () => {
    const latest = await getLatestOverlayNote().catch(() => null);
    const nowMs = Date.now();
    const isFresh = (n: StickyNoteRecord) =>
      !n.expiresAt || Date.parse(n.expiresAt) > nowMs;
    let inbox: StickyNoteRecord[] = [];
    let serverReachable = false;
    try {
      const data = await api.listStickyNotes();
      serverReachable = true;
      inbox = data.inbox.filter((n) => !n.isRead && isFresh(n));
      if (latest) {
        const serverCopy = data.inbox.find((n) => n.id === latest.id);
        // If server is authoritative and the cached note was already marked read, expired, or deleted,
        // clear the stale native cache so it NEVER resurrects in the floating overlay.
        if (!serverCopy || serverCopy.isRead || !isFresh(serverCopy)) {
          void clearLatestOverlayNote().catch(() => {});
        }
      }
    } catch {
      // Offline or not signed in yet — fall back to unread fresh cached note if available
    }

    if (
      !serverReachable &&
      latest &&
      !latest.isRead &&
      isFresh(latest) &&
      !inbox.some((n) => n.id === latest.id)
    ) {
      inbox = [latest, ...inbox];
    }
    setNotes(inbox);
    setIndex(0);
    setActionError(null);
  }, []);

  useEffect(() => {
    document.body.style.background = 'transparent';
    // W-06 / FE-08: Initialize server URL & OS secure token store in this separate WebView
    // BEFORE calling authenticated APIs so token refresh never throws "uninitialized".
    void (async () => {
      await syncConfiguredServerUrlWithNative().catch(() => {});
      await initializeAuthTokenStore().catch(() => {});
      await loadNotes();
    })();
    void getNativeConfig()
      .then((c) => setPinned(c.stickyOverlayAlwaysOnTop))
      .catch(() => {});

    const handleRefresh = () => {
      if (document.visibilityState === 'visible') {
        void loadNotes();
      }
    };
    window.addEventListener('focus', handleRefresh);
    document.addEventListener('visibilitychange', handleRefresh);

    let unlistenNote: (() => void) | undefined;
    let unlistenChanged: (() => void) | undefined;
    let unlistenReset: (() => void) | undefined;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event').then(async ({ listen }) => {
        unlistenNote = await listen<string>('dela:sticky-overlay-note', (ev) => {
          try {
            const incoming = JSON.parse(ev.payload) as StickyNoteRecord;
            setNotes((prev) => [
              incoming,
              ...prev.filter((n) => n.id !== incoming.id),
            ]);
            setIndex(0);
            setActionError(null);
          } catch {
            void loadNotes();
          }
        });
        unlistenChanged = await listen('dela:sticky-notes-changed', () => {
          void loadNotes();
        });
        unlistenReset = await listen('dela:sticky-overlay-reset', () => {
          setNotes([]);
          setIndex(0);
          setActionError(null);
        });
      });
    }

    return () => {
      window.removeEventListener('focus', handleRefresh);
      document.removeEventListener('visibilitychange', handleRefresh);
      unlistenNote?.();
      unlistenChanged?.();
      unlistenReset?.();
    };
  }, [loadNotes]);

  const current = notes[index] ?? null;

  async function handleTogglePin() {
    const nextPinned = !pinned;
    setPinned(nextPinned);
    try {
      const cfg = await getNativeConfig();
      await updateNativeConfig({
        ...cfg,
        stickyOverlayAlwaysOnTop: nextPinned,
      });
    } catch {
      // ignore
    }
  }

  async function handleMarkRead() {
    if (!current) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.markStickyNoteRead(current.id);
      await clearLatestOverlayNote();
      if (isTauriRuntime()) {
        void import('@tauri-apps/api/event')
          .then(({ emit }) => emit('dela:sticky-notes-changed', { noteId: current.id }))
          .catch(() => {});
      }
      const remaining = notes.filter((n) => n.id !== current.id);
      setNotes(remaining);
      setIndex(0);
      if (remaining.length === 0) {
        await hideStickyOverlay();
      }
    } catch (err) {
      setActionError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not mark note as read. Try again when connected.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenDela() {
    await openMainToDela(current?.delaId ?? null);
  }

  const themeClass = current
    ? `sticky-theme--${current.colorTheme}`
    : 'sticky-theme--cream';

  return (
    <div
      style={{
        height: '100vh',
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        className={`sticky-note-card ${themeClass}`}
        style={{
          flex: 1,
          borderRadius: 24,
          boxShadow: '0 16px 40px rgba(0, 0, 0, 0.24)',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {/* Draggable Frameless Title Bar */}
        <div
          data-tauri-drag-region
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            cursor: 'grab',
            userSelect: 'none',
            paddingBottom: 6,
            borderBottom: '1px solid rgba(128,128,128,0.18)',
          }}
        >
          <div data-tauri-drag-region style={{ fontSize: 12, fontWeight: 700 }}>
            {current ? `From ${current.sender.displayName}` : 'Dela Sticky Note'}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {notes.length > 1 && (
              <>
                <button
                  type="button"
                  className="studio-icon-btn"
                  style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
                  aria-label="Previous note"
                  onClick={() =>
                    setIndex((i) => (i - 1 + notes.length) % notes.length)
                  }
                >
                  <ChevronLeft size={14} />
                </button>
                <span style={{ fontSize: 11, opacity: 0.7 }}>
                  {index + 1}/{notes.length}
                </span>
                <button
                  type="button"
                  className="studio-icon-btn"
                  style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
                  aria-label="Next note"
                  onClick={() => setIndex((i) => (i + 1) % notes.length)}
                >
                  <ChevronRight size={14} />
                </button>
              </>
            )}

            <button
              type="button"
              className="studio-icon-btn"
              style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
              title={pinned ? 'Unpin from top' : 'Pin always on top'}
              aria-label="Toggle always on top"
              onClick={() => void handleTogglePin()}
            >
              {pinned ? <Pin size={13} /> : <PinOff size={13} />}
            </button>

            <button
              type="button"
              className="studio-icon-btn"
              style={{ height: 26, width: 26, minWidth: 26, padding: 0 }}
              title="Dismiss overlay"
              aria-label="Dismiss sticky note"
              onClick={() => {
                void clearLatestOverlayNote();
                void hideStickyOverlay();
              }}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Body */}
        {current ? (
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto' }}>
            {current.drawingOps.length > 0 && (
              <OverlayDoodleCanvas
                strokes={current.drawingOps}
                dark={current.colorTheme === 'charcoal'}
              />
            )}
            {current.textContent && (
              <p
                style={{
                  margin: 0,
                  fontSize: 16,
                  lineHeight: 1.45,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {current.textContent}
              </p>
            )}
          </div>
        ) : (
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              textAlign: 'center',
              fontSize: 13,
              opacity: 0.72,
            }}
          >
            No unread sticky notes right now. Notes from friends appear here automatically.
          </div>
        )}

        {/* Error Banner */}
        {actionError && (
          <div
            role="alert"
            style={{
              fontSize: 12,
              color: '#dc2626',
              background: 'rgba(220, 38, 38, 0.1)',
              borderRadius: 10,
              padding: '6px 10px',
            }}
          >
            {actionError}
          </div>
        )}

        {/* Quick Actions */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingTop: 8,
            borderTop: '1px solid rgba(128,128,128,0.18)',
          }}
        >
          <button
            type="button"
            className="dela-button dela-button--secondary"
            style={{ height: 32, padding: '0 12px', fontSize: 12 }}
            onClick={() => void handleOpenDela()}
          >
            <ExternalLink size={13} /> {current?.delaId ? 'Open Dela' : 'Open App'}
          </button>

          {current && !current.isRead && (
            <button
              type="button"
              className="dela-button dela-button--primary"
              style={{ height: 32, padding: '0 12px', fontSize: 12 }}
              disabled={busy}
              onClick={() => void handleMarkRead()}
            >
              <Check size={13} /> Mark Read
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
