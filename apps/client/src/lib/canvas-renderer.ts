import {
  PHONE_SAFE_ZONES,
  STICKY_THEME_PALETTE,
  applyFisheyeToRgba,
  clampFisheyeStrength,
  getVisibleCanvasObjects,
  type BackgroundCrop,
  type BrushStyle,
  type CanvasAspectRatio,
  type CanvasObject,
  type CanvasState,
  type EmojiStickerObject,
  type ImageCanvasObject,
  type ImageFilterPreset,
  type ImageFilterSettings,
  type ShapeObject,
  type StickyCanvasObject,
  type StrokeObject,
  type TextObject,
} from '@dela/shared';

export const DEFAULT_IMAGE_FILTER: ImageFilterSettings = {
  preset: 'none',
  brightness: 1,
  contrast: 1,
  saturation: 1,
  warmth: 0,
  fisheye: 0,
};

export const IMAGE_FILTER_PRESETS: Array<{
  id: ImageFilterPreset;
  label: string;
}> = [
  { id: 'none', label: 'Original' },
  { id: 'bw', label: 'B&W' },
  { id: 'sepia', label: 'Sepia' },
  { id: 'warm', label: 'Warm' },
  { id: 'cool', label: 'Cool' },
  { id: 'fisheye', label: 'Fisheye' },
];

export function getEffectiveFisheyeStrength(
  filter: ImageFilterSettings | null | undefined,
): number {
  if (!filter) return 0;
  if (typeof filter.fisheye === 'number') {
    return clampFisheyeStrength(filter.fisheye);
  }
  return filter.preset === 'fisheye' ? 0.65 : 0;
}

export function isDefaultImageFilter(
  filter: ImageFilterSettings | null | undefined,
): boolean {
  if (!filter) return true;
  return (
    filter.preset === 'none' &&
    Math.abs(filter.brightness - 1) < 0.005 &&
    Math.abs(filter.contrast - 1) < 0.005 &&
    Math.abs(filter.saturation - 1) < 0.005 &&
    Math.abs(filter.warmth) < 0.005 &&
    getEffectiveFisheyeStrength(filter) < 0.005
  );
}

const FISHEYE_CACHE_MAX = 12;
const fisheyeCanvasCache = new Map<string, HTMLCanvasElement>();

export function clearFisheyeCanvasCache(): void {
  fisheyeCanvasCache.clear();
}

/**
 * Computes a cached true optical convex Fisheye warp of a cropped HTMLImageElement region.
 * Uses the exact same deterministic radial barrel distortion (`applyFisheyeToRgba` from `@dela/shared`)
 * as Android native `DelaCanvasRenderer`, ensuring WYSIWYG parity across live preview, PNG export,
 * Windows Desktop wallpaper, and Android WallpaperManager.
 */
export function getFisheyeWarpedSource(
  image: HTMLImageElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  strength: number,
  maxDimensionPx: number,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const s = clampFisheyeStrength(strength);
  if (s <= 0.005 || sw <= 1 || sh <= 1) return null;

  const scale = Math.min(1, maxDimensionPx / Math.max(sw, sh));
  const outW = Math.max(2, Math.round(sw * scale));
  const outH = Math.max(2, Math.round(sh * scale));
  const key = `${image.src || 'img'}|${Math.round(sx)},${Math.round(sy)},${Math.round(sw)},${Math.round(sh)}|${Math.round(s * 100)}|${outW}x${outH}`;

  const cached = fisheyeCanvasCache.get(key);
  if (cached) return cached;

  try {
    const work = document.createElement('canvas');
    work.width = outW;
    work.height = outH;
    const wctx = work.getContext('2d', { willReadFrequently: true });
    if (!wctx) return null;
    wctx.drawImage(image, sx, sy, sw, sh, 0, 0, outW, outH);
    const imgData = wctx.getImageData(0, 0, outW, outH);
    if (!imgData || !imgData.data || imgData.data.length !== outW * outH * 4) {
      return null;
    }
    const warped = applyFisheyeToRgba(imgData.data, outW, outH, s);
    const outData = wctx.createImageData(outW, outH);
    outData.data.set(warped);
    wctx.putImageData(outData, 0, 0);

    if (fisheyeCanvasCache.size >= FISHEYE_CACHE_MAX) {
      const oldestKey = fisheyeCanvasCache.keys().next().value;
      if (oldestKey) fisheyeCanvasCache.delete(oldestKey);
    }
    fisheyeCanvasCache.set(key, work);
    return work;
  } catch {
    return null;
  }
}

/**
 * Builds the deterministic CSS filter string applied non-destructively to Canvas 2D draws
 * (live Studio preview, high-resolution PNG export, and Windows Desktop wallpaper rendering).
 */
export function buildCanvasFilterCss(
  filter: ImageFilterSettings | null | undefined,
): string {
  if (!filter || isDefaultImageFilter(filter)) return 'none';

  const parts: string[] = [];
  let effectiveSaturation = filter.saturation;
  let effectiveContrast = filter.contrast;
  let effectiveBrightness = filter.brightness;

  if (filter.preset === 'bw') {
    parts.push('grayscale(100%)');
    effectiveContrast *= 1.06;
  } else if (filter.preset === 'sepia') {
    parts.push('sepia(88%)');
    effectiveContrast *= 1.04;
  } else if (filter.preset === 'warm') {
    parts.push('sepia(18%)');
    effectiveSaturation *= 1.15;
    effectiveBrightness *= 1.02;
  } else if (filter.preset === 'cool') {
    effectiveSaturation *= 0.92;
    effectiveContrast *= 1.04;
  }

  if (Math.abs(effectiveBrightness - 1) >= 0.005) {
    parts.push(`brightness(${Math.round(effectiveBrightness * 100)}%)`);
  }
  if (Math.abs(effectiveContrast - 1) >= 0.005) {
    parts.push(`contrast(${Math.round(effectiveContrast * 100)}%)`);
  }
  if (filter.preset !== 'bw' && Math.abs(effectiveSaturation - 1) >= 0.005) {
    parts.push(`saturate(${Math.round(effectiveSaturation * 100)}%)`);
  }

  return parts.length > 0 ? parts.join(' ') : 'none';
}

