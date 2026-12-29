import React, { useEffect, useRef, useState } from 'react';
import { Check, Eraser, Undo2, X } from 'lucide-react';
import {
  STICKY_THEME_PALETTE,
  type StickyCanvasObject,
  type StickyColorTheme,
  type StrokeObject,
} from '@dela/shared';

export interface StickyCanvasDraft {
  title: string;
  content: string;
  colorTheme: StickyColorTheme;
  backgroundColor: string | null;
  textColor: string | null;
  fontFamily: StickyCanvasObject['fontFamily'];
  fontSize: number;
  align: StickyCanvasObject['align'];
  doodleStrokes: StrokeObject[];
  imageAssetId: string | null;
  pinned: boolean;
}

interface StickyNoteComposerModalProps {
  authorId: string;
  initial?: StickyCanvasDraft;
  onConfirm: (draft: StickyCanvasDraft) => void;
  onCancel: () => void;
}

const THEME_KEYS: StickyColorTheme[] = [
  'cream',
  'sky',
  'rose',
  'mint',
  'lavender',
  'charcoal',
];

const FONT_OPTIONS: Array<{
  value: StickyCanvasObject['fontFamily'];
  label: string;
}> = [
  { value: 'handwritten', label: 'Script' },
  { value: 'sans', label: 'Modern' },
  { value: 'serif', label: 'Classic' },
  { value: 'mono', label: 'Mono' },
];

const DOODLE_INK_COLORS = ['#1c1917', '#0071e3', '#e03165', '#24944e', '#ffffff'];

function makeStrokeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `st-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function StickyNoteComposerModal({
  authorId,
  initial,
  onConfirm,
  onCancel,
}: StickyNoteComposerModalProps) {
  const [title, setTitle] = useState(initial?.title ?? '');
  const [content, setContent] = useState(initial?.content ?? '');
  const [colorTheme, setColorTheme] = useState<StickyColorTheme>(
    initial?.colorTheme ?? 'cream',
  );
  const [fontFamily, setFontFamily] = useState<StickyCanvasObject['fontFamily']>(
    initial?.fontFamily ?? 'handwritten',
  );
  const [fontSize, setFontSize] = useState(initial?.fontSize ?? 0.036);
  const [align, setAlign] = useState<StickyCanvasObject['align']>(
    initial?.align ?? 'left',
  );
  const [pinned, setPinned] = useState(initial?.pinned ?? true);
  const [doodleStrokes, setDoodleStrokes] = useState<StrokeObject[]>(
    initial?.doodleStrokes ?? [],
  );
  const [doodleColor, setDoodleColor] = useState<string>('#1c1917');
  const [error, setError] = useState<string | null>(null);

  const doodleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStrokeRef = useRef<StrokeObject | null>(null);

  const theme = STICKY_THEME_PALETTE[colorTheme];

  useEffect(() => {
    const canvas = doodleCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, w, h);

    const strokesToDraw = activeStrokeRef.current
      ? [...doodleStrokes, activeStrokeRef.current]
      : doodleStrokes;

    for (const s of strokesToDraw) {
      if (s.deleted || s.points.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = Math.max(2, s.size * w);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      const first = s.points[0]!;
      ctx.moveTo(first.x * w, first.y * h);
      for (let i = 1; i < s.points.length; i += 1) {
        const pt = s.points[i]!;
        ctx.lineTo(pt.x * w, pt.y * h);
      }
      if (s.points.length === 1) {
        ctx.lineTo(first.x * w + 0.5, first.y * h + 0.5);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [doodleStrokes, theme.bg]);

  function getPadPoint(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  }

  function handlePadDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getPadPoint(e);
    activeStrokeRef.current = {
      id: makeStrokeId(),
      type: 'stroke',
      authorId,
      brush: 'pen',
      color: doodleColor,
      size: 0.022,
      opacity: 1,
      points: [pt],
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      deleted: false,
    };
    setError(null);
  }

  function handlePadMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const current = activeStrokeRef.current;
    if (!current) return;
    const pt = getPadPoint(e);
    const prev = current.points[current.points.length - 1]!;
    if (Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.008) return;
    current.points = [...current.points, pt];
    // Trigger lightweight repaint via canvas directly during active drag
    const canvas = doodleCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.save();
      ctx.strokeStyle = current.color;
      ctx.lineWidth = Math.max(2, current.size * canvas.width);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(prev.x * canvas.width, prev.y * canvas.height);
      ctx.lineTo(pt.x * canvas.width, pt.y * canvas.height);
      ctx.stroke();
      ctx.restore();
    }
  }

  function handlePadUp() {
    const finished = activeStrokeRef.current;
    activeStrokeRef.current = null;
    if (!finished) return;
    setDoodleStrokes((prev) => [...prev.slice(-39), finished]);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    if (
      !trimmedTitle &&
      !trimmedContent &&
      doodleStrokes.length === 0 &&
      !(initial?.imageAssetId ?? null)
    ) {
      setError('Add a note message or draw a doodle on the sticky note.');
      return;
    }

    onConfirm({
      title: trimmedTitle,
      content: trimmedContent,
      colorTheme,
      backgroundColor: initial?.backgroundColor ?? null,
      textColor: initial?.textColor ?? null,
      fontFamily,
      fontSize,
      align,
      doodleStrokes,
      imageAssetId: initial?.imageAssetId ?? null,
      pinned,
    });
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={initial ? 'Edit sticky note' : 'Add sticky note'}
    >
      <form
        className="dela-card modal-card"
        style={{ maxWidth: 460 }}
        onSubmit={handleSubmit}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <h3 style={{ margin: 0, fontSize: 17 }}>
            {initial ? 'Edit Sticky Note' : 'Place Sticky Note'}
          </h3>
          <button
            type="button"
            className="studio-icon-btn"
            onClick={onCancel}
            aria-label="Cancel sticky note"
          >
            <X size={18} />
          </button>
        </div>

        <div className="auth-form">
          {error && (
            <div className="dela-alert dela-alert--error" role="alert">
              {error}
            </div>
          )}

          <div className="dela-field">
            <label htmlFor="canvas-sticky-title">Header (Optional)</label>
            <input
              id="canvas-sticky-title"
              className="dela-input"
              placeholder="e.g. Good morning"
              value={title}
              maxLength={80}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="dela-field">
            <label htmlFor="canvas-sticky-content">Note Text</label>
            <textarea
              id="canvas-sticky-content"
              className="dela-textarea"
              placeholder="Write a note to pin on the shared screen…"
              value={content}
              maxLength={500}
              onChange={(e) => {
                setContent(e.target.value);
                setError(null);
              }}
              style={{
                background: theme.bg,
                color: theme.ink,
                borderColor: theme.border,
              }}
            />
          </div>

          <div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
              Paper Theme
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {THEME_KEYS.map((key) => {
                const t = STICKY_THEME_PALETTE[key];
                return (
                  <button
                    key={key}
                    type="button"
                    className="pill-option"
                    aria-pressed={colorTheme === key}
                    style={{
                      background: t.bg,
                      color: t.ink,
                      borderColor: colorTheme === key ? '#0071e3' : t.border,
                      borderWidth: colorTheme === key ? 2 : 1,
                    }}
                    onClick={() => {
                      setColorTheme(key);
                      if (key === 'charcoal' && doodleColor === '#1c1917') {
                        setDoodleColor('#ffffff');
                      } else if (key !== 'charcoal' && doodleColor === '#ffffff') {
                        setDoodleColor('#1c1917');
                      }
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 160 }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
                Font
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {FONT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="pill-option"
                    aria-pressed={fontFamily === opt.value}
                    onClick={() => setFontFamily(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
                Align
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                {(['left', 'center', 'right'] as const).map((a) => (
                  <button
                    key={a}
                    type="button"
                    className="pill-option"
                    aria-pressed={align === a}
                    onClick={() => setAlign(a)}
                  >
                    {a[0]!.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="dela-field">
            <label htmlFor="canvas-sticky-size">
              Text Size ({Math.round(fontSize * 1000)})
            </label>
            <input
              id="canvas-sticky-size"
              type="range"
              min={0.02}
              max={0.08}
              step={0.002}
              value={fontSize}
              onChange={(e) => setFontSize(Number(e.target.value))}
            />
          </div>

          {/* Embedded Doodle Pad (local 0..1 coordinates inside the sticky note) */}
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 6,
              }}
            >
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Embedded Doodle ({doodleStrokes.length} strokes)
              </span>
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {DOODLE_INK_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`Doodle color ${c}`}
                    aria-pressed={doodleColor === c}
                    onClick={() => setDoodleColor(c)}
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: '50%',
                      background: c,
                      border:
                        doodleColor === c
                          ? '2px solid #0071e3'
                          : '1px solid rgba(0,0,0,0.2)',
                      cursor: 'pointer',
                    }}
                  />
                ))}
                <button
                  type="button"
                  className="studio-icon-btn"
                  style={{ height: 24, padding: '0 6px' }}
                  disabled={doodleStrokes.length === 0}
                  onClick={() => setDoodleStrokes((s) => s.slice(0, -1))}
                  title="Undo doodle stroke"
                  aria-label="Undo doodle stroke"
                >
                  <Undo2 size={13} />
                </button>
                <button
                  type="button"
                  className="studio-icon-btn"
                  style={{ height: 24, padding: '0 6px' }}
                  disabled={doodleStrokes.length === 0}
                  onClick={() => setDoodleStrokes([])}
                  title="Clear doodle"
                  aria-label="Clear doodle"
                >
                  <Eraser size={13} />
                </button>
              </div>
            </div>
            <canvas
              ref={doodleCanvasRef}
              width={360}
              height={130}
              aria-label="Sticky note doodle pad"
              onPointerDown={handlePadDown}
              onPointerMove={handlePadMove}
              onPointerUp={handlePadUp}
              onPointerCancel={handlePadUp}
              style={{
                width: '100%',
                height: 110,
                borderRadius: 10,
                border: `1px solid ${theme.border}`,
                touchAction: 'none',
                cursor: 'crosshair',
                display: 'block',
              }}
            />
          </div>

          <label className="capability-row" style={{ cursor: 'pointer' }}>
            <span>Show pushpin accent at top of sticky note</span>
            <input
              type="checkbox"
              checked={pinned}
              onChange={(e) => setPinned(e.target.checked)}
            />
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button
              type="button"
              className="dela-button dela-button--secondary"
              onClick={onCancel}
            >
              Cancel
            </button>
            <button type="submit" className="dela-button dela-button--primary">
              <Check size={15} /> {initial ? 'Update Sticky Note' : 'Pin on Canvas'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
