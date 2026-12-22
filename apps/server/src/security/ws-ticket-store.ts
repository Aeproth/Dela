import crypto from 'node:crypto';

export interface WsTicketPayload {
  userId: string;
  tokenJti: string;
  sessionId: string | null;
  tokenVersion: number;
  deviceId: string | null;
}

interface StoredWsTicket extends WsTicketPayload {
  expiresAtMs: number;
}

export interface IssuedWsTicket {
  ticket: string;
  expiresInSeconds: number;
}

const DEFAULT_TICKET_TTL_MS = 30_000;
const MAX_ACTIVE_TICKETS = 50_000;

function hashTicket(rawTicket: string): string {
  return crypto.createHash('sha256').update(rawTicket).digest('hex');
}

/**
 * Redacts sensitive query parameters (`ticket`, `token`) from URLs so secrets never leak into logs.
 */
export function redactSensitiveUrlParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    if (parsed.searchParams.has('ticket')) {
      parsed.searchParams.set('ticket', '[REDACTED]');
    }
    if (parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', '[REDACTED]');
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/ws';
  }
}

/**
 * Single-use, short-lived (default 30s) WebSocket upgrade ticket store.
 *
 * Security guarantees (F-11):
 * - Tickets are 256-bit CSPRNG opaque tokens carrying zero JWT claims or PII.
 * - Only SHA-256 hashes are stored in memory; raw tickets are returned once to the caller.
 * - `consume()` atomically deletes the ticket on first use, making replay impossible.
 * - Pending tickets are immediately purged on logout, session revocation, or token reuse detection.
 */
export class WsTicketStore {
  private readonly tickets = new Map<string, StoredWsTicket>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;

  constructor(options?: {
    ttlMs?: number;
    maxEntries?: number;
    nowMs?: () => number;
  }) {
    this.ttlMs = Math.max(1_000, Math.min(60_000, options?.ttlMs ?? DEFAULT_TICKET_TTL_MS));
    this.maxEntries = Math.max(100, options?.maxEntries ?? MAX_ACTIVE_TICKETS);
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  public issue(payload: WsTicketPayload): IssuedWsTicket {
    const now = this.nowMs();
    if (this.tickets.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.tickets.size >= this.maxEntries) {
        const oldestKey = this.tickets.keys().next().value;
        if (!oldestKey) break;
        this.tickets.delete(oldestKey);
      }
    }

    const rawTicket = crypto.randomBytes(32).toString('base64url');
    const ticketHash = hashTicket(rawTicket);
    this.tickets.set(ticketHash, {
      ...payload,
      expiresAtMs: now + this.ttlMs,
    });

    return {
      ticket: rawTicket,
      expiresInSeconds: Math.max(1, Math.floor(this.ttlMs / 1000)),
    };
  }

  /**
   * Atomically consumes a one-time WebSocket ticket.
   * Always removes the ticket upon lookup (even if expired) so it can never be reused.
   */
  public consume(rawTicket: string): WsTicketPayload | null {
    const trimmed = rawTicket.trim();
    if (trimmed.length < 20 || trimmed.length > 128) {
      return null;
    }

    const ticketHash = hashTicket(trimmed);
    const entry = this.tickets.get(ticketHash);
    if (!entry) {
      return null;
    }

    // Strict single-use: delete immediately before checking expiry
    this.tickets.delete(ticketHash);

    if (entry.expiresAtMs <= this.nowMs()) {
      return null;
    }

    return {
      userId: entry.userId,
      tokenJti: entry.tokenJti,
      sessionId: entry.sessionId,
      tokenVersion: entry.tokenVersion,
      deviceId: entry.deviceId,
    };
  }

  public revokeForUser(userId: string): number {
    let removed = 0;
    for (const [key, entry] of this.tickets) {
      if (entry.userId === userId) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public revokeForSession(userId: string, sessionId: string): number {
    let removed = 0;
    for (const [key, entry] of this.tickets) {
      if (entry.userId === userId && entry.sessionId === sessionId) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public revokeForTokenJti(tokenJti: string): number {
    let removed = 0;
    for (const [key, entry] of this.tickets) {
      if (entry.tokenJti === tokenJti) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public pruneExpired(now = this.nowMs()): number {
    let removed = 0;
    for (const [key, entry] of this.tickets) {
      if (entry.expiresAtMs <= now) {
        this.tickets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public size(): number {
    return this.tickets.size;
  }
}
