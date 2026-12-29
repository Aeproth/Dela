import React from 'react';
import { AlignCenter, AlignLeft, AlignRight, Check, X } from 'lucide-react';
import type { TextObject } from '@dela/shared';
import { COLOR_PALETTE } from '../../lib/canvas-renderer.js';

export interface TextDraft {
  content: string;
  color: string;
  backgroundColor: string | null;
  fontFamily: TextObject['fontFamily'];
  fontSize: number;
  align: TextObject['align'];
  x?: number;
  y?: number;
}

export const DEFAULT_TEXT_DRAFT: TextDraft = {
  content: '',
  color: '#ffffff',
  backgroundColor: '#141517',
  fontFamily: 'sans',
  fontSize: 0.068,
  align: 'center',
  x: 0.5,
  y: 0.45,
};

interface TextComposerModalProps {
  draft: TextDraft;
  isEditingExisting?: boolean;
  keyboardOpen?: boolean;
  onChange: (next: TextDraft) => void;
  onConfirm: (draft: TextDraft) => void;
  onCancel: () => void;
}

export const TEXT_FONT_OPTIONS: Array<{
  value: TextObject['fontFamily'];
  label: string;
  previewFont: string;
  italic?: boolean;
}> = [
  {
    value: 'sans',
    label: 'Modern',
    previewFont: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  },
  {
    value: 'serif',
    label: 'Classic',
    previewFont: 'Georgia, "Times New Roman", "Noto Serif", serif',
  },
  {
    value: 'handwritten',
    label: 'Script',
    previewFont: '"Segoe Script", "Bradley Hand", "Brush Script MT", cursive',
    italic: true,
  },
  {
    value: 'mono',
    label: 'Typewriter',
    previewFont: '"Cascadia Code", "SF Mono", Consolas, "Roboto Mono", monospace',
  },
];

const BACKDROP_OPTIONS: Array<{ label: string; val: string | null }> = [
  { label: 'No Pill', val: null },
  { label: 'Dark Pill', val: '#141517' },
  { label: 'Light Pill', val: '#ffffff' },
  { label: 'Blue Pill', val: '#007aff' },
];

/**
 * Instagram-style compact bottom text editing dock.
 * Never covers the photo with a backdrop modal — all edits stream live onto the
 * Studio canvas via `onChange` as the user types, deletes, switches style/color/size/alignment,
 * or drags directly on the image to reposition.
 */
