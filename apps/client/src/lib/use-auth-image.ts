import { useEffect, useState } from 'react';
import * as apiModule from './api.js';

const MAX_CACHE_ENTRIES = 120;
const imageBlobCache = new Map<string, Blob>();
let cacheEpoch = 0;
let cacheListenerBound = false;

function subscribeTokensSafe(
  listener: (tokens: unknown) => void,
): () => void {
  try {
    const fn = (apiModule as { onTokensChanged?: (cb: (t: unknown) => void) => () => void })
      .onTokensChanged;
    if (typeof fn === 'function') {
      return fn(listener);
    }
  } catch {
    // Partial test mock without onTokensChanged export
  }
  return () => {};
}

function ensureCacheLogoutHook(): void {
  if (cacheListenerBound) return;
  cacheListenerBound = true;
  subscribeTokensSafe((tokens) => {
    if (tokens === null) {
      cacheEpoch += 1;
      imageBlobCache.clear();
    }
  });
}

function putCachedBlob(url: string, blob: Blob): void {
  if (imageBlobCache.has(url)) {
    imageBlobCache.delete(url);
  }
  imageBlobCache.set(url, blob);
  if (imageBlobCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = imageBlobCache.keys().next().value;
    if (oldestKey !== undefined) {
      imageBlobCache.delete(oldestKey);
    }
  }
}

export function clearAuthenticatedImageCache(): void {
  cacheEpoch += 1;
  imageBlobCache.clear();
}

export interface AuthenticatedImageState {
  url: string | null;
  loading: boolean;
  failed: boolean;
}

/**
 * Fetches a private authenticated image asset using the Bearer token, caches the
 * blob in memory for the active session, retries automatically after token/network
 * recovery if an earlier load failed, and returns `{ url, loading, failed }`.
 */
export function useAuthenticatedImageState(
  assetUrl: string | null,
): AuthenticatedImageState {
  const [state, setState] = useState<AuthenticatedImageState>(() => ({
    url: null,
    loading: Boolean(assetUrl),
    failed: false,
  }));
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    ensureCacheLogoutHook();
    if (!assetUrl) {
      setState({ url: null, loading: false, failed: false });
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    let failed = false;

    const canCreateObjectUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
    const cached = imageBlobCache.get(assetUrl);
    if (cached && canCreateObjectUrl) {
      createdUrl = URL.createObjectURL(cached);
      setState({ url: createdUrl, loading: false, failed: false });
    } else if (canCreateObjectUrl && typeof apiModule.api?.fetchAssetBlob === 'function') {
      const fetchEpoch = cacheEpoch;
      setState({ url: null, loading: true, failed: false });
      apiModule.api
        .fetchAssetBlob(assetUrl)
        .then((blob) => {
          if (cancelled || fetchEpoch !== cacheEpoch) return;
          putCachedBlob(assetUrl, blob);
          createdUrl = URL.createObjectURL(blob);
          setState({ url: createdUrl, loading: false, failed: false });
        })
        .catch(() => {
          failed = true;
          if (!cancelled) setState({ url: null, loading: false, failed: true });
        });
    } else {
      setState({ url: null, loading: false, failed: false });
    }

    const triggerRetryIfFailed = () => {
      if (!cancelled && failed) {
        failed = false;
        setRetryTick((t) => t + 1);
      }
    };

    const unsubTokens = subscribeTokensSafe((tokens) => {
      if (tokens) {
        triggerRetryIfFailed();
      }
    });

    const handleOnline = () => {
      triggerRetryIfFailed();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
    }

    return () => {
      cancelled = true;
      unsubTokens();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
      if (createdUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [assetUrl, retryTick]);

  return state;
}

/**
 * Fetches a private authenticated image asset using the Bearer token, caches the
 * blob in memory for the active session, retries automatically after token/network
 * recovery if an earlier load failed, and returns a revocable browser Object URL.
 */
export function useAuthenticatedImage(assetUrl: string | null): string | null {
  return useAuthenticatedImageState(assetUrl).url;
}
