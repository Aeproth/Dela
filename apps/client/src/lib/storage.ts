export function readStorage(key: string): string | null {
  try {
    if (
      typeof window !== 'undefined' &&
      window.localStorage &&
      typeof window.localStorage.getItem === 'function'
    ) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // Ignore storage restriction errors
  }
  return null;
}

export function writeStorage(key: string, value: string): void {
  try {
    if (
      typeof window !== 'undefined' &&
      window.localStorage &&
      typeof window.localStorage.setItem === 'function'
    ) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage restriction errors
  }
}

export function removeStorage(key: string): void {
  try {
    if (
      typeof window !== 'undefined' &&
      window.localStorage &&
      typeof window.localStorage.removeItem === 'function'
    ) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage restriction errors
  }
}
