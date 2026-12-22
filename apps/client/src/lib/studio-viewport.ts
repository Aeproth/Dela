export const MIN_STUDIO_ZOOM = 1;
export const MAX_STUDIO_ZOOM = 6;
export const ZOOM_SNAP_EPSILON = 0.01;
export const MAX_CANVAS_RENDER_PIXELS = 4_200_000;

export interface StudioViewportState {
  zoom: number;
  panX: number;
  panY: number;
}

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export const DEFAULT_STUDIO_VIEWPORT: StudioViewportState = {
  zoom: 1,
  panX: 0,
  panY: 0,
};

export function isViewportZoomed(vp: StudioViewportState): boolean {
  return vp.zoom > MIN_STUDIO_ZOOM + ZOOM_SNAP_EPSILON;
}

/**
 * Clamps zoom and pan cleanly inside the canvas frame bounds `[W*(1-zoom), 0]` x `[H*(1-zoom), 0]`
 * so every pixel of the photo from (0,0) to (1,1) is reachable while zoomed, the image never
 * drifts off-screen, and zooming back out to ~1x snaps cleanly to centered `(1, 0, 0)`.
 */
export function clampStudioViewport(
  next: StudioViewportState,
  baseWidth: number,
  baseHeight: number,
): StudioViewportState {
  const safeW = Math.max(1, baseWidth);
  const safeH = Math.max(1, baseHeight);
  const rawZoom = Number.isFinite(next.zoom) ? next.zoom : MIN_STUDIO_ZOOM;
  const clampedZoom = Math.max(MIN_STUDIO_ZOOM, Math.min(MAX_STUDIO_ZOOM, rawZoom));

  if (clampedZoom <= MIN_STUDIO_ZOOM + ZOOM_SNAP_EPSILON) {
    return DEFAULT_STUDIO_VIEWPORT;
  }

  const minPanX = safeW * (1 - clampedZoom);
  const minPanY = safeH * (1 - clampedZoom);
  const panX = Number.isFinite(next.panX)
    ? Math.max(minPanX, Math.min(0, next.panX))
    : 0;
  const panY = Number.isFinite(next.panY)
    ? Math.max(minPanY, Math.min(0, next.panY))
    : 0;

  return {
    zoom: Number(clampedZoom.toFixed(4)),
    panX: Number(panX.toFixed(2)),
    panY: Number(panY.toFixed(2)),
  };
}

/**
 * Converts a screen/client coordinate `(clientX, clientY)` to normalized `[0..1]` image space
 * accounting for the active CSS transform `translate3d(panX, panY, 0) scale(zoom)` with
 * `transform-origin: 0 0` inside the untransformed `anchorRect`.
 */
export function screenToNormalized(
  clientX: number,
  clientY: number,
  anchorRect: ViewportRect,
  viewport: StudioViewportState,
): { nx: number; ny: number } {
  const w = Math.max(1, anchorRect.width);
  const h = Math.max(1, anchorRect.height);
  const zoom = Math.max(MIN_STUDIO_ZOOM, viewport.zoom);
  const localX = clientX - anchorRect.left;
  const localY = clientY - anchorRect.top;
  const unzoomedX = (localX - viewport.panX) / zoom;
  const unzoomedY = (localY - viewport.panY) / zoom;
  const rawNx = unzoomedX / w;
  const rawNy = unzoomedY / h;
  return {
    nx: Number.isFinite(rawNx) ? Math.max(-0.25, Math.min(1.25, rawNx)) : 0.5,
    ny: Number.isFinite(rawNy) ? Math.max(-0.25, Math.min(1.25, rawNy)) : 0.5,
  };
}

/**
 * Inverse of `screenToNormalized` — converts a normalized `[0..1]` image point back to
 * untransformed anchor-local pixels `(ax, ay)` under the current viewport zoom & pan.
 */
export function normalizedToAnchorLocal(
  nx: number,
  ny: number,
  baseWidth: number,
  baseHeight: number,
  viewport: StudioViewportState,
): ScreenPoint {
  return {
    x: viewport.panX + nx * baseWidth * viewport.zoom,
    y: viewport.panY + ny * baseHeight * viewport.zoom,
  };
}

