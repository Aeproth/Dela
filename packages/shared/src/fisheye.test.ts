import { describe, expect, it } from 'vitest';
import {
  applyFisheyeToRgba,
  clampFisheyeStrength,
  formatTempWallpaperCountdown,
  mapFisheyeDestToSource,
} from './fisheye.js';

describe('Optical Fisheye distortion engine & countdown formatting', () => {
  it('returns identity coordinates at strength 0 and increasingly strong convex bulge from 25% to 100%', () => {
    expect(clampFisheyeStrength(undefined)).toBe(0);
    expect(clampFisheyeStrength(-0.5)).toBe(0);
    expect(clampFisheyeStrength(1.8)).toBe(1);

    const w = 100;
    const h = 100;
    const cx = 49.5;
    // Center pixel remains invariant at every strength
    for (const s of [0, 0.25, 0.5, 0.75, 1]) {
      const center = mapFisheyeDestToSource(cx, cx, w, h, s);
      expect(center.srcX).toBeCloseTo(cx, 3);
      expect(center.srcY).toBeCloseTo(cx, 3);
    }

    // Mid-radius sample moves monotonically closer to center (convex magnification) as strength rises
    const p0 = mapFisheyeDestToSource(75, 50, w, h, 0);
    const p25 = mapFisheyeDestToSource(75, 50, w, h, 0.25);
    const p50 = mapFisheyeDestToSource(75, 50, w, h, 0.5);
    const p75 = mapFisheyeDestToSource(75, 50, w, h, 0.75);
    const p100 = mapFisheyeDestToSource(75, 50, w, h, 1.0);

    expect(p0.srcX).toBeCloseTo(75, 3);
    expect(p25.srcX).toBeLessThan(p0.srcX);
    expect(p50.srcX).toBeLessThan(p25.srcX);
    expect(p75.srcX).toBeLessThan(p50.srcX);
    expect(p100.srcX).toBeLessThan(p75.srcX);
    expect(p100.srcX).toBeGreaterThan(cx);
  });

  it('distorts an RGBA checkerboard non-destructively while preserving original buffer', () => {
    const w = 64;
    const h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const inCenter = Math.hypot(x - 32, y - 32) < 10;
        src[idx] = inCenter ? 255 : 20;
        src[idx + 1] = inCenter ? 60 : 120;
        src[idx + 2] = inCenter ? 60 : 240;
        src[idx + 3] = 255;
      }
    }
    const snapshot = new Uint8ClampedArray(src);

    // At 0% strength, output equals input exactly
    const unchanged = applyFisheyeToRgba(src, w, h, 0);
    expect(unchanged).toEqual(src);

    // At 75% strength, center red circle magnifies outward significantly
    const warped = applyFisheyeToRgba(src, w, h, 0.75);
    let srcRedPixels = 0;
    let warpedRedPixels = 0;
    for (let i = 0; i < w * h * 4; i += 4) {
      if (src[i]! > 200) srcRedPixels++;
      if (warped[i]! > 200) warpedRedPixels++;
    }
    expect(warpedRedPixels).toBeGreaterThan(srcRedPixels * 1.8);
    // Original buffer must remain untouched (non-destructive)
    expect(src).toEqual(snapshot);
  });

  it('formats temporary wallpaper countdown strings clearly', () => {
    expect(formatTempWallpaperCountdown(null)).toBe('Waiting to apply');
    expect(formatTempWallpaperCountdown(0)).toBe('Reverting soon…');
    expect(formatTempWallpaperCountdown(45 * 60_000)).toBe('45 min left');
    expect(formatTempWallpaperCountdown((23 * 60 + 45) * 60_000)).toBe('23h 45m left');
    expect(formatTempWallpaperCountdown(24 * 60 * 60_000)).toBe('24h left');
  });
});
