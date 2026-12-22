import net from 'node:net';
import type { FastifyRequest } from 'fastify';

export const LOOPBACK_TRUSTED_PROXIES = ['127.0.0.1', '::1'] as const;

export type TrustProxyConfigInput = boolean | string | string[];

/**
 * Normalizes IPv4 / IPv6 addresses, stripping zone IDs and unwrapping IPv4-mapped IPv6
 * (`::ffff:127.0.0.1` -> `127.0.0.1`) so dual-stack sockets compare consistently.
 */
export function normalizeIpAddress(raw: string): string {
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';

  // Strip IPv6 zone identifier if present (e.g. fe80::1%eth0)
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx !== -1) {
    trimmed = trimmed.slice(0, zoneIdx);
  }

  // Unwrap IPv4-mapped IPv6 (::ffff:a.b.c.d)
  if (trimmed.startsWith('::ffff:')) {
    const v4Part = trimmed.slice('::ffff:'.length);
    if (net.isIP(v4Part) === 4) {
      return v4Part;
    }
  }

  return trimmed;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (net.isIP(ip) !== 6) return null;

  // Handle embedded IPv4 suffix (e.g. 64:ff9b::192.0.2.33)
  let expanded = ip;
  const lastColon = expanded.lastIndexOf(':');
  if (lastColon !== -1 && expanded.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToUint32(expanded.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = expanded.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const groups = [
    ...left,
    ...Array<string>(Math.max(0, missing)).fill('0'),
    ...right,
  ];
  if (groups.length !== 8) return null;

  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    result = (result << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return result;
}

interface CompiledProxyRule {
  raw: string;
  family: 4 | 6;
  network: bigint;
  prefixLength: number;
}

function compileProxyEntry(entry: string): CompiledProxyRule {
  const cleaned = entry.trim().toLowerCase();
  if (!cleaned) {
    throw new Error('Empty trusted proxy entry');
  }
  if (cleaned === '*' || cleaned === 'all' || cleaned === 'any') {
    throw new Error(
      `Wildcard trusted proxy '${entry}' is not allowed; specify loopback or explicit proxy IP/CIDR entries.`,
    );
  }

  const slashIdx = cleaned.indexOf('/');
  const rawAddr = slashIdx === -1 ? cleaned : cleaned.slice(0, slashIdx);
  const rawPrefix = slashIdx === -1 ? null : cleaned.slice(slashIdx + 1);
  const normalizedAddr = normalizeIpAddress(rawAddr);
  const family = net.isIP(normalizedAddr);

  if (family !== 4 && family !== 6) {
    throw new Error(`Invalid trusted proxy IP/CIDR entry: '${entry}'`);
  }

  const maxBits = family === 4 ? 32 : 128;
  let prefixLength = maxBits;
  if (rawPrefix !== null) {
    if (!/^\d+$/.test(rawPrefix)) {
      throw new Error(`Invalid CIDR prefix in trusted proxy entry: '${entry}'`);
    }
    prefixLength = Number.parseInt(rawPrefix, 10);
    if (prefixLength <= 0 || prefixLength > maxBits) {
      throw new Error(
        `Unsafe or out-of-range CIDR prefix '/${prefixLength}' in trusted proxy entry '${entry}' (must be 1..${maxBits}).`,
      );
    }
  }

  const addrBits =
    family === 4
      ? BigInt(ipv4ToUint32(normalizedAddr)!)
      : ipv6ToBigInt(normalizedAddr)!;

  const shift = BigInt(maxBits - prefixLength);
  const network = shift === 0n ? addrBits : (addrBits >> shift) << shift;

  return {
    raw: slashIdx === -1 ? normalizedAddr : `${normalizedAddr}/${prefixLength}`,
    family,
    network,
    prefixLength,
  };
}

/**
 * Parses `PANE_TRUST_PROXY` / `ServerConfig.trustProxy` into an explicit, validated list of
 * trusted proxy IPs/CIDRs.
 *
 * - `false` / `'false'` / `'0'` / `''` -> `[]` (no proxy headers trusted)
 * - `true` / `'true'` / `'1'` / `'loopback'` -> `['127.0.0.1', '::1']` (local cloudflared/Caddy/Nginx ONLY)
 * - Explicit IP/CIDR list -> strictly validated (rejects wildcards `*`, `0.0.0.0/0`, `::/0`)
 */
export function parseTrustedProxyList(input: TrustProxyConfigInput): string[] {
  if (input === false) return [];
  if (input === true) return [...LOOPBACK_TRUSTED_PROXIES];

  const tokens = Array.isArray(input)
    ? input.flatMap((s) => s.split(','))
    : input.split(',');

  const cleaned = tokens.map((t) => t.trim()).filter(Boolean);
  if (cleaned.length === 0) return [];

  if (cleaned.length === 1) {
    const single = cleaned[0]!.toLowerCase();
    if (single === 'false' || single === '0' || single === 'none' || single === 'off') {
      return [];
    }
    if (single === 'true' || single === '1' || single === 'loopback') {
      return [...LOOPBACK_TRUSTED_PROXIES];
    }
  }

  const expanded: string[] = [];
  for (const token of cleaned) {
    const lower = token.toLowerCase();
    if (lower === 'loopback') {
      expanded.push(...LOOPBACK_TRUSTED_PROXIES);
      continue;
    }
    const compiled = compileProxyEntry(token);
    expanded.push(compiled.raw);
  }

  return [...new Set(expanded)];
}

export function createTrustedProxyMatcher(
  trustedProxies: string[],
): (address: string) => boolean {
  const rules = trustedProxies.map((entry) => compileProxyEntry(entry));

  return (rawAddress: string): boolean => {
    const normalized = normalizeIpAddress(rawAddress);
    const family = net.isIP(normalized);
    if (family !== 4 && family !== 6) return false;

    const bits =
      family === 4
        ? BigInt(ipv4ToUint32(normalized)!)
        : ipv6ToBigInt(normalized);
    if (bits === null) return false;

    const maxBits = family === 4 ? 32 : 128;
    for (const rule of rules) {
      if (rule.family !== family) continue;
      const shift = BigInt(maxBits - rule.prefixLength);
      const masked = shift === 0n ? bits : (bits >> shift) << shift;
      if (masked === rule.network) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Builds the exact `trustProxy` option passed to Fastify.
 *
 * Security guarantee:
 * - Never returns boolean `true` (which would trust X-Forwarded-For from any direct client
 *   and pick attacker-controlled leftmost entries).
 * - Enforces BOTH strict proxy IP/CIDR allowlist AND hop ceiling (`hop < maxHops`, default 1)
 *   so only the immediate verified proxy hop (e.g. local cloudflared on 127.0.0.1/::1) can
 *   supply client IP, and spoofed X-Forwarded-For entries prepended by remote attackers are ignored.
 */
export function buildFastifyTrustProxyOption(
  trustedProxies: string[],
  maxHops = 1,
): false | ((address: string, hop: number) => boolean) {
  if (trustedProxies.length === 0) {
    return false;
  }
  const safeMaxHops = Math.max(1, Math.min(5, Math.floor(maxHops)));
  const isTrusted = createTrustedProxyMatcher(trustedProxies);
  return (address: string, hop: number): boolean =>
    hop < safeMaxHops && isTrusted(address);
}

/**
 * Resolves a validated, normalized client IP for rate limiting.
 * If a trusted proxy ever forwarded a malformed non-IP token in X-Forwarded-For,
 * falls back safely to the normalized TCP peer socket address.
 */
export function resolveSafeClientIp(request: FastifyRequest): string {
  const candidate = normalizeIpAddress(request.ip ?? '');
  if (net.isIP(candidate) !== 0) {
    return candidate;
  }
  const peer = normalizeIpAddress(request.socket?.remoteAddress ?? '');
  if (net.isIP(peer) !== 0) {
    return peer;
  }
  return 'unknown';
}
