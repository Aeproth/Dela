import React, { useEffect, useRef, useState } from 'react';
import { Check, FlipHorizontal2, RotateCw, X } from 'lucide-react';
import type { BackgroundCrop } from '@dela/shared';

interface CropOverlayProps {
  imageSrc: string;
  initialCrop: BackgroundCrop | null;
  onApply: (crop: BackgroundCrop) => void;
  onCancel: () => void;
}

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se' | null;

interface NormBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function mapSourcePointToDisplay(
  u: number,
  v: number,
  rotation: number,
  flipX: boolean,
): [number, number] {
  const rot = ((rotation % 360) + 360) % 360;
  let rx = u;
  let ry = v;
  if (rot === 90) {
    rx = 1 - v;
    ry = u;
  } else if (rot === 180) {
    rx = 1 - u;
    ry = 1 - v;
  } else if (rot === 270) {
    rx = v;
    ry = 1 - u;
  }
  return [flipX ? 1 - rx : rx, ry];
}

function mapDisplayPointToSource(
  dx: number,
  dy: number,
  rotation: number,
  flipX: boolean,
): [number, number] {
  const rx = flipX ? 1 - dx : dx;
  const ry = dy;
  const rot = ((rotation % 360) + 360) % 360;
  if (rot === 90) return [ry, 1 - rx];
  if (rot === 180) return [1 - rx, 1 - ry];
  if (rot === 270) return [1 - ry, rx];
  return [rx, ry];
}

export function sourceCropToDisplayBox(crop: BackgroundCrop): NormBox {
  const corners: Array<[number, number]> = [
    [crop.x, crop.y],
    [crop.x + crop.width, crop.y],
    [crop.x, crop.y + crop.height],
    [crop.x + crop.width, crop.y + crop.height],
  ];
  const mapped = corners.map(([u, v]) =>
    mapSourcePointToDisplay(u, v, crop.rotation, Boolean(crop.flipX)),
  );
  const xs = mapped.map((p) => p[0]);
  const ys = mapped.map((p) => p[1]);
  const minX = Math.max(0, Math.min(...xs));
  const maxX = Math.min(1, Math.max(...xs));
  const minY = Math.max(0, Math.min(...ys));
  const maxY = Math.min(1, Math.max(...ys));
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.05, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.05, maxY - minY).toFixed(4)),
  };
}

export function displayBoxToSourceCrop(
  box: NormBox,
  rotation: number,
  flipX: boolean,
): BackgroundCrop {
  const corners: Array<[number, number]> = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x, box.y + box.height],
    [box.x + box.width, box.y + box.height],
  ];
  const mapped = corners.map(([dx, dy]) =>
    mapDisplayPointToSource(dx, dy, rotation, flipX),
  );
  const xs = mapped.map((p) => p[0]);
  const ys = mapped.map((p) => p[1]);
  const minX = Math.max(0, Math.min(...xs));
  const maxX = Math.min(1, Math.max(...xs));
  const minY = Math.max(0, Math.min(...ys));
  const maxY = Math.min(1, Math.max(...ys));
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.05, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.05, maxY - minY).toFixed(4)),
    rotation,
    ...(flipX ? { flipX: true } : {}),
  };
}

