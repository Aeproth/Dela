import type { FastifyRequest } from 'fastify';
import type { AssetRepository } from '../repositories/asset-repository.js';

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  return `${bytes} bytes`;
}

export class StorageQuotaExceededError extends Error {
  public readonly statusCode = 413;

  constructor(
    public readonly quotaBytes: number,
    public readonly usedBytes: number,
    public readonly incomingBytes: number,
  ) {
    super(
      `Storage quota exceeded. Maximum storage per account is ${formatByteLimit(quotaBytes)}.`,
    );
    this.name = 'StorageQuotaExceededError';
  }
}

/**
 * Race-safe per-user storage quota guard shared across all upload routes.
 *
 * Layer 1 (synchronous in-process reservation before async disk writes):
 *   Because reserve() executes with zero awaits between checking persisted+reserved
 *   bytes and updating reservedByUser, concurrent uploads for the same user cannot
 *   pass the quota check simultaneously or waste disk I/O.
 *
 * Layer 2 (inside SQLite BEGIN IMMEDIATE transaction):
 *   assertPersistedCapacityInsideTransaction() re-verifies persisted DB bytes right
 *   before INSERT INTO assets so the committed database can never exceed the quota.
 */
export class UserStorageQuotaGuard {
  private readonly reservedByUser = new Map<string, number>();

  constructor(
    private readonly assets: AssetRepository,
    public readonly quotaBytes: number,
  ) {}

  public getUsage(userId: string): {
    usedBytes: number;
    reservedBytes: number;
    quotaBytes: number;
  } {
    return {
      usedBytes: this.assets.getTotalBytesByOwner(userId),
      reservedBytes: this.reservedByUser.get(userId) ?? 0,
      quotaBytes: this.quotaBytes,
    };
  }

  public reserve(userId: string, incomingBytes: number): () => void {
    const persistedBytes = this.assets.getTotalBytesByOwner(userId);
    const pendingBytes = this.reservedByUser.get(userId) ?? 0;
    const effectiveUsed = persistedBytes + pendingBytes;

    if (effectiveUsed + incomingBytes > this.quotaBytes) {
      throw new StorageQuotaExceededError(
        this.quotaBytes,
        effectiveUsed,
        incomingBytes,
      );
    }

    this.reservedByUser.set(userId, pendingBytes + incomingBytes);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.reservedByUser.get(userId) ?? 0;
      const next = current - incomingBytes;
      if (next <= 0) {
        this.reservedByUser.delete(userId);
      } else {
        this.reservedByUser.set(userId, next);
      }
    };
  }

  public assertPersistedCapacityInsideTransaction(
    userId: string,
    incomingBytes: number,
  ): void {
    const persistedBytes = this.assets.getTotalBytesByOwner(userId);
    if (persistedBytes + incomingBytes > this.quotaBytes) {
      throw new StorageQuotaExceededError(
        this.quotaBytes,
        persistedBytes,
        incomingBytes,
      );
    }
  }
}

export type MultipartReadResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; status: 400 | 413; error: string };

const MULTIPART_HEADER_HEADROOM_BYTES = 256 * 1024;

/**
 * Safely reads a single multipart image upload, enforcing size limits and checking
 * busboy/multipart truncation flags BEFORE any validation or disk write occurs.
 */
export async function readSingleMultipartUpload(
  request: FastifyRequest,
  maxBytes: number,
  label: string,
): Promise<MultipartReadResult> {
  const limitText = formatByteLimit(maxBytes);

  // Fast-reject obviously oversized requests via Content-Length before buffering multipart streams
  const rawContentLength = request.headers['content-length'];
  if (typeof rawContentLength === 'string') {
    const parsedLength = Number.parseInt(rawContentLength, 10);
    if (
      Number.isFinite(parsedLength) &&
      parsedLength > maxBytes + MULTIPART_HEADER_HEADROOM_BYTES
    ) {
      return {
        ok: false,
        status: 413,
        error: `${label} exceeds the ${limitText} upload limit`,
      };
    }
  }

  let file;
  try {
    file = await request.file({
      limits: {
        fileSize: maxBytes,
        files: 1,
        parts: 4,
      },
    });
  } catch (err) {
    const code = (err as { code?: string; statusCode?: number })?.code;
    const statusCode = (err as { statusCode?: number })?.statusCode;
    if (
      statusCode === 413 ||
      code === 'FST_REQ_FILE_TOO_LARGE' ||
      code === 'FST_FILES_LIMIT' ||
      code === 'FST_PARTS_LIMIT'
    ) {
      return {
        ok: false,
        status: 413,
        error: `${label} exceeds the ${limitText} upload limit`,
      };
    }
    return {
      ok: false,
      status: 400,
      error: 'Missing or invalid multipart image upload',
    };
  }

  if (!file) {
    return {
      ok: false,
      status: 400,
      error: 'Missing image file in multipart upload',
    };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;

  for await (const chunk of file.file) {
    const buf = chunk as Buffer;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) {
      chunks.push(buf);
    }
  }

  if (exceeded || file.file.truncated) {
    return {
      ok: false,
      status: 413,
      error: `${label} exceeds the ${limitText} upload limit`,
    };
  }

  return { ok: true, buffer: Buffer.concat(chunks) };
}
