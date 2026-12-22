import crypto from 'node:crypto';

export const CURRENT_SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const MAX_SCRYPT_MEM = 128 * 1024 * 1024;
const MIN_ALLOWED_SCRYPT_N = 16384;
const MAX_ALLOWED_SCRYPT_N = 131072;

// Fixed 16-byte salt + 64-byte comparison buffer used ONLY to equalize timing
// when an unknown identifier attempts to log in (never matches any stored hash).
const DUMMY_SALT = Buffer.from('70616e652d64756d6d792d73616c7431', 'hex');
const DUMMY_EXPECTED = Buffer.alloc(KEY_LENGTH, 0xa5);

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

function scryptDerive(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await scryptDerive(password, salt, KEY_LENGTH, {
    N: CURRENT_SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_SCRYPT_MEM,
  });

  return `scrypt$${CURRENT_SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Returns true if an existing valid stored hash uses legacy weaker scrypt parameters
 * (e.g. N=16384) and should be transparently upgraded to CURRENT_SCRYPT_N on login.
 */
export function needsPasswordRehash(encodedHash: string): boolean {
  const parts = encodedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  return (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < CURRENT_SCRYPT_N ||
    r < SCRYPT_R ||
    p < SCRYPT_P
  );
}

/**
 * Performs a full scrypt derivation + timingSafeEqual against a dummy salt/hash so
 * login attempts for non-existent accounts consume equivalent CPU time (F-12).
 */
export async function verifyDummyPassword(password: string): Promise<false> {
  const actual = await scryptDerive(password, DUMMY_SALT, KEY_LENGTH, {
    N: CURRENT_SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_SCRYPT_MEM,
  });
  if (actual.length === DUMMY_EXPECTED.length) {
    crypto.timingSafeEqual(actual, DUMMY_EXPECTED);
  }
  return false;
}

export async function verifyPassword(
  password: string,
  encodedHash: string,
): Promise<boolean> {
  const parts = encodedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const hashHex = parts[5];

  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < MIN_ALLOWED_SCRYPT_N ||
    n > MAX_ALLOWED_SCRYPT_N ||
    !isPowerOfTwo(n) ||
    r < 1 ||
    r > 16 ||
    p < 1 ||
    p > 4 ||
    !saltHex ||
    !hashHex
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length < 8 || expected.length < 32 || expected.length > 128) {
    return false;
  }

  const actual = await scryptDerive(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: MAX_SCRYPT_MEM,
  });

  if (actual.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(actual, expected);
}
