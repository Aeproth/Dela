import React, { useRef, useState } from 'react';
import { Check, FlipHorizontal2, RotateCw, X } from 'lucide-react';
import type { BackgroundCrop } from '@pane/shared';

interface CropOverlayProps {
  imageSrc: string;
  initialCrop: BackgroundCrop | null;
  onApply: (crop: BackgroundCrop) => void;
  onCancel: () => void;
}

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se' | null;

export function CropOverlay({
  imageSrc,
  initialCrop,
  onApply,
  onCancel,
}: CropOverlayProps) {
  const [crop, setCrop] = useState<BackgroundCrop>(
    initialCrop ?? { x: 0, y: 0, width: 1, height: 1, rotation: 0 },
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<{
    mode: DragMode;
    startX: number;
    startY: number;
    startCrop: BackgroundCrop;
  }>({
    mode: null,
    startX: 0,
    startY: 0,
    startCrop: crop,
  });

  function beginDrag(mode: DragMode, e: React.PointerEvent) {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragState.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startCrop: crop,
    };
  }

  function handlePointerMove(e: React.PointerEvent) {
    const { mode, startX, startY, startCrop } = dragState.current;
    if (!mode || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dx = (e.clientX - startX) / rect.width;
    const dy = (e.clientY - startY) / rect.height;
    const minSize = 0.12;

    let { x, y, width, height } = startCrop;

    if (mode === 'move') {
      x = Math.max(0, Math.min(1 - width, x + dx));
      y = Math.max(0, Math.min(1 - height, y + dy));
    } else if (mode === 'se') {
      width = Math.max(minSize, Math.min(1 - x, width + dx));
      height = Math.max(minSize, Math.min(1 - y, height + dy));
    } else if (mode === 'sw') {
      const nextX = Math.max(0, Math.min(x + width - minSize, x + dx));
      width = width + (x - nextX);
      x = nextX;
      height = Math.max(minSize, Math.min(1 - y, height + dy));
    } else if (mode === 'ne') {
      width = Math.max(minSize, Math.min(1 - x, width + dx));
      const nextY = Math.max(0, Math.min(y + height - minSize, y + dy));
      height = height + (y - nextY);
      y = nextY;
    } else if (mode === 'nw') {
      const nextX = Math.max(0, Math.min(x + width - minSize, x + dx));
      const nextY = Math.max(0, Math.min(y + height - minSize, y + dy));
      width = width + (x - nextX);
      height = height + (y - nextY);
      x = nextX;
      y = nextY;
    }

    setCrop({
      ...startCrop,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: Number(width.toFixed(4)),
      height: Number(height.toFixed(4)),
    });
  }

  function handlePointerUp() {
    dragState.current.mode = null;
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Crop photo">
      <div className="pane-card modal-card modal-card--wide">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 14,
          }}
        >
          <h3 style={{ margin: 0, fontSize: 17 }}>Crop &amp; Rotate Photo</h3>
          <button
            type="button"
            className="studio-icon-btn"
            onClick={onCancel}
            aria-label="Close crop tool"
          >
            <X size={18} />
          </button>
        </div>

        <div className="crop-viewport">
          <div
            ref={containerRef}
            className="crop-image-wrap"
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
          >
            <img
              src={imageSrc}
              alt="Crop source"
              style={{
                transform: `${crop.flipX ? 'scaleX(-1) ' : ''}rotate(${crop.rotation}deg)`,
                transition: 'transform 180ms ease',
              }}
            />

            <div
              className="crop-box"
              style={{
                left: `${crop.x * 100}%`,
                top: `${crop.y * 100}%`,
                width: `${crop.width * 100}%`,
                height: `${crop.height * 100}%`,
              }}
              onPointerDown={(e) => beginDrag('move', e)}
            >
              <div className="crop-grid" />
              <div
                className="crop-handle"
                style={{ left: '0%', top: '0%', cursor: 'nwse-resize' }}
                onPointerDown={(e) => beginDrag('nw', e)}
              />
              <div
                className="crop-handle"
                style={{ left: '100%', top: '0%', cursor: 'nesw-resize' }}
                onPointerDown={(e) => beginDrag('ne', e)}
              />
              <div
                className="crop-handle"
                style={{ left: '0%', top: '100%', cursor: 'nesw-resize' }}
                onPointerDown={(e) => beginDrag('sw', e)}
              />
              <div
                className="crop-handle"
                style={{ left: '100%', top: '100%', cursor: 'nwse-resize' }}
                onPointerDown={(e) => beginDrag('se', e)}
              />
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            marginTop: 16,
          }}
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pane-button pane-button--secondary"
              style={{ height: 36 }}
              onClick={() =>
                setCrop((c) => ({ ...c, rotation: (c.rotation + 90) % 360 }))
              }
            >
              <RotateCw size={14} /> Rotate 90° ({crop.rotation}°)
            </button>
            <button
              type="button"
              className={
                crop.flipX
                  ? 'pane-button pane-button--primary'
                  : 'pane-button pane-button--secondary'
              }
              aria-pressed={Boolean(crop.flipX)}
              style={{ height: 36 }}
              onClick={() =>
                setCrop((c) => {
                  const nextFlip = !c.flipX;
                  if (nextFlip) return { ...c, flipX: true };
                  const { flipX: _removed, ...rest } = c;
                  return rest;
                })
              }
            >
              <FlipHorizontal2 size={14} /> Mirror
            </button>
            <button
              type="button"
              className="pane-button pane-button--ghost"
              style={{ height: 36 }}
              onClick={() =>
                setCrop({ x: 0, y: 0, width: 1, height: 1, rotation: 0 })
              }
            >
              Reset
            </button>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="pane-button pane-button--secondary"
              style={{ height: 36 }}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="pane-button pane-button--primary"
              style={{ height: 36 }}
              onClick={() => onApply(crop)}
            >
              <Check size={15} /> Apply Crop
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