function getEffectiveWarmth(filter: ImageFilterSettings | null | undefined): number {
  if (!filter) return 0;
  let warmth = filter.warmth;
  if (filter.preset === 'warm') warmth += 0.35;
  else if (filter.preset === 'cool') warmth -= 0.4;
  return Math.max(-1, Math.min(1, warmth));
}

function drawWarmthTintOverlay(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  filter: ImageFilterSettings | null | undefined,
) {
  const warmth = getEffectiveWarmth(filter);
  if (Math.abs(warmth) < 0.02) return;
  ctx.save();
  ctx.filter = 'none';
  if (warmth > 0) {
    ctx.fillStyle = `rgba(255, 152, 56, ${(warmth * 0.22).toFixed(3)})`;
  } else {
    ctx.fillStyle = `rgba(72, 160, 255, ${(Math.abs(warmth) * 0.22).toFixed(3)})`;
  }
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

export interface AspectSpec {
  ratio: number;
  exportWidth: number;
  exportHeight: number;
  label: string;
}

export const ASPECT_SPECS: Record<CanvasAspectRatio, AspectSpec> = {
  '9:16': {
    ratio: 9 / 16,
    exportWidth: 1080,
    exportHeight: 1920,
    label: '9:16 Phone',
  },
  '16:9': {
    ratio: 16 / 9,
    exportWidth: 1920,
    exportHeight: 1080,
    label: '16:9 Desktop',
  },
  '4:5': {
    ratio: 4 / 5,
    exportWidth: 1080,
    exportHeight: 1350,
    label: '4:5 Portrait',
  },
  '3:4': {
    ratio: 3 / 4,
    exportWidth: 1200,
    exportHeight: 1600,
    label: '3:4 Frame',
  },
  '1:1': {
    ratio: 1,
    exportWidth: 1440,
    exportHeight: 1440,
    label: '1:1 Square',
  },
};

export const COLOR_PALETTE = [
  '#141517',
  '#ffffff',
  '#ff3b30',
  '#ff9500',
  '#ffcc00',
  '#34c759',
  '#007aff',
  '#af52de',
  '#ff2d55',
  '#5ac8fa',
  '#f2e8cf',
  '#636366',
] as const;

export const EMOJI_PRESETS = [
  '✨',
  '❤️',
  '🔥',
  '😂',
  '🥹',
  '🥰',
  '🎉',
  '🌸',
  '☀️',
  '🌙',
  '⭐',
  '🎨',
  '🫶',
  '🦋',
  '☕',
  '🍓',
  '🎧',
  '💌',
  '📌',
  '🫧',
] as const;

export interface StickerPreset {
  key: string;
  label: string;
  emoji: string;
  bg: string;
  fg: string;
  border: string;
}

export const STICKER_PRESETS: StickerPreset[] = [
  {
    key: 'sticker:gm',
    label: 'GOOD MORNING',
    emoji: '☀️',
    bg: '#fff3d6',
    fg: '#7a4b00',
    border: '#ffd479',
  },
  {
    key: 'sticker:miss',
    label: 'MISS YOU',
    emoji: '💌',
    bg: '#e6f2ff',
    fg: '#004b99',
    border: '#a8d1ff',
  },
  {
    key: 'sticker:love',
    label: 'LOVE THIS',
    emoji: '❤️',
    bg: '#ffe5ea',
    fg: '#a80028',
    border: '#ffb3c2',
  },
  {
    key: 'sticker:vibes',
    label: 'GOOD VIBES',
    emoji: '✨',
    bg: '#f2e8ff',
    fg: '#5c1f99',
    border: '#d6b8ff',
  },
  {
    key: 'sticker:coffee',
    label: 'COFFEE?',
    emoji: '☕',
    bg: '#f4ece3',
    fg: '#5c3a21',
    border: '#dcc7b0',
  },
  {
    key: 'sticker:doodle',
    label: 'DRAW BACK',
    emoji: '🎨',
    bg: '#18181b',
    fg: '#ffffff',
    border: '#3f3f46',
  },
  {
    key: 'sticker:star',
    label: 'FAVORITE',
    emoji: '⭐',
    bg: '#fff9db',
    fg: '#8a6200',
    border: '#ffe066',
  },
  {
    key: 'sticker:pin',
    label: 'PINNED',
    emoji: '📌',
    bg: '#e7f8ec',
    fg: '#155e2d',
    border: '#a7e3b9',
  },
];

export const STICKER_MAP = new Map(STICKER_PRESETS.map((s) => [s.key, s]));

export interface NormalizedBounds {
  cx: number;
  cy: number;
  width: number;
  height: number;
  rotation: number;
}

export const EMOJI_FONT_FAMILY =
  '"DelaNotoColorEmoji", "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif';

let emojiFontLoadPromise: Promise<void> | null = null;

/**
 * Ensures the bundled Google Noto Color Emoji COLRv1 font is loaded before HTML5 Canvas
 * renders emojis on Windows/Desktop. Resolves immediately in jsdom/SSR environments.
 */
export function ensureEmojiFontLoaded(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts?.load) {
    return Promise.resolve();
  }
  if (!emojiFontLoadPromise) {
    emojiFontLoadPromise = document.fonts
      .load('32px "DelaNotoColorEmoji"', '😀❤️✨')
      .then(() => undefined)
      .catch(() => undefined);
  }
  return emojiFontLoadPromise;
}

export function getFontCss(
  family: TextObject['fontFamily'],
  pxSize: number,
): string {
  switch (family) {
    case 'serif':
      return `600 ${pxSize}px Georgia, "Times New Roman", "Noto Serif", "DelaNotoColorEmoji", "Noto Color Emoji", serif`;
    case 'mono':
      return `600 ${pxSize}px "Cascadia Code", "SF Mono", Consolas, "Roboto Mono", "DelaNotoColorEmoji", "Noto Color Emoji", monospace`;
    case 'handwritten':
      return `italic 600 ${pxSize}px "Segoe Script", "Bradley Hand", "Brush Script MT", "Comic Sans MS", "DelaNotoColorEmoji", "Noto Color Emoji", cursive`;
    case 'sans':
    default:
      return `700 ${pxSize}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, "DelaNotoColorEmoji", "Noto Color Emoji", sans-serif`;
  }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function getStrokeLocalCenterAndSize(stroke: StrokeObject): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  baseCx: number;
  baseCy: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of stroke.points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 0.05;
    minY = 0;
    maxY = 0.05;
  }
  const pad = Math.max(0.02, stroke.size * 1.4);
  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minY: minY - pad,
    maxY: maxY + pad,
    baseCx: (minX + maxX) / 2,
    baseCy: (minY + maxY) / 2,
  };
}