/**
 * Instagram-style two-finger pinch-to-zoom + simultaneous two-finger pan.
 * Anchors the exact image point located under the previous finger midpoint so that
 * targeted detail stays directly beneath the user's fingers as they pinch and pan.
 */
export function applyPinchPan(
  current: StudioViewportState,
  prevA: ScreenPoint,
  prevB: ScreenPoint,
  nextA: ScreenPoint,
  nextB: ScreenPoint,
  anchorRect: ViewportRect,
): StudioViewportState {
  const prevMidX = (prevA.x + prevB.x) / 2 - anchorRect.left;
  const prevMidY = (prevA.y + prevB.y) / 2 - anchorRect.top;
  const nextMidX = (nextA.x + nextB.x) / 2 - anchorRect.left;
  const nextMidY = (nextA.y + nextB.y) / 2 - anchorRect.top;

  const prevDist = Math.max(8, Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y));
  const nextDist = Math.max(8, Math.hypot(nextB.x - nextA.x, nextB.y - nextA.y));
  const scaleFactor = nextDist / prevDist;

  const targetZoom = Math.max(
    MIN_STUDIO_ZOOM,
    Math.min(MAX_STUDIO_ZOOM, current.zoom * scaleFactor),
  );

  // Image point under previous midpoint in unzoomed anchor pixels
  const imgX = (prevMidX - current.panX) / current.zoom;
  const imgY = (prevMidY - current.panY) / current.zoom;

  const nextPanX = nextMidX - imgX * targetZoom;
  const nextPanY = nextMidY - imgY * targetZoom;

  return clampStudioViewport(
    { zoom: targetZoom, panX: nextPanX, panY: nextPanY },
    anchorRect.width,
    anchorRect.height,
  );
}

/**
 * Zooms smoothly around a single focal point (used by Windows/macOS trackpad pinch and Ctrl+Wheel).
 */
export function applyFocalZoom(
  current: StudioViewportState,
  focalClientX: number,
  focalClientY: number,
  zoomMultiplier: number,
  anchorRect: ViewportRect,
): StudioViewportState {
  const focalX = focalClientX - anchorRect.left;
  const focalY = focalClientY - anchorRect.top;
  const targetZoom = Math.max(
    MIN_STUDIO_ZOOM,
    Math.min(MAX_STUDIO_ZOOM, current.zoom * zoomMultiplier),
  );
  const imgX = (focalX - current.panX) / current.zoom;
  const imgY = (focalY - current.panY) / current.zoom;
  return clampStudioViewport(
    {
      zoom: targetZoom,
      panX: focalX - imgX * targetZoom,
      panY: focalY - imgY * targetZoom,
    },
    anchorRect.width,
    anchorRect.height,
  );
}

/**
 * Translates the zoomed canvas smoothly by `(deltaX, deltaY)` CSS pixels (e.g. two-finger
 * trackpad scroll pan or middle-button drag while zoomed in).
 */
export function applyPanDelta(
  current: StudioViewportState,
  deltaX: number,
  deltaY: number,
  baseWidth: number,
  baseHeight: number,
): StudioViewportState {
  if (!isViewportZoomed(current)) return DEFAULT_STUDIO_VIEWPORT;
  return clampStudioViewport(
    {
      zoom: current.zoom,
      panX: current.panX + deltaX,
      panY: current.panY + deltaY,
    },
    baseWidth,
    baseHeight,
  );
}

/**
 * Computes a crisp yet memory-bounded backing-store render scale for the interactive canvas
 * so zoomed-in details stay sharp without exceeding mobile GPU texture limits or degrading
 * the original unzoomed export resolution.
 */
export function computeSharpCanvasScale(
  baseWidth: number,
  baseHeight: number,
  devicePixelRatio: number,
  zoom: number,
): number {
  const dpr = Math.max(1, Math.min(2, devicePixelRatio || 1));
  const desired = Math.min(4, dpr * Math.min(Math.max(1, zoom), 2.5));
  const safeArea = Math.max(1, baseWidth * baseHeight);
  const maxByBudget = Math.sqrt(MAX_CANVAS_RENDER_PIXELS / safeArea);
  return Math.max(1, Math.min(desired, maxByBudget));
}
