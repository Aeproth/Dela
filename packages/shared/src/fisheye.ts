/**
 * Deterministic, cross-platform optical Fisheye distortion engine.
 *
 * Mirrors `DelaCanvasRenderer.applyFisheyeBitmap` in Android Kotlin 1:1:
 * - Radially isotropic convex lens warp (`r_src = r^(1 + 2.4 * strength)`) so circles stay
 *   circular on 9:16 portrait selfies, 1:1 frames, and 16:9 landscapes with zero black corner gaps.
 * - Precomputed 1024-entry radial LUT for fast real-time preview and low memory overhead.
 * - Bilinear RGBA sampling for smooth curves without jagged stair-stepping.
 * - Realistic subtle lens rim vignette at medium-to-extreme strength (>35%).
 */

export const FISHEYE_POWER_FACTOR = 2.4;
const LUT_SIZE = 1024;

export function clampFisheyeStrength(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(1, raw));
}

export interface FisheyeSampleCoord {
  srcX: number;
  srcY: number;
  vignette: number;
}

/**
 * Maps a single destination pixel `(x, y)` back to its source coordinate under the convex
 * optical fisheye lens distortion. Pure mathematical reference used by tests and LUT builders.
 */
export function mapFisheyeDestToSource(
  x: number,
  y: number,
  width: number,
  height: number,
  strength: number,
): FisheyeSampleCoord {
  const s = clampFisheyeStrength(strength);
  if (s <= 0.005 || width <= 1 || height <= 1) {
    return { srcX: x, srcY: y, vignette: 1 };
  }

  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;
  const maxR = Math.max(1, Math.hypot(cx, cy));
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);
  const r = Math.min(1, dist / maxR);

  const scale = r > 1e-6 ? Math.pow(r, FISHEYE_POWER_FACTOR * s) : 0;
  const srcX = Math.max(0, Math.min(width - 1, cx + dx * scale));
  const srcY = Math.max(0, Math.min(height - 1, cy + dy * scale));

  let vignette = 1;
  if (s > 0.35 && r > 0.72) {
    const rim = (r - 0.72) / 0.28;
    vignette = 1 - Math.min(0.42, (s - 0.35) * 0.62 * rim * rim);
  }

  return { srcX, srcY, vignette };
}

/**
 * Applies true convex optical Fisheye distortion to an RGBA pixel buffer using bilinear
 * interpolation and a precomputed radial LUT. Non-destructive: returns a new buffer and
 * never mutates `src`.
 */
export function applyFisheyeToRgba(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  strength: number,
): Uint8ClampedArray {
  const s = clampFisheyeStrength(strength);
  const totalBytes = width * height * 4;
  if (s <= 0.005 || width <= 1 || height <= 1 || src.length < totalBytes) {
    return new Uint8ClampedArray(src);
  }

  const dst = new Uint8ClampedArray(totalBytes);
  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;
  const maxR = Math.max(1, Math.hypot(cx, cy));
  const invMaxR = 1 / maxR;
  const power = FISHEYE_POWER_FACTOR * s;

  // Precompute 1D radial scale & vignette LUT (saves ~1M Math.pow calls on HD photos)
  const scaleLut = new Float32Array(LUT_SIZE + 1);
  const vigLut = new Float32Array(LUT_SIZE + 1);
  for (let i = 0; i <= LUT_SIZE; i++) {
    const r = i / LUT_SIZE;
    scaleLut[i] = r > 1e-6 ? Math.pow(r, power) : 0;
    if (s > 0.35 && r > 0.72) {
      const rim = (r - 0.72) / 0.28;
      vigLut[i] = 1 - Math.min(0.42, (s - 0.35) * 0.62 * rim * rim);
    } else {
      vigLut[i] = 1;
    }
  }

  const maxX = width - 1;
  const maxY = height - 1;

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const dy2 = dy * dy;
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const rNorm = Math.sqrt(dx * dx + dy2) * invMaxR;
      const lutIdx = rNorm >= 1 ? LUT_SIZE : Math.floor(rNorm * LUT_SIZE);
      const scale = scaleLut[lutIdx] ?? 1;
      const vig = vigLut[lutIdx] ?? 1;

      const fx = Math.max(0, Math.min(maxX, cx + dx * scale));
      const fy = Math.max(0, Math.min(maxY, cy + dy * scale));

      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const tx = fx - x0;
      const ty = fy - y0;
      const itx = 1 - tx;
      const ity = 1 - ty;

      const w00 = itx * ity;
      const w10 = tx * ity;
      const w01 = itx * ty;
      const w11 = tx * ty;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      const out = rowOffset + x * 4;
      const rVal =
        (src[i00]! * w00 + src[i10]! * w10 + src[i01]! * w01 + src[i11]! * w11) * vig;
      const gVal =
        (src[i00 + 1]! * w00 +
          src[i10 + 1]! * w10 +
          src[i01 + 1]! * w01 +
          src[i11 + 1]! * w11) *
        vig;
      const bVal =
        (src[i00 + 2]! * w00 +
          src[i10 + 2]! * w10 +
          src[i01 + 2]! * w01 +
          src[i11 + 2]! * w11) *
        vig;
      const aVal =
        src[i00 + 3]! * w00 +
        src[i10 + 3]! * w10 +
        src[i01 + 3]! * w01 +
        src[i11 + 3]! * w11;

      dst[out] = rVal < 0 ? 0 : rVal > 255 ? 255 : Math.round(rVal);
      dst[out + 1] = gVal < 0 ? 0 : gVal > 255 ? 255 : Math.round(gVal);
      dst[out + 2] = bVal < 0 ? 0 : bVal > 255 ? 255 : Math.round(bVal);
      dst[out + 3] = aVal < 0 ? 0 : aVal > 255 ? 255 : Math.round(aVal);
    }
  }

  return dst;
}

/**
 * Formats remaining milliseconds until a 24h temporary wallpaper reverts into a concise
 * human-readable countdown string (used identically on Web, Windows, and Android UI).
 */
export function formatTempWallpaperCountdown(remainingMs: number | null | undefined): string {
  if (remainingMs === null || remainingMs === undefined || !Number.isFinite(remainingMs)) {
    return 'Waiting to apply';
  }
  if (remainingMs <= 0) {
    return 'Reverting soon…';
  }
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) {
    return `${minutes} min left`;
  }
  if (minutes === 0) {
    return `${hours}h left`;
  }
  return `${hours}h ${minutes}m left`;
}
