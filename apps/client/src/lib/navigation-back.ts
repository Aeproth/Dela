import { useEffect, useRef } from 'react';

export const BackPriority = {
  VIEW: 100,
  STUDIO: 150,
  SUBMENU: 200,
  MODAL: 300,
} as const;

export type AppBackResult = 'handled' | 'at_root';

interface RegisteredBackHandler {
  id: number;
  priority: number;
  order: number;
  handler: () => boolean;
}

let nextHandlerId = 1;
let nextRegistrationOrder = 1;
const handlers: RegisteredBackHandler[] = [];

declare global {
  interface Window {
    __delaHandleAndroidBack?: () => AppBackResult;
  }
}

/**
 * Pure helper that appends a route onto a navigation stack while preventing
 * consecutive duplicate entries (e.g. tapping Settings twice).
 */
export function pushNavigationStack<T>(stack: readonly T[], next: T): T[] {
  if (stack.length > 0 && stack[stack.length - 1] === next) {
    return [...stack];
  }
  return [...stack, next];
}

/**
 * Pure helper that pops the topmost route from a navigation stack.
 */
export function popNavigationStack<T>(stack: readonly T[]): T[] {
  if (stack.length === 0) return [];
  return stack.slice(0, -1);
}

/**
 * Registers an in-app back handler at the given priority tier.
 * Higher priority runs first (MODAL > SUBMENU > STUDIO > VIEW);
 * within the same priority tier, the most recently registered handler runs first (LIFO).
 */
export function registerBackHandler(
  priority: number,
  handler: () => boolean,
): () => void {
  const entry: RegisteredBackHandler = {
    id: nextHandlerId++,
    priority,
    order: nextRegistrationOrder++,
    handler,
  };
  handlers.push(entry);
  ensureGlobalAndroidBackBridge();
  return () => {
    const idx = handlers.findIndex((item) => item.id === entry.id);
    if (idx >= 0) {
      handlers.splice(idx, 1);
    }
  };
}

/**
 * Dispatches one Android system/gesture back step through the active in-app back stack.
 * Returns `'handled'` if an open modal, submenu, Studio, or secondary view consumed it,
 * or `'at_root'` when the user is already on the root Home view with nothing open.
 */
export function dispatchAppBack(): AppBackResult {
  if (handlers.length === 0) return 'at_root';
  const ordered = [...handlers].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.order - a.order;
  });
  for (const entry of ordered) {
    try {
      if (entry.handler()) {
        return 'handled';
      }
    } catch {
      // Non-fatal handler error; keep walking down the stack
    }
  }
  return 'at_root';
}

export function ensureGlobalAndroidBackBridge(): void {
  if (typeof window !== 'undefined') {
    window.__delaHandleAndroidBack = dispatchAppBack;
  }
}

export function __resetBackHandlersForTests(): void {
  handlers.length = 0;
  ensureGlobalAndroidBackBridge();
}

/**
 * React hook that registers a back handler while `active` is true.
 */
export function useBackHandler(
  active: boolean,
  priority: number,
  onBack: () => void,
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    ensureGlobalAndroidBackBridge();
    if (!active) return;
    return registerBackHandler(priority, () => {
      onBackRef.current();
      return true;
    });
  }, [active, priority]);
}

ensureGlobalAndroidBackBridge();
