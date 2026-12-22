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
import type { StickyNoteRecord, StrokeObject } from '@pane/shared';
import { api } from '../../lib/api.js';
import {
  getLatestOverlayNote,
  getNativeConfig,
  hideStickyOverlay,
  isTauriRuntime,
  openMainToPane,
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
      for (let i = 1; i < s.points.length; i += 1) {
        ctx.lineTo(s.points[i]!.x * w, s.points[i]!.y * h);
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

  const loadNotes = useCallback(async () => {
    const latest = await getLatestOverlayNote().catch(() => null);
    let inbox: StickyNoteRecord[] = [];
    try {
      const data = await api.listStickyNotes();
      inbox = data.inbox.filter((n) => !n.isRead);
      if (inbox.length === 0) {
        inbox = data.inbox.slice(0, 5);
      }
    } catch {
      // May not be signed in yet
    }

    if (latest && !inbox.some((n) => n.id === latest.id)) {
      inbox = [latest, ...inbox];
    }
    setNotes(inbox);
    setIndex(0);
  }, []);

  useEffect(() => {
    document.body.style.background = 'transparent';
    void loadNotes();
    void getNativeConfig()
      .then((c) => setPinned(c.stickyOverlayAlwaysOnTop))
      .catch(() => {});

    let unlisten: (() => void) | undefined;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/event').then(async ({ listen }) => {
        unlisten = await listen<string>('pane:sticky-overlay-note', (ev) => {
          try {
            const incoming = JSON.parse(ev.payload) as StickyNoteRecord;
            setNotes((prev) => [
              incoming,
              ...prev.filter((n) => n.id !== incoming.id),
            ]);
            setIndex(0);
          } catch {
            void loadNotes();
          }
        });
      });
    }

    return () => {
      unlisten?.();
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
    try {
      await api.markStickyNoteRead(current.id);
      const remaining = notes.filter((n) => n.id !== current.id);
      setNotes(remaining);
      setIndex(0);
      if (remaining.length === 0) {
        await hideStickyOverlay();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenPane() {
    await openMainToPane(current?.paneId ?? null);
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
            {current ? `From ${current.sender.displayName}` : 'Pane Sticky Note'}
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
              onClick={() => void hideStickyOverlay()}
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
            className="pane-button pane-button--secondary"
            style={{ height: 32, padding: '0 12px', fontSize: 12 }}
            onClick={() => void handleOpenPane()}
          >
            <ExternalLink size={13} /> {current?.paneId ? 'Open Pane' : 'Open App'}
          </button>

          {current && !current.isRead && (
            <button
              type="button"
              className="pane-button pane-button--primary"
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