export function TextComposerModal({
  draft,
  isEditingExisting = false,
  keyboardOpen = false,
  onChange,
  onConfirm,
  onCancel,
}: TextComposerModalProps) {
  function patch(partial: Partial<TextDraft>) {
    onChange({ ...draft, ...partial });
  }

  /**
   * Keeps focus inside `#text-overlay-input` when tapping font, alignment, backdrop,
   * or color controls so the soft keyboard stays stable and formatting state is never lost.
   */
  function keepInputFocus(e: React.SyntheticEvent) {
    e.preventDefault();
  }

  function updateSizeFromSliderPointer(e: React.PointerEvent<HTMLInputElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const min = 0.03;
    const max = 0.15;
    const step = 0.002;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const raw = min + ratio * (max - min);
    const snapped = Number((Math.round(raw / step) * step).toFixed(4));
    patch({ fontSize: Math.max(min, Math.min(max, snapped)) });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = draft.content.trim();
    if (!trimmed) return;
    onConfirm({
      ...draft,
      content: trimmed,
    });
  }

  return (
    <form
      className={
        keyboardOpen
          ? 'studio-text-dock studio-text-dock--compact'
          : 'studio-text-dock'
      }
      data-keyboard-open={keyboardOpen ? 'true' : 'false'}
      role="region"
      aria-label="Live text editor"
      onSubmit={handleSubmit}
    >
      {/* Row 1: Compact text input + Cancel / Done (keeps entire image unobstructed above) */}
      <div className="studio-text-dock__input-row">
        <button
          type="button"
          className="studio-icon-btn studio-text-dock__icon-btn"
          onClick={onCancel}
          aria-label="Cancel text"
          title="Cancel"
        >
          <X size={16} />
        </button>

        <input
          id="text-overlay-input"
          type="text"
          className="studio-text-dock__input"
          aria-label="Message"
          placeholder="Type text…"
          enterKeyHint="done"
          value={draft.content}
          onChange={(e) => patch({ content: e.target.value })}
          maxLength={500}
          autoFocus
        />

        <button
          type="submit"
          className="dela-button dela-button--primary studio-text-dock__done-btn"
          disabled={draft.content.trim().length === 0}
          aria-label={isEditingExisting ? 'Update Text' : 'Place on Canvas'}
        >
          <Check size={14} /> Done
        </button>
      </div>

      {/* Row 2: Live Font Styles (Modern, Classic, Script, Typewriter) + Alignment + Backdrop */}
      <div className="studio-text-dock__scroll-row" role="group" aria-label="Text styles and alignment">
        {TEXT_FONT_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className="studio-chip studio-text-dock__font-chip"
            aria-pressed={draft.fontFamily === opt.value}
            style={{
              fontFamily: opt.previewFont,
              fontStyle: opt.italic ? 'italic' : 'normal',
            }}
            onMouseDown={keepInputFocus}
            onPointerDown={keepInputFocus}
            onClick={() => patch({ fontFamily: opt.value })}
          >
            {opt.label}
          </button>
        ))}

        <span className="studio-bottom-bar__divider" aria-hidden="true" />

        {(['left', 'center', 'right'] as const).map((alignVal) => (
          <button
            key={alignVal}
            type="button"
            className="studio-chip studio-text-dock__align-chip"
            aria-label={`Align ${alignVal}`}
            aria-pressed={draft.align === alignVal}
            onMouseDown={keepInputFocus}
            onPointerDown={keepInputFocus}
            onClick={() => patch({ align: alignVal })}
          >
            {alignVal === 'left' ? (
              <AlignLeft size={13} />
            ) : alignVal === 'center' ? (
              <AlignCenter size={13} />
            ) : (
              <AlignRight size={13} />
            )}
          </button>
        ))}

        <span className="studio-bottom-bar__divider" aria-hidden="true" />

        {BACKDROP_OPTIONS.map((bg) => (
          <button
            key={bg.label}
            type="button"
            className="studio-chip"
            aria-pressed={draft.backgroundColor === bg.val}
            onMouseDown={keepInputFocus}
            onPointerDown={keepInputFocus}
            onClick={() => {
              let nextColor = draft.color;
              if (bg.val === '#ffffff' && draft.color === '#ffffff') {
                nextColor = '#141517';
              } else if (bg.val === '#141517' && draft.color === '#141517') {
                nextColor = '#ffffff';
              }
              patch({ backgroundColor: bg.val, color: nextColor });
            }}
          >
            {bg.label}
          </button>
        ))}
      </div>

      {/* Row 3: Compact Color Swatches + Inline Size Slider */}
      <div className="studio-text-dock__style-row">
        <div className="studio-text-dock__swatches" role="group" aria-label="Text color">
          {COLOR_PALETTE.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className="swatch-btn studio-text-dock__swatch"
              style={{ background: swatch }}
              aria-label={`Color ${swatch}`}
              aria-pressed={draft.color === swatch}
              onMouseDown={keepInputFocus}
              onPointerDown={keepInputFocus}
              onClick={() => patch({ color: swatch })}
            />
          ))}
        </div>

        <label
          className="studio-text-dock__size"
          htmlFor="text-size-slider"
          onMouseDown={keepInputFocus}
        >
          <span>Size</span>
          <input
            id="text-size-slider"
            type="range"
            aria-label="Size"
            min={0.03}
            max={0.15}
            step={0.002}
            value={draft.fontSize}
            onMouseDown={keepInputFocus}
            onPointerDown={(e) => {
              // Keep focus inside #text-overlay-input so Android soft keyboard never dismisses
              // while sliding text size.
              e.preventDefault();
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // Ignore synthetic events in unit tests
              }
              updateSizeFromSliderPointer(e);
            }}
            onPointerMove={(e) => {
              if (e.buttons > 0 || e.pressure > 0) {
                updateSizeFromSliderPointer(e);
              }
            }}
            onChange={(e) => patch({ fontSize: Number(e.target.value) })}
          />
        </label>
      </div>
    </form>
  );
}
