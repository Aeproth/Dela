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

export function signAccessTokenWithJti(
  user: {
    id: string;
    username: string;
    tokenVersion?: number;
    sessionId?: string;
  },
  secret: string,
  ttlSeconds: number,
  nowMs?: number,
): { token: string; jti: string } {
  const now = Math.floor((nowMs ?? Date.now()) / 1000);
  const jti = crypto.randomUUID();
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload: AccessTokenPayload = {
    sub: user.id,
    username: user.username,
    jti,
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

  return { token: `${signingInput}.${signature}`, jti };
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
  return signAccessTokenWithJti(user, secret, ttlSeconds).token;
}

export function verifyAccessToken(
  token: string,
  secret: string,
  options?: { ignoreExpiration?: boolean },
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
    (!options?.ignoreExpiration && payload.exp <= now) ||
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

export interface RefreshRecoveryAadContext {
  userId: string;
  sessionId: string;
  deviceId: string;
  oldTokenId: string;
  newTokenId: string;
  recoveryExpiresAt: string;
}

function deriveRefreshRecoveryKey(
  rawParentToken: string,
  serverSecret: string,
  ctx: RefreshRecoveryAadContext,
): Buffer {
  // HKDF-SHA256 using rawParentToken (never persisted on disk) as IKM, serverSecret as salt,
  // and strict domain + row-binding info so a DB dump + secret leak still cannot decrypt the successor.
  const info = Buffer.from(
    `dela-refresh-recovery-key-v1:${ctx.oldTokenId}:${ctx.sessionId}:${ctx.deviceId}`,
    'utf8',
  );
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(rawParentToken, 'utf8'),
    Buffer.from(serverSecret, 'utf8'),
    info,
    32,
  );
  return Buffer.from(derived);
}

function buildRefreshRecoveryAad(ctx: RefreshRecoveryAadContext): Buffer {
  return Buffer.from(
    `v1|${ctx.userId}|${ctx.sessionId}|${ctx.deviceId}|${ctx.oldTokenId}|${ctx.newTokenId}|${ctx.recoveryExpiresAt}`,
    'utf8',
  );
}

/**
 * Encrypts the newly rotated successor refresh token using HKDF-SHA256 + AES-256-GCM
 * with a fresh 96-bit CSPRNG nonce and context-bound AAD.
 * Plaintext successor tokens are NEVER stored on disk.
 */
export function sealRefreshRecoveryEnvelope(
  rawParentToken: string,
  serverSecret: string,
  rawSuccessorToken: string,
  ctx: RefreshRecoveryAadContext,
): string {
  const key = deriveRefreshRecoveryKey(rawParentToken, serverSecret, ctx);
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(buildRefreshRecoveryAad(ctx));
    const encrypted = Buffer.concat([
      cipher.update(Buffer.from(rawSuccessorToken, 'utf8')),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
  } finally {
    key.fill(0);
  }
}

/**
 * Decrypts and authenticates a lost-response recovery envelope using the caller's presented
 * parent refresh token, verifying GCM auth tag and context-bound AAD.
 * Returns null on any tampering, wrong key/parent token, or mismatched session/device context.
 */
export function openRefreshRecoveryEnvelope(
  rawParentToken: string,
  serverSecret: string,
  envelope: string,
  ctx: RefreshRecoveryAadContext,
): string | null {
  if (!envelope.startsWith('v1:')) return null;
  const parts = envelope.slice(3).split('.');
  if (parts.length !== 3) return null;
  let key: Buffer | null = null;
  try {
    const iv = Buffer.from(parts[0]!, 'base64url');
    const tag = Buffer.from(parts[1]!, 'base64url');
    const ciphertext = Buffer.from(parts[2]!, 'base64url');
    if (
      iv.length !== 12 ||
      tag.length !== 16 ||
      ciphertext.length === 0 ||
      iv.toString('base64url') !== parts[0] ||
      tag.toString('base64url') !== parts[1] ||
      ciphertext.toString('base64url') !== parts[2]
    ) {
      return null;
    }
    key = deriveRefreshRecoveryKey(rawParentToken, serverSecret, ctx);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(buildRefreshRecoveryAad(ctx));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return null;
  } finally {
    key?.fill(0);
  }
}

export function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length === 0) return false;
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}
