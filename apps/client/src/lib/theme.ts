import { readStorage, writeStorage } from './storage.js';

export type PaneTheme = 'aurora' | 'dark' | 'light' | 'neon-pink' | 'sunset';

export interface PaneThemeOption {
  id: PaneTheme;
  label: string;
  subtitle: string;
  isLight: boolean;
  bgHex: string;
}

export const PANE_THEMES: readonly PaneThemeOption[] = [
  {
    id: 'aurora',
    label: 'Aurora',
    subtitle: 'Default',
    isLight: false,
    bgHex: '#060e12',
  },
  {
    id: 'dark',
    label: 'Dark',
    subtitle: 'Minimal dark',
    isLight: false,
    bgHex: '#0c0d10',
  },
  {
    id: 'light',
    label: 'Light',
    subtitle: 'Clean day',
    isLight: true,
    bgHex: '#f5f6f8',
  },
  {
    id: 'neon-pink',
    label: 'Neon Pink',
    subtitle: 'Cyberpunk',
    isLight: false,
    bgHex: '#09060e',
  },
  {
    id: 'sunset',
    label: 'Sunset',
    subtitle: 'Warm dusk',
    isLight: false,
    bgHex: '#120a0d',
  },
] as const;

const VALID_THEME_IDS = new Set<string>(PANE_THEMES.map((t) => t.id));

export const THEME_STORAGE_KEY = 'pane.theme';
export const THEME_EXPLICIT_STORAGE_KEY = 'pane.theme.explicit.v1';
export const DEFAULT_PANE_THEME: PaneTheme = 'aurora';

export function normalizeTheme(value: string | null | undefined): PaneTheme {
  if (value && VALID_THEME_IDS.has(value)) {
    return value as PaneTheme;
  }
  return DEFAULT_PANE_THEME;
}

export function getThemeOption(theme: PaneTheme): PaneThemeOption {
  return PANE_THEMES.find((t) => t.id === theme) ?? PANE_THEMES[0]!;
}

export function getNextTheme(current: PaneTheme): PaneTheme {
  const idx = PANE_THEMES.findIndex((t) => t.id === current);
  if (idx < 0) return DEFAULT_PANE_THEME;
  return PANE_THEMES[(idx + 1) % PANE_THEMES.length]!.id;
}

/**
 * Loads the user's active theme:
 * - Fresh installs default to Aurora.
 * - Existing installs that never explicitly picked a theme (where an earlier build auto-wrote
 *   `'dark'` without `pane.theme.explicit.v1`) migrate cleanly to Aurora.
 * - Any active theme selection by the user (including Light, Neon Pink, Sunset, Aurora, or an
 *   explicitly chosen Dark) is preserved across restarts.
 */
export function loadSavedTheme(): PaneTheme {
  const stored = readStorage(THEME_STORAGE_KEY);
  if (!stored || !VALID_THEME_IDS.has(stored)) {
    return DEFAULT_PANE_THEME;
  }
  const explicit = readStorage(THEME_EXPLICIT_STORAGE_KEY) === '1';
  if (!explicit && stored === 'dark') {
    return DEFAULT_PANE_THEME;
  }
  return stored as PaneTheme;
}

export function applyThemeToDocument(theme: PaneTheme): void {
  const normalized = normalizeTheme(theme);
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', normalized);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', getThemeOption(normalized).bgHex);
    }
  }
}

export function saveAndApplyTheme(theme: PaneTheme): PaneTheme {
  const normalized = normalizeTheme(theme);
  applyThemeToDocument(normalized);
  writeStorage(THEME_STORAGE_KEY, normalized);
  writeStorage(THEME_EXPLICIT_STORAGE_KEY, '1');
  return normalized;
}
