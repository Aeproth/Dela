import { useEffect, useState } from 'react';

export interface StudioKeyboardViewportInput {
  innerHeight: number;
  visualViewportHeight: number | null;
  nativeImeVisible: boolean;
  nativeImeHeightPx: number;
}

export interface StudioKeyboardViewportState {
  keyboardOpen: boolean;
  /**
   * Explicit pixel height to constrain `.studio-root` when the platform shrinks
   * `visualViewport` without shrinking the layout viewport (e.g. WebView overlay IME
   * or Windows touch keyboard). Null when the native container already resized cleanly.
   */
  effectiveHeightPx: number | null;
}

const KEYBOARD_SHRINK_THRESHOLD_PX = 110;

export function computeStudioKeyboardState(
  input: StudioKeyboardViewportInput,
): StudioKeyboardViewportState {
  const vvHeight =
    typeof input.visualViewportHeight === 'number' &&
    Number.isFinite(input.visualViewportHeight) &&
    input.visualViewportHeight > 0
      ? Math.round(input.visualViewportHeight)
      : null;

  const visualShrinkPx =
    vvHeight !== null && input.innerHeight > 0 ? input.innerHeight - vvHeight : 0;

  const visualKeyboardOpen = visualShrinkPx >= KEYBOARD_SHRINK_THRESHOLD_PX;
  const nativeKeyboardOpen =
    input.nativeImeVisible && Math.max(0, input.nativeImeHeightPx) > 0;

  const keyboardOpen = visualKeyboardOpen || nativeKeyboardOpen;

  // Only override CSS height when visualViewport actually shrank inside a taller layout viewport.
  // When Android MainActivity pads android.R.id.content by IME insets, the WebView's own layout
  // viewport already matches the exact visible height above the keyboard (so we never double-shrink).
  const effectiveHeightPx =
    visualKeyboardOpen && vvHeight !== null ? Math.max(220, vvHeight) : null;

  return { keyboardOpen, effectiveHeightPx };
}

/**
 * Tracks soft-keyboard visibility across Android native IME insets (`pane:ime` event
 * dispatched by MainActivity) and `window.visualViewport` resize events (Android WebView,
 * Windows touch keyboard, and desktop browsers) so Studio text formatting controls and
 * the live canvas preview always stay visible above the keyboard.
 */
export function useStudioKeyboardViewport(): StudioKeyboardViewportState {
  const [nativeIme, setNativeIme] = useState<{ visible: boolean; heightPx: number }>({
    visible: false,
    heightPx: 0,
  });
  const [state, setState] = useState<StudioKeyboardViewportState>(() => ({
    keyboardOpen: false,
    effectiveHeightPx: null,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const recalc = (imeOverride?: { visible: boolean; heightPx: number }) => {
      const ime = imeOverride ?? nativeIme;
      const vv = window.visualViewport;
      const next = computeStudioKeyboardState({
        innerHeight: window.innerHeight || 0,
        visualViewportHeight: vv ? vv.height : null,
        nativeImeVisible: ime.visible,
        nativeImeHeightPx: ime.heightPx,
      });
      setState((prev) =>
        prev.keyboardOpen === next.keyboardOpen &&
        prev.effectiveHeightPx === next.effectiveHeightPx
          ? prev
          : next,
      );
    };

    recalc();

    const onNativeIme = (event: Event) => {
      const detail = (event as CustomEvent<{ visible?: boolean; heightPx?: number }>)
        .detail;
      const nextIme = {
        visible: Boolean(detail?.visible),
        heightPx: typeof detail?.heightPx === 'number' ? detail.heightPx : 0,
      };
      setNativeIme(nextIme);
      recalc(nextIme);
    };

    const onViewportChange = () => recalc();

    window.addEventListener('pane:ime', onNativeIme);
    window.addEventListener('resize', onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', onViewportChange);
    vv?.addEventListener('scroll', onViewportChange);

    return () => {
      window.removeEventListener('pane:ime', onNativeIme);
      window.removeEventListener('resize', onViewportChange);
      vv?.removeEventListener('resize', onViewportChange);
      vv?.removeEventListener('scroll', onViewportChange);
    };
  }, [nativeIme]);

  return state;
}