export function getObjectBounds(
  obj: CanvasObject,
  aspectRatio: number,
): NormalizedBounds {
  switch (obj.type) {
    case 'stroke': {
      const box = getStrokeLocalCenterAndSize(obj);
      const w = Math.max(0.04, (box.maxX - box.minX) * obj.scale);
      const h = Math.max(0.04, (box.maxY - box.minY) * obj.scale);
      return {
        cx: box.baseCx + obj.x,
        cy: box.baseCy + obj.y,
        width: w,
        height: h,
        rotation: obj.rotation,
      };
    }

    case 'shape': {
      const absW = Math.max(0.03, Math.abs(obj.width));
      const absH = Math.max(0.03, Math.abs(obj.height));
      return {
        cx: obj.x + obj.width / 2,
        cy: obj.y + obj.height / 2,
        width: absW,
        height: absH,
        rotation: obj.rotation,
      };
    }

    case 'text': {
      // Match drawTextObject() word wrapping (maxWrapWidth = max(fontPx * 4, (width * 0.86) / max(0.25, scale)))
      // so selection boxes, resize/rotate handles, and eraser hit-testing align on long captions.
      const charWidthUnscaled = obj.fontSize * 0.56;
      const maxWrapUnscaled = Math.max(
        obj.fontSize * 4,
        0.86 / Math.max(0.25, obj.scale),
      );
      const rawParagraphs = obj.content.split('\n');
      const wrappedLines: string[] = [];
      for (const para of rawParagraphs) {
        if (!para) {
          wrappedLines.push('');
          continue;
        }
        const words = para.split(/\s+/);
        let current = '';
        for (const word of words) {
          const candidate = current ? `${current} ${word}` : word;
          if (current && candidate.length * charWidthUnscaled > maxWrapUnscaled) {
            wrappedLines.push(current);
            current = word;
          } else {
            current = candidate;
          }
        }
        if (current) wrappedLines.push(current);
      }
      if (wrappedLines.length === 0) wrappedLines.push('');

      const longest = Math.max(...wrappedLines.map((l) => l.length), 1);
      const charWidth = charWidthUnscaled * obj.scale;
      const lineHeight = obj.fontSize * 1.32 * obj.scale * aspectRatio;
      const padX = obj.fontSize * 0.6 * obj.scale;
      const padY = obj.fontSize * 0.45 * obj.scale * aspectRatio;
      const width = Math.min(0.96, Math.max(0.1, longest * charWidth + padX * 2));
      const height = Math.max(0.06, wrappedLines.length * lineHeight + padY * 2);
      return {
        cx: obj.x,
        cy: obj.y,
        width,
        height,
        rotation: obj.rotation,
      };
    }

    case 'emoji': {
      const baseW = 0.13 * obj.scale;
      const baseH = baseW * aspectRatio;
      return {
        cx: obj.x,
        cy: obj.y,
        width: baseW,
        height: baseH,
        rotation: obj.rotation,
      };
    }

    case 'sticker': {
      const baseW = 0.34 * obj.scale;
      const baseH = 0.11 * obj.scale * aspectRatio;
      return {
        cx: obj.x,
        cy: obj.y,
        width: baseW,
        height: baseH,
        rotation: obj.rotation,
      };
    }

    case 'sticky_note':
    case 'image': {
      const absW = Math.max(0.05, Math.abs(obj.width));
      const absH = Math.max(0.05, Math.abs(obj.height));
      return {
        cx: obj.x + obj.width / 2,
        cy: obj.y + obj.height / 2,
        width: absW,
        height: absH,
        rotation: obj.rotation,
      };
    }
  }
}

function toObjectLocal(
  px: number,
  py: number,
  bounds: NormalizedBounds,
  aspectRatio: number,
): { lx: number; ly: number } {
  // Convert to aspect-corrected space for clean rotation math
  const dx = px - bounds.cx;
  const dy = (py - bounds.cy) / aspectRatio;
  const rad = (-bounds.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return { lx: rx, ly: ry * aspectRatio };
}

function distToSegmentSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return (px - x1) ** 2 + (py - y1) ** 2;
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return (px - projX) ** 2 + (py - projY) ** 2;
}

export function hitTestObject(
  obj: CanvasObject,
  nx: number,
  ny: number,
  aspectRatio: number,
  tolerance = 0.025,
): boolean {
  const bounds = getObjectBounds(obj, aspectRatio);
  const local = toObjectLocal(nx, ny, bounds, aspectRatio);

  if (obj.type === 'stroke') {
    const box = getStrokeLocalCenterAndSize(obj);
    // Transform normalized point into unscaled stroke coordinates
    const sx = local.lx / obj.scale + box.baseCx;
    const sy = local.ly / obj.scale + box.baseCy;
    const threshold = Math.max(tolerance, obj.size * 1.4);
    const threshSq = threshold * threshold;

    if (obj.points.length === 1) {
      const p = obj.points[0]!;
      return (sx - p.x) ** 2 + (sy - p.y) ** 2 <= threshSq;
    }

    for (let i = 1; i < obj.points.length; i += 1) {
      const prev = obj.points[i - 1]!;
      const curr = obj.points[i]!;
      if (distToSegmentSq(sx, sy, prev.x, prev.y, curr.x, curr.y) <= threshSq) {
        return true;
      }
    }
    return false;
  }

  return (
    Math.abs(local.lx) <= bounds.width / 2 + tolerance * 0.5 &&
    Math.abs(local.ly) <= bounds.height / 2 + tolerance * 0.5
  );
}

