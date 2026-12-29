import { readStorage, writeStorage } from './storage.js';

export type DelaTheme = 'aurora' | 'dark' | 'light' | 'neon-pink' | 'sunset';

export interface DelaThemeOption {
  id: DelaTheme;
  label: string;
  subtitle: string;
  isLight: boolean;
  bgHex: string;
}

export const DELA_THEMES: readonly DelaThemeOption[] = [
  {
    id: 'aurora',
    label: 'Aurora',
    subtitle: 'Default',
    isLight: true,
    bgHex: '#cde5d9',
  },
  {
    id: 'dark',
    label: 'Dark',
    subtitle: 'Slate glass',
    isLight: false,
    bgHex: '#121917',
  },
  {
    id: 'light',
    label: 'Light',
    subtitle: 'Clean frost',
    isLight: true,
    bgHex: '#eef3f2',
  },
  {
    id: 'neon-pink',
    label: 'Neon Pink',
    subtitle: 'Soft rose',
    isLight: false,
    bgHex: '#1a1419',
  },
  {
    id: 'sunset',
    label: 'Sunset',
    subtitle: 'Warm sand',
    isLight: false,
    bgHex: '#1b1613',
  },
] as const;

const VALID_THEME_IDS = new Set<string>(DELA_THEMES.map((t) => t.id));

export const THEME_STORAGE_KEY = 'dela.theme';
export const THEME_EXPLICIT_STORAGE_KEY = 'dela.theme.explicit.v1';
export const DEFAULT_DELA_THEME: DelaTheme = 'aurora';

export function normalizeTheme(value: string | null | undefined): DelaTheme {
  if (value && VALID_THEME_IDS.has(value)) {
    return value as DelaTheme;
  }
  return DEFAULT_DELA_THEME;
}

export function getThemeOption(theme: DelaTheme): DelaThemeOption {
  return DELA_THEMES.find((t) => t.id === theme) ?? DELA_THEMES[0]!;
}

export function getNextTheme(current: DelaTheme): DelaTheme {
  const idx = DELA_THEMES.findIndex((t) => t.id === current);
  if (idx < 0) return DEFAULT_DELA_THEME;
  return DELA_THEMES[(idx + 1) % DELA_THEMES.length]!.id;
}

/**
 * Loads the user's active theme:
 * - Fresh installs default to Aurora.
 * - Existing installs that never explicitly picked a theme (where an earlier build auto-wrote
 *   `'dark'` without `dela.theme.explicit.v1`) migrate cleanly to Aurora.
 * - Any active theme selection by the user (including Light, Neon Pink, Sunset, Aurora, or an
 *   explicitly chosen Dark) is preserved across restarts.
 */
export function loadSavedTheme(): DelaTheme {
  const stored = readStorage(THEME_STORAGE_KEY);
  if (!stored || !VALID_THEME_IDS.has(stored)) {
    return DEFAULT_DELA_THEME;
  }
  const explicit = readStorage(THEME_EXPLICIT_STORAGE_KEY) === '1';
  if (!explicit && stored === 'dark') {
    return DEFAULT_DELA_THEME;
  }
  return stored as DelaTheme;
}

export function applyThemeToDocument(theme: DelaTheme): void {
  const normalized = normalizeTheme(theme);
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', normalized);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', getThemeOption(normalized).bgHex);
    }
  }
}

export function saveAndApplyTheme(theme: DelaTheme): DelaTheme {
  const normalized = normalizeTheme(theme);
  applyThemeToDocument(normalized);
  writeStorage(THEME_STORAGE_KEY, normalized);
  writeStorage(THEME_EXPLICIT_STORAGE_KEY, '1');
  return normalized;
}