export function CropOverlay({
  imageSrc,
  initialCrop,
  onApply,
  onCancel,
}: CropOverlayProps) {
  const startCrop = initialCrop ?? { x: 0, y: 0, width: 1, height: 1, rotation: 0 };
  const [rotation, setRotation] = useState<number>(startCrop.rotation);
  const [flipX, setFlipX] = useState<boolean>(Boolean(startCrop.flipX));
  // FE-03: Drag strictly in visual display space, then convert accurately back to source-image
  // coordinates on Apply so Mirror (`flipX`) and Rotate (`90°/180°/270°`) crop the exact framed area!
  const [displayBox, setDisplayBox] = useState<NormBox>(() =>
    sourceCropToDisplayBox(startCrop),
  );
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [viewportBounds, setViewportBounds] = useState<{ w: number; h: number }>({
    w: 560,
    h: 420,
  });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      const r = vp.getBoundingClientRect();
      const maxH = Math.max(180, Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.54));
      setViewportBounds({
        w: r.width > 40 ? Math.round(r.width) : 560,
        h: r.height > 40 ? Math.min(Math.round(r.height), maxH) : maxH,
      });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(measure);
      obs.observe(vp);
      return () => obs.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const isQuarterTurn = (((rotation % 360) + 360) % 360) === 90 || (((rotation % 360) + 360) % 360) === 270;
  let wrapStyle: React.CSSProperties | undefined;
  let imgStyle: React.CSSProperties = {
    transform: `${flipX ? 'scaleX(-1) ' : ''}rotate(${rotation}deg)`,
    transition: 'transform 180ms ease',
  };
  if (naturalSize && naturalSize.w > 0 && naturalSize.h > 0) {
    const visualW = isQuarterTurn ? naturalSize.h : naturalSize.w;
    const visualH = isQuarterTurn ? naturalSize.w : naturalSize.h;
    const scale = Math.min(
      viewportBounds.w / visualW,
      viewportBounds.h / visualH,
    );
    const boxW = Math.max(48, Math.round(visualW * scale));
    const boxH = Math.max(48, Math.round(visualH * scale));
    const imgW = isQuarterTurn ? boxH : boxW;
    const imgH = isQuarterTurn ? boxW : boxH;
    wrapStyle = {
      width: `${boxW}px`,
      height: `${boxH}px`,
      overflow: 'hidden',
    };
    imgStyle = {
      position: 'absolute',
      left: '50%',
      top: '50%',
      width: `${imgW}px`,
      height: `${imgH}px`,
      maxWidth: 'none',
      maxHeight: 'none',
      transform: `translate(-50%, -50%) ${flipX ? 'scaleX(-1) ' : ''}rotate(${rotation}deg)`,
      transition: 'transform 180ms ease',
    };
  }
  const dragState = useRef<{
    mode: DragMode;
    startX: number;
    startY: number;
    startBox: NormBox;
  }>({
    mode: null,
    startX: 0,
    startY: 0,
    startBox: displayBox,
  });

  function beginDrag(mode: DragMode, e: React.PointerEvent) {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragState.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startBox: displayBox,
    };
  }

  function handlePointerMove(e: React.PointerEvent) {
    const { mode, startX, startY, startBox } = dragState.current;
    if (!mode || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dx = (e.clientX - startX) / rect.width;
    const dy = (e.clientY - startY) / rect.height;
    const minSize = 0.12;

    let { x, y, width, height } = startBox;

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

    setDisplayBox({
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: Number(width.toFixed(4)),
      height: Number(height.toFixed(4)),
    });
  }

  function handlePointerUp() {
    dragState.current.mode = null;
  }

  function handleRotate90() {
    const srcNow = displayBoxToSourceCrop(displayBox, rotation, flipX);
    const nextRot = (rotation + 90) % 360;
    setRotation(nextRot);
    setDisplayBox(sourceCropToDisplayBox({ ...srcNow, rotation: nextRot }));
  }

  function handleToggleFlipX() {
    const srcNow = displayBoxToSourceCrop(displayBox, rotation, flipX);
    const nextFlip = !flipX;
    setFlipX(nextFlip);
    setDisplayBox(
      sourceCropToDisplayBox({
        ...srcNow,
        ...(nextFlip ? { flipX: true } : { flipX: false }),
      }),
    );
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Crop photo">
      <div className="dela-card modal-card modal-card--wide">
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

        <div ref={viewportRef} className="crop-viewport">
          <div
            ref={containerRef}
            className="crop-image-wrap"
            style={wrapStyle}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <img
              src={imageSrc}
              alt="Crop source"
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              style={imgStyle}
            />

            <div
              className="crop-box"
              style={{
                left: `${displayBox.x * 100}%`,
                top: `${displayBox.y * 100}%`,
                width: `${displayBox.width * 100}%`,
                height: `${displayBox.height * 100}%`,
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
              className="dela-button dela-button--secondary"
              style={{ height: 36 }}
              onClick={handleRotate90}
            >
              <RotateCw size={14} /> Rotate 90° ({rotation}°)
            </button>
            <button
              type="button"
              className={
                flipX
                  ? 'dela-button dela-button--primary'
                  : 'dela-button dela-button--secondary'
              }
              aria-pressed={flipX}
              style={{ height: 36 }}
              onClick={handleToggleFlipX}
            >
              <FlipHorizontal2 size={14} /> Mirror
            </button>
            <button
              type="button"
              className="dela-button dela-button--ghost"
              style={{ height: 36 }}
              onClick={() => {
                setRotation(0);
                setFlipX(false);
                setDisplayBox({ x: 0, y: 0, width: 1, height: 1 });
              }}
            >
              Reset
            </button>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="dela-button dela-button--secondary"
              style={{ height: 36 }}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="dela-button dela-button--primary"
              style={{ height: 36 }}
              onClick={() => onApply(displayBoxToSourceCrop(displayBox, rotation, flipX))}
            >
              <Check size={15} /> Apply Crop
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