export function hitTestTopmostObject(
  state: CanvasState,
  nx: number,
  ny: number,
  aspectRatio: number,
  tolerance = 0.025,
): CanvasObject | null {
  const visible = getVisibleCanvasObjects(state);
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const obj = visible[i]!;
    if (hitTestObject(obj, nx, ny, aspectRatio, tolerance)) {
      return obj;
    }
  }
  return null;
}

export function getHandlePositions(
  bounds: NormalizedBounds,
  aspectRatio: number,
): {
  resize: { x: number; y: number };
  rotate: { x: number; y: number };
} {
  const rad = (bounds.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const rotateLocal = (lx: number, ly: number) => {
    const ay = ly / aspectRatio;
    const rx = lx * cos - ay * sin;
    const ry = lx * sin + ay * cos;
    return {
      x: bounds.cx + rx,
      y: bounds.cy + ry * aspectRatio,
    };
  };

  return {
    resize: rotateLocal(bounds.width / 2, bounds.height / 2),
    rotate: rotateLocal(0, -bounds.height / 2 - 0.055 * aspectRatio),
  };
}

export function computeEffectivePhotoRatio(
  image: HTMLImageElement,
  crop: BackgroundCrop | null,
): number {
  const imgW = image.naturalWidth || image.width;
  const imgH = image.naturalHeight || image.height;
  if (imgW <= 0 || imgH <= 0) return 1;
  const sw = Math.max(1, (crop?.width ?? 1) * imgW);
  const sh = Math.max(1, (crop?.height ?? 1) * imgH);
  const normRot = ((Math.round(crop?.rotation ?? 0) % 360) + 360) % 360;
  const swapped = normRot === 90 || normRot === 270;
  return swapped ? sh / sw : sw / sh;
}

export function computeContainedRect(
  containerW: number,
  containerH: number,
  contentRatio: number,
): { x: number; y: number; w: number; h: number } {
  if (containerW <= 0 || containerH <= 0 || !Number.isFinite(contentRatio) || contentRatio <= 0) {
    return { x: 0, y: 0, w: containerW, h: containerH };
  }
  const containerRatio = containerW / containerH;
  if (Math.abs(containerRatio - contentRatio) < 0.005) {
    return { x: 0, y: 0, w: containerW, h: containerH };
  }
  if (containerRatio > contentRatio) {
    const h = containerH;
    const w = h * contentRatio;
    return { x: (containerW - w) / 2, y: 0, w, h };
  }
  const w = containerW;
  const h = w / contentRatio;
  return { x: 0, y: (containerH - h) / 2, w, h };
}

function drawBackgroundPhoto(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  image: HTMLImageElement,
  crop: BackgroundCrop | null,
  filter?: ImageFilterSettings | null,
  highQuality = false,
) {
  const imgW = image.naturalWidth || image.width;
  const imgH = image.naturalHeight || image.height;
  if (imgW <= 0 || imgH <= 0) return;

  const activeCrop: BackgroundCrop = crop ?? {
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    rotation: 0,
  };

  const sx = Math.max(0, activeCrop.x * imgW);
  const sy = Math.max(0, activeCrop.y * imgH);
  const sw = Math.max(1, Math.min(imgW - sx, activeCrop.width * imgW));
  const sh = Math.max(1, Math.min(imgH - sy, activeCrop.height * imgH));

  ctx.save();
  ctx.translate(width / 2, height / 2);
  if (activeCrop.flipX) {
    ctx.scale(-1, 1);
  }
  if (activeCrop.rotation) {
    ctx.rotate((activeCrop.rotation * Math.PI) / 180);
  }

  // Determine effective target box after 90/270 rotation
  const normRot = ((Math.round(activeCrop.rotation) % 360) + 360) % 360;
  const swapped = normRot === 90 || normRot === 270;
  const targetW = swapped ? height : width;
  const targetH = swapped ? width : height;

  // Contain-fit whole photo (or user-cropped region) preserving exact original proportions
  const scale = Math.min(targetW / sw, targetH / sh);
  const drawW = sw * scale;
  const drawH = sh * scale;

  const fisheyeStrength = getEffectiveFisheyeStrength(filter);
  const warped =
    fisheyeStrength > 0.005
      ? getFisheyeWarpedSource(
          image,
          sx,
          sy,
          sw,
          sh,
          fisheyeStrength,
          highQuality ? 1440 : 720,
        )
      : null;

  const filterCss = buildCanvasFilterCss(filter);
  if ('filter' in ctx) {
    ctx.filter = filterCss;
  }
  if (warped) {
    ctx.drawImage(warped, -drawW / 2, -drawH / 2, drawW, drawH);
  } else {
    ctx.drawImage(image, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH);
  }
  if ('filter' in ctx) {
    ctx.filter = 'none';
  }
  drawWarmthTintOverlay(ctx, -drawW / 2, -drawH / 2, drawW, drawH, filter);
  ctx.restore();
}

function drawStroke(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  stroke: StrokeObject,
) {
  if (stroke.points.length === 0) return;
  const box = getStrokeLocalCenterAndSize(stroke);

  ctx.save();
  const cxPx = (box.baseCx + stroke.x) * width;
  const cyPx = (box.baseCy + stroke.y) * height;
  ctx.translate(cxPx, cyPx);
  if (stroke.rotation) {
    ctx.rotate((stroke.rotation * Math.PI) / 180);
  }
  ctx.scale(stroke.scale, stroke.scale);
  ctx.translate(-box.baseCx * width, -box.baseCy * height);

  const basePx = Math.max(1.5, stroke.size * width);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const drawSmoothPath = () => {
    ctx.beginPath();
    const first = stroke.points[0]!;
    ctx.moveTo(first.x * width, first.y * height);

    if (stroke.points.length === 1) {
      ctx.lineTo(first.x * width + 0.1, first.y * height + 0.1);
      return;
    }

    for (let i = 1; i < stroke.points.length - 1; i += 1) {
      const curr = stroke.points[i]!;
      const next = stroke.points[i + 1]!;
      const midX = ((curr.x + next.x) / 2) * width;
      const midY = ((curr.y + next.y) / 2) * height;
      ctx.quadraticCurveTo(curr.x * width, curr.y * height, midX, midY);
    }

    const last = stroke.points[stroke.points.length - 1]!;
    ctx.lineTo(last.x * width, last.y * height);
  };

  switch (stroke.brush as BrushStyle) {
    case 'highlighter': {
      ctx.globalAlpha = Math.min(stroke.opacity, 0.34);
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = basePx * 2.5;
      ctx.lineCap = 'butt';
      drawSmoothPath();
      ctx.stroke();
      break;
    }

    case 'marker': {
      ctx.globalAlpha = Math.min(stroke.opacity, 0.84);
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = basePx * 1.45;
      drawSmoothPath();
      ctx.stroke();
      break;
    }

    case 'neon': {
      ctx.globalAlpha = stroke.opacity;
      ctx.strokeStyle = stroke.color;
      ctx.shadowColor = stroke.color;
      ctx.shadowBlur = basePx * 2.2;
      ctx.lineWidth = basePx * 1.4;
      drawSmoothPath();
      ctx.stroke();

      // Bright luminous core
      ctx.shadowBlur = basePx * 0.8;
      ctx.strokeStyle = '#ffffff';
      ctx.globalAlpha = Math.min(1, stroke.opacity * 0.9);
      ctx.lineWidth = Math.max(1.2, basePx * 0.45);
      drawSmoothPath();
      ctx.stroke();
      break;
    }

    case 'calligraphy': {
      ctx.globalAlpha = stroke.opacity;
      ctx.strokeStyle = stroke.color;
      for (let i = 1; i < stroke.points.length; i += 1) {
        const prev = stroke.points[i - 1]!;
        const curr = stroke.points[i]!;
        const dx = (curr.x - prev.x) * width;
        const dy = (curr.y - prev.y) * height;
        const angle = Math.atan2(dy, dx);
        // Classic 45-degree nib modulation + pressure
        const nibFactor = 0.35 + Math.abs(Math.sin(angle - Math.PI / 4)) * 1.15;
        const pressure = curr.pressure ?? 0.5;
        const pressureFactor = 0.65 + pressure * 0.7;
        ctx.lineWidth = Math.max(1.2, basePx * nibFactor * pressureFactor);
        ctx.beginPath();
        ctx.moveTo(prev.x * width, prev.y * height);
        ctx.lineTo(curr.x * width, curr.y * height);
        ctx.stroke();
      }
      if (stroke.points.length === 1) {
        const p = stroke.points[0]!;
        ctx.fillStyle = stroke.color;
        ctx.beginPath();
        ctx.arc(p.x * width, p.y * height, basePx * 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'pen':
    default: {
      ctx.globalAlpha = stroke.opacity;
      ctx.strokeStyle = stroke.color;
      const hasPressureVariation = stroke.points.some(
        (p) => p.pressure !== undefined && Math.abs(p.pressure - 0.5) > 0.08,
      );
      if (hasPressureVariation && stroke.points.length > 1) {
        for (let i = 1; i < stroke.points.length; i += 1) {
          const prev = stroke.points[i - 1]!;
          const curr = stroke.points[i]!;
          const p = curr.pressure ?? 0.5;
          ctx.lineWidth = Math.max(1.2, basePx * (0.55 + p * 0.9));
          ctx.beginPath();
          ctx.moveTo(prev.x * width, prev.y * height);
          ctx.lineTo(curr.x * width, curr.y * height);
          ctx.stroke();
        }
      } else {
        ctx.lineWidth = basePx;
        drawSmoothPath();
        ctx.stroke();
      }
      break;
    }
  }

  ctx.restore();
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  shape: ShapeObject,
) {
  const xPx = shape.x * width;
  const yPx = shape.y * height;
  const wPx = shape.width * width;
  const hPx = shape.height * height;
  const cx = xPx + wPx / 2;
  const cy = yPx + hPx / 2;
  const linePx = Math.max(2, shape.strokeWidth * width);

  ctx.save();
  ctx.translate(cx, cy);
  if (shape.rotation) {
    ctx.rotate((shape.rotation * Math.PI) / 180);
  }
  ctx.strokeStyle = shape.color;
  ctx.lineWidth = linePx;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const left = -wPx / 2;
  const top = -hPx / 2;

  switch (shape.shapeKind) {
    case 'rect': {
      const rx = Math.min(left, left + wPx);
      const ry = Math.min(top, top + hPx);
      const rw = Math.abs(wPx);
      const rh = Math.abs(hPx);
      drawRoundedRect(ctx, rx, ry, rw, rh, Math.min(18, Math.min(rw, rh) * 0.14));
      if (shape.fillColor) {
        ctx.fillStyle = shape.fillColor;
        ctx.fill();
      }
      ctx.stroke();
      break;
    }

    case 'ellipse': {
      ctx.beginPath();
      ctx.ellipse(0, 0, Math.abs(wPx) / 2, Math.abs(hPx) / 2, 0, 0, Math.PI * 2);
      if (shape.fillColor) {
        ctx.fillStyle = shape.fillColor;
        ctx.fill();
      }
      ctx.stroke();
      break;
    }

    case 'line': {
      ctx.beginPath();
      ctx.moveTo(left, top);
      ctx.lineTo(left + wPx, top + hPx);
      ctx.stroke();
      break;
    }

    case 'arrow': {
      const x1 = left;
      const y1 = top;
      const x2 = left + wPx;
      const y2 = top + hPx;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(linePx * 3.4, 16);
      const spread = Math.PI / 6.5;

      ctx.beginPath();
      ctx.moveTo(
        x2 - headLen * Math.cos(angle - spread),
        y2 - headLen * Math.sin(angle - spread),
      );
      ctx.lineTo(x2, y2);
      ctx.lineTo(
        x2 - headLen * Math.cos(angle + spread),
        y2 - headLen * Math.sin(angle + spread),
      );
      ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

function drawTextObject(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: TextObject,
) {
  ctx.save();
  ctx.translate(text.x * width, text.y * height);
  if (text.rotation) {
    ctx.rotate((text.rotation * Math.PI) / 180);
  }
  ctx.scale(text.scale, text.scale);

  const fontPx = Math.max(14, text.fontSize * width);
  ctx.font = getFontCss(text.fontFamily, fontPx);
  ctx.textBaseline = 'middle';
  ctx.textAlign = text.align;

  // FE-06: Word-wrap long text automatically so captions stay inside the canvas and
  // Left / Center / Right alignment visibly shifts lines cleanly (even on single-paragraph input).
  const maxWrapWidth = Math.max(fontPx * 4, (width * 0.86) / Math.max(0.25, text.scale));
  const rawParagraphs = text.content.split('\n');
  const lines: string[] = [];
  for (const para of rawParagraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (current && ctx.measureText(candidate).width > maxWrapWidth) {
        lines.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    if (current) lines.push(current);
  }
  if (lines.length === 0) lines.push('');

  const lineHeight = fontPx * 1.28;
  const maxWidth = Math.max(
    ...lines.map((line) => ctx.measureText(line).width),
    fontPx,
  );
  const totalHeight = lines.length * lineHeight;

  if (text.backgroundColor) {
    const padX = fontPx * 0.48;
    const padY = fontPx * 0.3;
    ctx.fillStyle = text.backgroundColor;
    drawRoundedRect(
      ctx,
      -maxWidth / 2 - padX,
      -totalHeight / 2 - padY,
      maxWidth + padX * 2,
      totalHeight + padY * 2,
      fontPx * 0.36,
    );
    ctx.fill();
  }

  ctx.fillStyle = text.color;
  if (!text.backgroundColor) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
    ctx.shadowBlur = fontPx * 0.18;
    ctx.shadowOffsetY = fontPx * 0.04;
  }

  const xAnchor =
    text.align === 'left'
      ? -maxWidth / 2
      : text.align === 'right'
        ? maxWidth / 2
        : 0;

  lines.forEach((line, idx) => {
    const y = -totalHeight / 2 + lineHeight * (idx + 0.5);
    ctx.fillText(line, xAnchor, y);
  });

  ctx.restore();
}

function drawEmojiOrSticker(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  obj: EmojiStickerObject,
) {
  ctx.save();
  ctx.translate(obj.x * width, obj.y * height);
  if (obj.rotation) {
    ctx.rotate((obj.rotation * Math.PI) / 180);
  }
  ctx.scale(obj.scale, obj.scale);

  if (obj.type === 'emoji') {
    const fontPx = Math.max(24, width * 0.11);
    ctx.font = `${fontPx}px ${EMOJI_FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(obj.value, 0, 0);
    ctx.restore();
    return;
  }

  const preset = STICKER_MAP.get(obj.value) ?? {
    key: obj.value,
    label: obj.value.replace(/^sticker:/, '').toUpperCase(),
    emoji: '✨',
    bg: '#ffffff',
    fg: '#141517',
    border: '#d4d4d8',
  };

  const pillW = width * 0.34;
  const pillH = width * 0.105;
  const radius = pillH / 2;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.16)';
  ctx.shadowBlur = width * 0.025;
  ctx.shadowOffsetY = width * 0.008;

  ctx.fillStyle = preset.bg;
  drawRoundedRect(ctx, -pillW / 2, -pillH / 2, pillW, pillH, radius);
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = preset.border;
  ctx.lineWidth = Math.max(1.5, width * 0.004);
  ctx.stroke();

  const labelPx = Math.max(11, width * 0.031);
  ctx.font = `700 ${labelPx}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", ${EMOJI_FONT_FAMILY}`;
  ctx.fillStyle = preset.fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${preset.emoji}  ${preset.label}`, 0, 1);

  ctx.restore();
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidthPx: number,
): string[] {
  const result: string[] = [];
  const paragraphs = text.split('\n');
  for (const para of paragraphs) {
    if (!para) {
      result.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidthPx || !current) {
        current = candidate;
      } else {
        result.push(current);
        current = word;
      }
    }
    if (current) result.push(current);
  }
  return result;
}

function drawImageObject(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  obj: ImageCanvasObject,
  assetImages?: ReadonlyMap<string, HTMLImageElement>,
  highQuality = false,
) {
  const wPx = Math.max(16, Math.abs(obj.width) * width);
  const hPx = Math.max(16, Math.abs(obj.height) * height);
  const cx = (obj.x + obj.width / 2) * width;
  const cy = (obj.y + obj.height / 2) * height;
  const radius = Math.max(0, Math.min(0.5, obj.borderRadius)) * Math.min(wPx, hPx);

  ctx.save();
  ctx.translate(cx, cy);
  if (obj.rotation) {
    ctx.rotate((obj.rotation * Math.PI) / 180);
  }
  ctx.globalAlpha = Math.max(0.1, Math.min(1, obj.opacity));

  // Subtle card elevation shadow
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.2)';
  ctx.shadowBlur = Math.max(8, width * 0.02);
  ctx.shadowOffsetY = Math.max(3, width * 0.008);
  ctx.fillStyle = '#f2f2f4';
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.fill();
  ctx.restore();

  // Clip image cleanly inside its rounded frame
  ctx.save();
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.clip();

  const img = assetImages?.get(obj.assetId);
  if (img && (img.naturalWidth || img.width) > 0) {
    const imgW = img.naturalWidth || img.width;
    const imgH = img.naturalHeight || img.height;
    const scale =
      obj.fit === 'contain'
        ? Math.min(wPx / imgW, hPx / imgH)
        : Math.max(wPx / imgW, hPx / imgH);
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    const fisheyeStrength = getEffectiveFisheyeStrength(obj.filter);
    const warped =
      fisheyeStrength > 0.005
        ? getFisheyeWarpedSource(
            img,
            0,
            0,
            imgW,
            imgH,
            fisheyeStrength,
            highQuality ? 1024 : 512,
          )
        : null;
    const filterCss = buildCanvasFilterCss(obj.filter);
    if ('filter' in ctx) {
      ctx.filter = filterCss;
    }
    ctx.drawImage(warped ?? img, -drawW / 2, -drawH / 2, drawW, drawH);
    if ('filter' in ctx) {
      ctx.filter = 'none';
    }
    drawWarmthTintOverlay(ctx, -drawW / 2, -drawH / 2, drawW, drawH, obj.filter);
  } else {
    ctx.fillStyle = '#ebebf0';
    ctx.fillRect(-wPx / 2, -hPx / 2, wPx, hPx);
    ctx.fillStyle = '#8e8e93';
    ctx.font = `600 ${Math.max(11, Math.min(18, wPx * 0.09))}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Photo', 0, 0);
  }
  ctx.restore();

  // Crisp subtle frame hairline
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
  ctx.lineWidth = Math.max(1, width * 0.0025);
  ctx.stroke();

  ctx.restore();
}

function drawStickyNoteObject(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  obj: StickyCanvasObject,
  assetImages?: ReadonlyMap<string, HTMLImageElement>,
) {
  const theme = STICKY_THEME_PALETTE[obj.colorTheme] ?? STICKY_THEME_PALETTE.cream;
  const wPx = Math.max(48, Math.abs(obj.width) * width);
  const hPx = Math.max(48, Math.abs(obj.height) * height);
  const cx = (obj.x + obj.width / 2) * width;
  const cy = (obj.y + obj.height / 2) * height;
  const radius = Math.min(24, Math.min(wPx, hPx) * 0.085);

  ctx.save();
  ctx.translate(cx, cy);
  if (obj.rotation) {
    ctx.rotate((obj.rotation * Math.PI) / 180);
  }

  // Realistic paper drop shadow + card fill
  ctx.save();
  ctx.shadowColor = theme.shadowColor;
  ctx.shadowBlur = Math.max(10, width * 0.028);
  ctx.shadowOffsetY = Math.max(4, width * 0.011);
  ctx.fillStyle = obj.backgroundColor ?? theme.bg;
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.fill();
  ctx.restore();

  // Subtle paper border
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = Math.max(1.2, width * 0.0025);
  ctx.stroke();

  // Optional decorative top pin dot
  if (obj.pinned) {
    const pinR = Math.max(4, Math.min(9, Math.min(wPx, hPx) * 0.036));
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.25)';
    ctx.shadowBlur = pinR * 0.8;
    ctx.shadowOffsetY = pinR * 0.3;
    ctx.fillStyle = theme.pinColor;
    ctx.beginPath();
    ctx.arc(0, -hPx / 2 + pinR * 2.1, pinR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Clip all interior note contents (title, wrapped text, image, local doodles) inside the note card
  ctx.save();
  drawRoundedRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, radius);
  ctx.clip();

  const padX = Math.max(10, wPx * 0.09);
  const padTop = obj.pinned ? Math.max(20, hPx * 0.14) : Math.max(12, hPx * 0.09);
  const padBottom = Math.max(10, hPx * 0.08);
  const innerW = Math.max(20, wPx - padX * 2);
  const innerH = Math.max(20, hPx - padTop - padBottom);
  let cursorY = -hPx / 2 + padTop;

  const ink = obj.textColor ?? theme.ink;
  const xAnchor =
    obj.align === 'center'
      ? 0
      : obj.align === 'right'
        ? wPx / 2 - padX
        : -wPx / 2 + padX;

  if (obj.title.trim()) {
    const titlePx = Math.max(11, Math.min(26, obj.fontSize * width * 0.78));
    ctx.font = `700 ${titlePx}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif`;
    ctx.fillStyle = theme.mutedInk;
    ctx.textAlign = obj.align;
    ctx.textBaseline = 'top';
    ctx.fillText(obj.title.trim(), xAnchor, cursorY, innerW);
    cursorY += titlePx * 1.45;
  }

  if (obj.content.trim()) {
    const bodyPx = Math.max(12, obj.fontSize * width);
    ctx.font = getFontCss(obj.fontFamily, bodyPx);
    ctx.fillStyle = ink;
    ctx.textAlign = obj.align;
    ctx.textBaseline = 'top';
    const lineH = bodyPx * 1.3;
    const lines = wrapTextLines(ctx, obj.content, innerW);
    const maxBottom = hPx / 2 - padBottom;
    for (const line of lines) {
      if (cursorY + lineH * 0.5 > maxBottom) break;
      ctx.fillText(line, xAnchor, cursorY, innerW);
      cursorY += lineH;
    }
  }

  if (obj.imageAssetId) {
    const img = assetImages?.get(obj.imageAssetId);
    const availH = Math.max(24, hPx / 2 - padBottom - cursorY);
    if (img && (img.naturalWidth || img.width) > 0 && availH >= 24) {
      const imgW = img.naturalWidth || img.width;
      const imgH = img.naturalHeight || img.height;
      const scale = Math.min(innerW / imgW, availH / imgH);
      const dw = imgW * scale;
      const dh = imgH * scale;
      ctx.save();
      drawRoundedRect(ctx, -dw / 2, cursorY + 4, dw, dh, 8);
      ctx.clip();
      ctx.drawImage(img, -dw / 2, cursorY + 4, dw, dh);
      ctx.restore();
    }
  }

  // Render local freehand doodles in the sticky note's normalized 0..1 box
  if (obj.doodleStrokes && obj.doodleStrokes.length > 0) {
    ctx.save();
    ctx.translate(-wPx / 2 + padX, -hPx / 2 + padTop);
    for (const stroke of obj.doodleStrokes) {
      if (!stroke.deleted) {
        drawStroke(ctx, innerW, innerH, stroke);
      }
    }
    ctx.restore();
  }

  ctx.restore();
  ctx.restore();
}

function drawPhoneSafeZones(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
) {
  ctx.save();
  const zones = [
    PHONE_SAFE_ZONES.statusBar,
    PHONE_SAFE_ZONES.lockClock,
    PHONE_SAFE_ZONES.homeDock,
  ];
  const fontPx = Math.max(10, width * 0.028);
  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (const z of zones) {
    const x = z.x * width;
    const y = z.y * height;
    const w = z.width * width;
    const h = z.height * height;

    ctx.fillStyle = 'rgba(0, 113, 227, 0.08)';
    drawRoundedRect(ctx, x, y, w, h, 10);
    ctx.fill();

    ctx.strokeStyle = 'rgba(0, 113, 227, 0.45)';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(0, 113, 227, 0.8)';
    ctx.fillText(z.label, x + w / 2, y + h / 2);
  }
  ctx.restore();
}

function drawSelectionOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  obj: CanvasObject,
) {
  const aspectRatio = width / height;
  const bounds = getObjectBounds(obj, aspectRatio);
  const cxPx = bounds.cx * width;
  const cyPx = bounds.cy * height;
  const wPx = bounds.width * width;
  const hPx = bounds.height * height;

  ctx.save();
  ctx.translate(cxPx, cyPx);
  if (bounds.rotation) {
    ctx.rotate((bounds.rotation * Math.PI) / 180);
  }

  ctx.strokeStyle = '#0071e3';
  ctx.lineWidth = 1.75;
  ctx.setLineDash([5, 4]);
  ctx.strokeRect(-wPx / 2, -hPx / 2, wPx, hPx);
  ctx.setLineDash([]);

  // Rotate handle stem + knob above top-center
  const rotOffset = Math.max(22, 0.055 * width);
  ctx.beginPath();
  ctx.moveTo(0, -hPx / 2);
  ctx.lineTo(0, -hPx / 2 - rotOffset);
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#0071e3';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, -hPx / 2 - rotOffset, 6.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Resize handle at bottom-right corner
  ctx.beginPath();
  ctx.arc(wPx / 2, hPx / 2, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = '#0071e3';
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.restore();
}

export interface RenderOptions {
  backgroundImage: HTMLImageElement | null;
  assetImages?: ReadonlyMap<string, HTMLImageElement>;
  activePreviewObject?: CanvasObject | null;
  remoteLiveStrokes?: StrokeObject[];
  selectedObjectId?: string | null;
  backgroundFill?: string;
  showPhoneSafeZones?: boolean;
  highQuality?: boolean;
}

export function renderCanvasToContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  state: CanvasState,
  options: RenderOptions,
): void {
  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // Clean paper/canvas backdrop (honors blank canvas black/white color; black behind photos)
  const backdrop =
    options.backgroundFill ??
    state.backgroundColor ??
    (options.backgroundImage ? '#000000' : '#ffffff');
  ctx.fillStyle = backdrop;
  ctx.fillRect(0, 0, width, height);

  // When a photo is loaded, lock photo + drawings into one proportion-preserving rect so nothing stretches or shifts
  const fitted = options.backgroundImage
    ? computeContainedRect(
        width,
        height,
        computeEffectivePhotoRatio(options.backgroundImage, state.backgroundCrop),
      )
    : { x: 0, y: 0, w: width, h: height };

  ctx.save();
  if (fitted.x !== 0 || fitted.y !== 0) {
    ctx.translate(fitted.x, fitted.y);
  }
  const renderW = fitted.w;
  const renderH = fitted.h;

  if (options.backgroundImage) {
    drawBackgroundPhoto(
      ctx,
      renderW,
      renderH,
      options.backgroundImage,
      state.backgroundCrop,
      state.backgroundFilter ?? null,
      Boolean(options.highQuality),
    );
  }

  const objects = getVisibleCanvasObjects(state);
  const allToDraw: CanvasObject[] = [...objects];
  if (options.remoteLiveStrokes && options.remoteLiveStrokes.length > 0) {
    allToDraw.push(...options.remoteLiveStrokes);
  }
  if (options.activePreviewObject) {
    allToDraw.push(options.activePreviewObject);
  }

  for (const obj of allToDraw) {
    switch (obj.type) {
      case 'stroke':
        drawStroke(ctx, renderW, renderH, obj);
        break;
      case 'shape':
        drawShape(ctx, renderW, renderH, obj);
        break;
      case 'text':
        drawTextObject(ctx, renderW, renderH, obj);
        break;
      case 'emoji':
      case 'sticker':
        drawEmojiOrSticker(ctx, renderW, renderH, obj);
        break;
      case 'image':
        drawImageObject(
          ctx,
          renderW,
          renderH,
          obj,
          options.assetImages,
          Boolean(options.highQuality),
        );
        break;
      case 'sticky_note':
        drawStickyNoteObject(ctx, renderW, renderH, obj, options.assetImages);
        break;
    }
  }

  if (options.showPhoneSafeZones) {
    drawPhoneSafeZones(ctx, renderW, renderH);
  }

  if (options.selectedObjectId) {
    const selected = state.objects[options.selectedObjectId];
    if (selected && !selected.deleted) {
      drawSelectionOverlay(ctx, renderW, renderH, selected);
    }
  }

  ctx.restore();
  ctx.restore();
}

export async function exportCanvasToPngBlob(
  state: CanvasState,
  aspectRatio: CanvasAspectRatio,
  backgroundImage: HTMLImageElement | null,
  assetImages?: ReadonlyMap<string, HTMLImageElement>,
): Promise<Blob> {
  await ensureEmojiFontLoaded();
  const spec = ASPECT_SPECS[aspectRatio];
  let exportWidth = spec.exportWidth;
  let exportHeight = spec.exportHeight;
  if (backgroundImage && (backgroundImage.naturalWidth || backgroundImage.width) > 0) {
    const photoRatio = computeEffectivePhotoRatio(backgroundImage, state.backgroundCrop);
    const maxEdge = 1920;
    if (photoRatio >= 1) {
      exportWidth = maxEdge;
      exportHeight = Math.max(320, Math.round(maxEdge / photoRatio));
    } else {
      exportHeight = maxEdge;
      exportWidth = Math.max(320, Math.round(maxEdge * photoRatio));
    }
  }

  const offscreen = document.createElement('canvas');
  offscreen.width = exportWidth;
  offscreen.height = exportHeight;
  const ctx = offscreen.getContext('2d');
  if (!ctx) {
    throw new Error('2D canvas rendering context is unavailable');
  }

  renderCanvasToContext(ctx, exportWidth, exportHeight, state, {
    backgroundImage,
    assetImages,
    backgroundFill: state.backgroundColor ?? (backgroundImage ? '#000000' : '#ffffff'),
    selectedObjectId: null,
    showPhoneSafeZones: false,
    highQuality: true,
  });

  return new Promise<Blob>((resolve, reject) => {
    offscreen.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Failed to encode high-resolution PNG'));
        }
      },
      'image/png',
      1,
    );
  });
}
