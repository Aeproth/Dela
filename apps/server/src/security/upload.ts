import crypto from 'node:crypto';

export interface ValidatedImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  extension: 'png' | 'jpg' | 'webp';
  width: number;
  height: number;
  byteSize: number;
  sha256: string;
}

const MAX_IMAGE_DIMENSION = 8192;

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG signature (8 bytes) + IHDR length (4) + 'IHDR' (4) + width (4) + height (4) = 24 bytes min
  if (buf.length < 24) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  let offset = 2; // Skip SOI 0xFFD8
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);

    if (isSof) {
      if (offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width === 0 || height === 0) return null;
      return { width, height };
    }

    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  const chunkType = buf.toString('ascii', 12, 16);

  if (chunkType === 'VP8X') {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width, height };
  }

  if (chunkType === 'VP8 ') {
    // Keyframe start code 9D 01 2A at offset 23..25
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (chunkType === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }

  return null;
}

export class ImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

export function validateImageBuffer(
  buf: Buffer,
  maxBytes: number,
): ValidatedImage {
  if (buf.length === 0) {
    throw new ImageValidationError('Uploaded file is empty');
  }
  if (buf.length > maxBytes) {
    throw new ImageValidationError(
      `Image exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
    );
  }

  let mimeType: ValidatedImage['mimeType'] | null = null;
  let extension: ValidatedImage['extension'] | null = null;
  let dimensions: { width: number; height: number } | null = null;

  // Check PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    mimeType = 'image/png';
    extension = 'png';
    dimensions = parsePngDimensions(buf);
  } else if (
    // Check JPEG magic bytes: FF D8 FF
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    mimeType = 'image/jpeg';
    extension = 'jpg';
    dimensions = parseJpegDimensions(buf);
  } else if (
    // Check WebP magic bytes: RIFF....WEBP
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    mimeType = 'image/webp';
    extension = 'webp';
    dimensions = parseWebpDimensions(buf);
  }

  if (!mimeType || !extension) {
    throw new ImageValidationError(
      'Unsupported file format. Only PNG, JPEG, and WebP images are allowed.',
    );
  }

  if (!dimensions) {
    throw new ImageValidationError('Corrupted or unreadable image header');
  }

  if (
    dimensions.width > MAX_IMAGE_DIMENSION ||
    dimensions.height > MAX_IMAGE_DIMENSION
  ) {
    throw new ImageValidationError(
      `Image dimensions exceed maximum allowed ${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}`,
    );
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    mimeType,
    extension,
    width: dimensions.width,
    height: dimensions.height,
    byteSize: buf.length,
    sha256,
  };
}
