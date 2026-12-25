import { getVisibleCanvasObjects } from './canvas-reducer.js';
import type {
  BackgroundCrop,
  CanvasAspectRatio,
  CanvasObject,
  CanvasState,
  ImageFilterSettings,
  StickyColorTheme,
} from './types.js';

/**
 * Canonical cross-platform rendering specification version.
 * Shared identically by:
 *   1. Pane Web & Desktop Studio (HTML5 2D Canvas)
 *   2. Android Remote Wallpaper (native Kotlin PaneCanvasRenderer)
 *   3. Android Sticky Board Home Screen Widget (native Kotlin AppWidgetProvider)
 */
export const SURFACE_RENDER_SPEC_VERSION = 1 as const;

export type SurfaceRenderTarget =
  | 'app_canvas'
  | 'android_wallpaper'
  | 'android_sticky_widget'
  | 'desktop_wallpaper';

export interface StickyThemeStyle {
  bg: string;
  border: string;
  ink: string;
  mutedInk: string;
  pinColor: string;
  shadowColor: string;
  label: string;
}

/**
 * Single source of truth for Post-it / Sticky Note theme colors across Web, Desktop, and Android.
 */
export const STICKY_THEME_PALETTE: Record<StickyColorTheme, StickyThemeStyle> = {
  cream: {
    bg: '#fff7cc',
    border: '#ebd98a',
    ink: '#2d240b',
    mutedInk: '#6d5b28',
    pinColor: '#d9483b',
    shadowColor: 'rgba(28, 22, 8, 0.22)',
    label: 'Butter',
  },
  sky: {
    bg: '#dff0ff',
    border: '#a8d1f7',
    ink: '#0f2942',
    mutedInk: '#3d6385',
    pinColor: '#0071e3',
    shadowColor: 'rgba(12, 34, 60, 0.20)',
    label: 'Sky',
  },
  rose: {
    bg: '#ffe3ec',
    border: '#f7b5c9',
    ink: '#421222',
    mutedInk: '#87435a',
    pinColor: '#e03165',
    shadowColor: 'rgba(60, 12, 28, 0.20)',
    label: 'Rose',
  },
  mint: {
    bg: '#dff8e8',
    border: '#a4dfb9',
    ink: '#123822',
    mutedInk: '#3d7052',
    pinColor: '#24944e',
    shadowColor: 'rgba(12, 48, 28, 0.20)',
    label: 'Mint',
  },
  lavender: {
    bg: '#efe5ff',
    border: '#cbb5f7',
    ink: '#291547',
    mutedInk: '#5f4685',
    pinColor: '#7c3aed',
    shadowColor: 'rgba(36, 18, 66, 0.20)',
    label: 'Lavender',
  },
  charcoal: {
    bg: '#232428',
    border: '#3f414a',
    ink: '#f5f5f7',
    mutedInk: '#a1a1aa',
    pinColor: '#ff9500',
    shadowColor: 'rgba(0, 0, 0, 0.36)',
    label: 'Charcoal',
  },
};

/**
 * Normalized 9:16 phone safe-zone guides (status bar, lock screen clock, home icon dock).
 * Displayed optionally inside Pane Studio; never rendered into exported wallpapers or widgets.
 */
export const PHONE_SAFE_ZONES = {
  statusBar: { x: 0, y: 0, width: 1, height: 0.055, label: 'Status bar' },
  lockClock: { x: 0.14, y: 0.09, width: 0.72, height: 0.16, label: 'Lock screen clock' },
  homeDock: { x: 0.06, y: 0.855, width: 0.88, height: 0.11, label: 'Home dock' },
} as const;

export interface SurfaceRenderDocument {
  specVersion: typeof SURFACE_RENDER_SPEC_VERSION;
  paneId: string;
  seq: number;
  aspectRatio: CanvasAspectRatio;
  target: SurfaceRenderTarget;
  background: {
    assetId: string | null;
    crop: BackgroundCrop | null;
    filter?: ImageFilterSettings | null;
    fillColor: string;
  };
  objects: CanvasObject[];
  referencedAssetIds: string[];
  /** SHA-256 hex digests keyed by assetId for end-to-end download integrity verification. */
  assetHashes?: Record<string, string>;
}

/**
 * Collects every authenticated image asset ID required to render a CanvasState
 * (background photograph + independent ImageCanvasObjects + StickyCanvasObject images).
 */
export function collectReferencedAssetIds(
  state: CanvasState,
  includeBackground = true,
): string[] {
  const ids = new Set<string>();
  if (includeBackground && state.backgroundAssetId) {
    ids.add(state.backgroundAssetId);
  }
  for (const obj of getVisibleCanvasObjects(state)) {
    if (obj.type === 'image' && obj.assetId) {
      ids.add(obj.assetId);
    } else if (obj.type === 'sticky_note' && obj.imageAssetId) {
      ids.add(obj.imageAssetId);
    }
  }
  return Array.from(ids);
}

/**
 * Builds the canonical, platform-independent SurfaceRenderDocument consumed by
 * Pane Studio, Android WallpaperManager, and Android Sticky Board Home Screen Widgets.
 *
 * Independent objects (sticky_note, image, stroke, shape, text, emoji, sticker) are always
 * preserved in exact z-order with normalized coordinates rather than flattened server-side.
 */
export function buildSurfaceRenderDocument(params: {
  state: CanvasState;
  aspectRatio: CanvasAspectRatio;
  target: SurfaceRenderTarget;
  seq?: number;
  backgroundFill?: string;
  assetHashes?: Record<string, string>;
}): SurfaceRenderDocument {
  const { state, aspectRatio, target } = params;
  const visible = getVisibleCanvasObjects(state);

  // Android Sticky Board Widget renders sticky notes & canvas overlays cleanly on its own board
  // without forcing the user's full-screen wallpaper photograph behind the widget.
  const includeBackground = target !== 'android_sticky_widget';
  const fillColor =
    params.backgroundFill ??
    (target === 'android_sticky_widget'
      ? '#f7f7f5'
      : state.backgroundColor ?? (state.backgroundAssetId ? '#000000' : '#ffffff'));

  return {
    specVersion: SURFACE_RENDER_SPEC_VERSION,
    paneId: state.paneId,
    seq: Math.max(state.lastSeq, params.seq ?? 0),
    aspectRatio,
    target,
    background: {
      assetId: includeBackground ? state.backgroundAssetId : null,
      crop: includeBackground ? state.backgroundCrop : null,
      filter: includeBackground ? state.backgroundFilter ?? null : null,
      fillColor,
    },
    objects: visible,
    referencedAssetIds: collectReferencedAssetIds(state, includeBackground),
    ...(params.assetHashes ? { assetHashes: params.assetHashes } : {}),
  };
}
