import crypto from 'node:crypto';

export interface AccessTokenPayload {
  sub: string;
  username: string;
  jti: string;
  sid?: string;
  ver?: number;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

export function signAccessToken(
  user: {
    id: string;
    username: string;
    tokenVersion?: number;
    sessionId?: string;
  },
  secret: string,
  ttlSeconds: number,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload: AccessTokenPayload = {
    sub: user.id,
    username: user.username,
    jti: crypto.randomUUID(),
    ...(user.sessionId ? { sid: user.sessionId } : {}),
    ver: user.tokenVersion ?? 1,
    iat: now,
    exp: now + ttlSeconds,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');

  return `${signingInput}.${signature}`;
}

export function verifyAccessToken(
  token: string,
  secret: string,
): AccessTokenPayload | null {
  const segments = token.split('.');
  if (segments.length !== 3) {
    return null;
  }

  const [encodedHeader, encodedPayload, encodedSig] = segments;
  if (!encodedHeader || !encodedPayload || !encodedSig) {
    return null;
  }

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8'));
  } catch {
    return null;
  }

  // Strictly require HS256 to prevent algorithm confusion / alg:none attacks
  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    return null;
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();
  const actualSig = base64UrlDecode(encodedSig);

  if (expectedSig.length !== actualSig.length) {
    return null;
  }
  if (!crypto.timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }

  let payload: AccessTokenPayload;
  try {
    payload = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8'));
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    typeof payload.sub !== 'string' ||
    typeof payload.username !== 'string' ||
    typeof payload.jti !== 'string' ||
    payload.jti.length === 0 ||
    typeof payload.exp !== 'number' ||
    payload.exp <= now ||
    (payload.sid !== undefined &&
      (typeof payload.sid !== 'string' || payload.sid.length === 0)) ||
    (payload.ver !== undefined &&
      (typeof payload.ver !== 'number' ||
        !Number.isInteger(payload.ver) ||
        payload.ver < 1))
  ) {
    return null;
  }

  return payload;
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}
