import sharp, { type Sharp } from 'sharp';
import {
  ImageValidationError,
  validateImageBuffer,
  type ValidatedImage,
} from './upload.js';

export interface SanitizedImage extends ValidatedImage {
  buffer: Buffer;
  orientationNormalized: boolean;
}

export class ImageTooLargeError extends Error {
  public readonly statusCode = 413;

  constructor(message: string) {
    super(message);
    this.name = 'ImageTooLargeError';
  }
}

const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_PIXELS = MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * Strict allowlist of PNG chunks that preserve visual pixels, alpha transparency,
 * color rendering, physical aspect ratio, and APNG animation while stripping all
 * EXIF (`eXIf`), text/XMP (`tEXt`, `zTXt`, `iTXt`), timestamp (`tIME`), and unknown metadata.
 */
const ALLOWED_PNG_CHUNKS = new Set<string>([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'sRGB',
  'gAMA',
  'cHRM',
  'iCCP',
  'sBIT',
  'bKGD',
  'pHYs',
  'acTL',
  'fcTL',
  'fdAT',
]);

/**
 * Strict allowlist of RIFF/WebP chunks that preserve static/lossless/lossy frames,
 * alpha transparency (`ALPH`), ICC color profiles (`ICCP`), and WebP animations (`ANIM`, `ANMF`)
 * while stripping `EXIF`, `XMP `, and unknown metadata chunks.
 */
const ALLOWED_WEBP_CHUNKS = new Set<string>([
  'VP8X',
  'ICCP',
  'ANIM',
  'ANMF',
  'ALPH',
  'VP8 ',
  'VP8L',
]);

const WEBP_FLAG_ICC = 0x20;
const WEBP_FLAG_ALPHA = 0x10;
const WEBP_FLAG_EXIF = 0x08;
const WEBP_FLAG_XMP = 0x04;
const WEBP_FLAG_ANIM = 0x02;

/**
 * Parses EXIF TIFF IFD0 Orientation tag (0x0112) from a raw TIFF or `Exif\0\0`-prefixed buffer.
 * Returns 1 when absent/unoriented, or 2..8 when a pixel transform is needed.
 */
export function parseExifOrientation(exifPayload: Buffer): number {
  let tiffStart = 0;
  if (
    exifPayload.length >= 6 &&
    exifPayload[0] === 0x45 && // E
    exifPayload[1] === 0x78 && // x
    exifPayload[2] === 0x69 && // i
    exifPayload[3] === 0x66 && // f
    exifPayload[4] === 0x00 &&
    exifPayload[5] === 0x00
  ) {
    tiffStart = 6;
  }

  if (tiffStart + 8 > exifPayload.length) return 1;

  const b0 = exifPayload[tiffStart];
  const b1 = exifPayload[tiffStart + 1];
  let littleEndian: boolean;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true; // 'II'
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false; // 'MM'
  } else {
    return 1;
  }

  const readU16 = (pos: number): number =>
    littleEndian
      ? exifPayload.readUInt16LE(pos)
      : exifPayload.readUInt16BE(pos);
  const readU32 = (pos: number): number =>
    littleEndian
      ? exifPayload.readUInt32LE(pos)
      : exifPayload.readUInt32BE(pos);

  if (readU16(tiffStart + 2) !== 0x002a) {
    return 1;
  }

  const ifd0Offset = readU32(tiffStart + 4);
  const ifdStart = tiffStart + ifd0Offset;
  if (ifdStart + 2 > exifPayload.length) return 1;

  const entryCount = Math.min(readU16(ifdStart), 256);
  for (let i = 0; i < entryCount; i += 1) {
    const entryOffset = ifdStart + 2 + i * 12;
    if (entryOffset + 12 > exifPayload.length) break;

    const tag = readU16(entryOffset);
    if (tag === 0x0112) {
      const type = readU16(entryOffset + 2);
      const count = readU32(entryOffset + 4);
      if (type === 3 && count === 1) {
        const val = readU16(entryOffset + 8);
        if (val >= 1 && val <= 8) {
          return val;
        }
      }
      return 1;
    }
  }

  return 1;
}

function isJpegCodingOrFrameMarker(marker: number): boolean {
  if (
    marker === 0xdb || // DQT
    marker === 0xc4 || // DHT
    marker === 0xdd || // DRI
    marker === 0xcc || // DAC
    marker === 0xdc // DNL
  ) {
    return true;
  }
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

interface JpegStripResult {
  stripped: Buffer;
  orientation: number;
}

/**
 * Losslessly strips all EXIF, GPS, XMP, IPTC, Photoshop, MakerNote, comment, thumbnail,
 * and post-EOI trailing bytes from a JPEG while keeping entropy-coded image data,
 * JFIF header, Adobe color transform (APP14), and ICC color profile (APP2 ICC_PROFILE).
 */
function stripJpegMetadataLossless(buf: Buffer): JpegStripResult {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new ImageValidationError('Invalid JPEG header');
  }

  const out: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let offset = 2;
  let orientation = 1;
  let foundEoi = false;
  let sawSos = false;

  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      throw new ImageValidationError('Malformed JPEG marker structure');
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) {
      throw new ImageValidationError('Truncated JPEG marker');
    }

    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd9) {
      out.push(Buffer.from([0xff, 0xd9]));
      foundEoi = true;
      break;
    }

    if (marker === 0xd8) {
      throw new ImageValidationError('Unexpected nested JPEG SOI marker');
    }

    // Standalone markers without payload length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(Buffer.from([0xff, marker]));
      continue;
    }

    if (offset + 2 > buf.length) {
      throw new ImageValidationError('Truncated JPEG segment length');
    }
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      throw new ImageValidationError('Invalid JPEG segment length');
    }

    const segEnd = offset + segLen;
    const payload = buf.subarray(offset + 2, segEnd);

    if (marker === 0xda) {
      // SOS (Start of Scan): keep header + entropy-coded scan stream verbatim
      sawSos = true;
      out.push(Buffer.from([0xff, 0xda]));
      out.push(buf.subarray(offset, segEnd));
      offset = segEnd;

      const scanStart = offset;
      let scanEnd = -1;
      while (offset < buf.length) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        if (offset + 1 >= buf.length) {
          throw new ImageValidationError('Truncated JPEG entropy scan data');
        }
        const next = buf[offset + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          // Byte-stuffed literal 0xFF or restart marker inside entropy scan
          offset += 2;
          continue;
        }
        if (next === 0xff) {
          offset += 1;
          continue;
        }
        scanEnd = offset;
        break;
      }

      if (scanEnd < 0) {
        throw new ImageValidationError('JPEG missing EOI marker after scan data');
      }
      out.push(buf.subarray(scanStart, scanEnd));
      continue;
    }

    if (marker === 0xe1) {
      // APP1: extract orientation if Exif, then DROP completely (EXIF/GPS/XMP)
      if (
        payload.length >= 6 &&
        payload[0] === 0x45 &&
        payload[1] === 0x78 &&
        payload[2] === 0x69 &&
        payload[3] === 0x66 &&
        payload[4] === 0x00 &&
        payload[5] === 0x00 &&
        orientation === 1
      ) {
        orientation = parseExifOrientation(payload);
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xe0) {
      // APP0: keep only standard JFIF header (drop JFXX thumbnails & private APP0)
      if (
        payload.length >= 5 &&
        payload.toString('ascii', 0, 5) === 'JFIF\0'
      ) {
        out.push(Buffer.from([0xff, 0xe0]));
        out.push(buf.subarray(offset, segEnd));
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xe2) {
      // APP2: keep ONLY ICC color profile chunks (drop MPF & other APP2 metadata)
      if (
        payload.length >= 12 &&
        payload.toString('ascii', 0, 12) === 'ICC_PROFILE\0'
      ) {
        out.push(Buffer.from([0xff, 0xe2]));
        out.push(buf.subarray(offset, segEnd));
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xee) {
      // APP14: keep only standard Adobe color transform header (needed for CMYK/YCCK JPEGs)
      if (
        payload.length === 12 &&
        payload.toString('ascii', 0, 5) === 'Adobe'
      ) {
        out.push(Buffer.from([0xff, 0xee]));
        out.push(buf.subarray(offset, segEnd));
      }
      offset = segEnd;
      continue;
    }

    if (isJpegCodingOrFrameMarker(marker)) {
      out.push(Buffer.from([0xff, marker]));
      out.push(buf.subarray(offset, segEnd));
    }
    // All other markers (APP3..APP13 incl. IPTC/Photoshop, APP15, COM) are dropped

    offset = segEnd;
  }

  if (!foundEoi || !sawSos) {
    throw new ImageValidationError('Incomplete or corrupted JPEG image');
  }

  return {
    stripped: Buffer.concat(out),
    orientation,
  };
}

interface PngStripResult {
  stripped: Buffer;
  orientation: number;
  isAnimated: boolean;
}

/**
 * Losslessly strips EXIF (`eXIf`), text/XMP (`tEXt`, `zTXt`, `iTXt`), timestamps (`tIME`),
 * and non-allowlisted chunks from PNG/APNG while preserving pixels, alpha, colors, and animation.
 */
function stripPngMetadataLossless(buf: Buffer): PngStripResult {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new ImageValidationError('Invalid PNG signature');
  }

  const out: Buffer[] = [PNG_SIGNATURE];
  let offset = 8;
  let orientation = 1;
  let isAnimated = false;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const totalChunkLen = 12 + length;

    if (length > 0x7fffffff || offset + totalChunkLen > buf.length) {
      throw new ImageValidationError('Corrupted or truncated PNG chunk');
    }

    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkSlice = buf.subarray(offset, offset + totalChunkLen);

    if (type === 'IHDR') {
      if (sawIhdr) {
        throw new ImageValidationError('Duplicate PNG IHDR chunk');
      }
      sawIhdr = true;
    } else if (!sawIhdr) {
      throw new ImageValidationError('PNG must start with IHDR chunk');
    }

    if (type === 'IDAT') sawIdat = true;
    if (type === 'acTL') isAnimated = true;

    if (type === 'eXIf') {
      if (orientation === 1) {
        orientation = parseExifOrientation(buf.subarray(dataStart, dataEnd));
      }
      // Dropped
    } else if (ALLOWED_PNG_CHUNKS.has(type)) {
      out.push(chunkSlice);
    }
    // Dropped: tEXt, zTXt, iTXt, tIME, and any non-allowlisted ancillary/private chunks

    offset += totalChunkLen;
    if (type === 'IEND') {
      sawIend = true;
      break; // Drop any trailing data after IEND
    }
  }

  if (!sawIhdr || !sawIdat || !sawIend) {
    throw new ImageValidationError('Incomplete or corrupted PNG image');
  }

  return {
    stripped: Buffer.concat(out),
    orientation,
    isAnimated,
  };
}

interface WebpStripResult {
  stripped: Buffer;
  orientation: number;
  isAnimated: boolean;
}

/**
 * Losslessly strips EXIF, XMP, and unknown chunks from RIFF/WebP while preserving
 * VP8/VP8L frames, alpha transparency (`ALPH`), ICC profiles (`ICCP`), and animation (`ANIM`/`ANMF`).
 */
function stripWebpMetadataLossless(buf: Buffer): WebpStripResult {
  if (
    buf.length < 20 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new ImageValidationError('Invalid WebP header');
  }

  const riffDeclaredSize = buf.readUInt32LE(4);
  const containerEnd = Math.min(buf.length, 8 + riffDeclaredSize);
  if (containerEnd < 20 || 8 + riffDeclaredSize > buf.length) {
    throw new ImageValidationError('Truncated WebP RIFF container');
  }

  interface ParsedChunk {
    fourcc: string;
    data: Buffer;
  }

  const kept: ParsedChunk[] = [];
  let offset = 12;
  let orientation = 1;
  let isAnimated = false;
  let hasVisualPayload = false;

  while (offset + 8 <= containerEnd) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    const paddedEnd = dataEnd + (chunkSize & 1);

    if (dataEnd > containerEnd) {
      throw new ImageValidationError('Truncated WebP chunk');
    }

    const data = buf.subarray(dataStart, dataEnd);

    if (fourcc === 'EXIF') {
      if (orientation === 1) {
        orientation = parseExifOrientation(data);
      }
      // Dropped
    } else if (fourcc === 'XMP ') {
      // Dropped
    } else if (ALLOWED_WEBP_CHUNKS.has(fourcc)) {
      if (fourcc === 'ANIM' || fourcc === 'ANMF') {
        isAnimated = true;
      }
      if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'ANMF') {
        hasVisualPayload = true;
      }
      if (fourcc === 'VP8X') {
        if (data.length !== 10) {
          throw new ImageValidationError('Invalid WebP VP8X chunk');
        }
        const copy = Buffer.from(data);
        // Clear EXIF (bit 3) and XMP (bit 2) flags in VP8X header
        copy[0] = copy[0]! & ~(WEBP_FLAG_EXIF | WEBP_FLAG_XMP);
        if ((copy[0]! & WEBP_FLAG_ANIM) !== 0) {
          isAnimated = true;
        }
        kept.push({ fourcc, data: copy });
      } else {
        kept.push({ fourcc, data });
      }
    }

    offset = paddedEnd;
  }

  if (!hasVisualPayload) {
    throw new ImageValidationError('WebP contains no image frame data');
  }

  // If VP8X no longer requires any extended features (ICCP / ALPH / ANIM) and only a single
  // simple VP8 / VP8L chunk remains, drop redundant VP8X per WebP container specification.
  const finalChunks = kept.filter((chunk, _idx, all) => {
    if (chunk.fourcc !== 'VP8X') return true;
    const remainingFlags =
      chunk.data[0]! & (WEBP_FLAG_ICC | WEBP_FLAG_ALPHA | WEBP_FLAG_ANIM);
    const nonVp8x = all.filter((c) => c.fourcc !== 'VP8X');
    const isSimpleSingleFrame =
      remainingFlags === 0 &&
      nonVp8x.length === 1 &&
      (nonVp8x[0]!.fourcc === 'VP8 ' || nonVp8x[0]!.fourcc === 'VP8L');
    return !isSimpleSingleFrame;
  });

  const parts: Buffer[] = [];
  let payloadBytes = 4; // 'WEBP'
  for (const chunk of finalChunks) {
    const header = Buffer.alloc(8);
    header.write(chunk.fourcc, 0, 4, 'ascii');
    header.writeUInt32LE(chunk.data.length, 4);
    parts.push(header, chunk.data);
    payloadBytes += 8 + chunk.data.length;
    if ((chunk.data.length & 1) === 1) {
      parts.push(Buffer.from([0x00]));
      payloadBytes += 1;
    }
  }

  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(payloadBytes, 4);
  riffHeader.write('WEBP', 8, 4, 'ascii');

  return {
    stripped: Buffer.concat([riffHeader, ...parts]),
    orientation,
    isAnimated,
  };
}

/**
 * Fail-closed post-sanitization inspection confirming zero EXIF, GPS, XMP, IPTC,
 * text, comment, or timestamp blocks remain in the final output buffer.
 */
export function assertMetadataStripped(
  buf: Buffer,
  mimeType: ValidatedImage['mimeType'],
): void {
  if (mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset + 2 <= buf.length) {
      if (buf[offset] !== 0xff) {
        throw new ImageValidationError('Sanitized JPEG failed marker verification');
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) {
        throw new ImageValidationError('Sanitized JPEG truncated');
      }
      const segLen = buf.readUInt16BE(offset);
      const segEnd = offset + segLen;
      if (marker === 0xda) {
        // Advance past entropy scan to verify no metadata follows between progressive scans
        offset = segEnd;
        while (offset + 1 < buf.length) {
          if (buf[offset] !== 0xff) {
            offset += 1;
            continue;
          }
          const next = buf[offset + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            offset += 2;
            continue;
          }
          if (next === 0xff) {
            offset += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (
        marker === 0xe1 ||
        marker === 0xfe ||
        (marker >= 0xe3 && marker <= 0xed) ||
        marker === 0xef
      ) {
        throw new ImageValidationError(
          `Metadata marker 0xFF${marker.toString(16).toUpperCase()} remained after sanitization`,
        );
      }
      offset = segEnd;
    }
    return;
  }

  if (mimeType === 'image/png') {
    let offset = 8;
    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.toString('ascii', offset + 4, offset + 8);
      if (!ALLOWED_PNG_CHUNKS.has(type)) {
        throw new ImageValidationError(
          `Disallowed PNG chunk '${type}' remained after sanitization`,
        );
      }
      offset += 12 + length;
      if (type === 'IEND') break;
    }
    return;
  }

  if (mimeType === 'image/webp') {
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const fourcc = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (!ALLOWED_WEBP_CHUNKS.has(fourcc)) {
        throw new ImageValidationError(
          `Disallowed WebP chunk '${fourcc}' remained after sanitization`,
        );
      }
      if (fourcc === 'VP8X') {
        const flags = buf[offset + 8] ?? 0;
        if ((flags & (WEBP_FLAG_EXIF | WEBP_FLAG_XMP)) !== 0) {
          throw new ImageValidationError(
            'WebP VP8X EXIF/XMP flags remained set after sanitization',
          );
        }
      }
      offset += 8 + size + (size & 1);
    }
  }
}

function applyExifOrientation(pipeline: Sharp, orientation: number): Sharp {
  // Exact EXIF 2.32 orientation table verified against sharp's flip/flop-before-rotate order:
  // 2: mirror horizontal, 3: 180°, 4: mirror vertical, 5: transpose, 6: 90° CW, 7: transverse, 8: 270° CW
  switch (orientation) {
    case 2:
      return pipeline.flop();
    case 3:
      return pipeline.rotate(180);
    case 4:
      return pipeline.flip();
    case 5:
      return pipeline.flop().rotate(270);
    case 6:
      return pipeline.rotate(90);
    case 7:
      return pipeline.flop().rotate(90);
    case 8:
      return pipeline.rotate(270);
    default:
      return pipeline;
  }
}

async function normalizeOrientedImageWithSharp(
  inputBuffer: Buffer,
  mimeType: ValidatedImage['mimeType'],
  maxBytes: number,
  orientation: number,
  isAnimated: boolean,
  useAutoRotateFallback = false,
): Promise<Buffer> {
  const buildBasePipeline = (): Sharp => {
    const base = sharp(inputBuffer, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      animated: isAnimated && mimeType === 'image/webp',
      failOn: 'error',
    });
    const oriented = useAutoRotateFallback
      ? base.rotate()
      : applyExifOrientation(base, orientation);
    return oriented.keepIccProfile(); // Preserves Display P3 / sRGB colors without EXIF/GPS/XMP/IPTC
  };

  try {
    if (mimeType === 'image/jpeg') {
      let out = await buildBasePipeline().jpeg({ quality: 92 }).toBuffer();
      if (out.length > maxBytes) {
        out = await buildBasePipeline().jpeg({ quality: 85 }).toBuffer();
      }
      return stripJpegMetadataLossless(out).stripped;
    }

    if (mimeType === 'image/png') {
      const out = await buildBasePipeline().png({ compressionLevel: 6 }).toBuffer();
      return stripPngMetadataLossless(out).stripped;
    }

    // image/webp
    let out = await buildBasePipeline()
      .webp({ quality: 92, alphaQuality: 100 })
      .toBuffer();
    if (out.length > maxBytes) {
      out = await buildBasePipeline()
        .webp({ quality: 84, alphaQuality: 100 })
        .toBuffer();
    }
    return stripWebpMetadataLossless(out).stripped;
  } catch (err) {
    if (err instanceof ImageValidationError || err instanceof ImageTooLargeError) {
      throw err;
    }
    throw new ImageValidationError(
      'Unable to safely sanitize and orient uploaded image',
    );
  }
}

/**
 * Validates, strips EXIF/GPS/XMP/IPTC/comments/timestamps, physically applies mobile camera
 * orientation (EXIF Orientation 2..8) into upright pixels, preserves alpha/colors/animations,
 * and fail-closed verifies that zero sensitive metadata remains before permanent storage.
 */
export async function sanitizeAndValidateImage(
  rawBuffer: Buffer,
  maxBytes: number,
): Promise<SanitizedImage> {
  // 1. Strict magic-byte, header-dimension, and initial size validation
  const initial = validateImageBuffer(rawBuffer, maxBytes);

  let sanitizedBuffer: Buffer;
  let orientationNormalized = false;

  if (initial.mimeType === 'image/jpeg') {
    let parsed: JpegStripResult | null = null;
    try {
      parsed = stripJpegMetadataLossless(rawBuffer);
    } catch {
      // Fall back to sharp decode/re-encode if JPEG uses uncommon marker ordering; fail-closed if sharp rejects
      parsed = null;
    }

    if (parsed && parsed.orientation === 1) {
      sanitizedBuffer = parsed.stripped;
    } else if (parsed) {
      sanitizedBuffer = await normalizeOrientedImageWithSharp(
        parsed.stripped,
        'image/jpeg',
        maxBytes,
        parsed.orientation,
        false,
        false,
      );
      orientationNormalized = true;
    } else {
      sanitizedBuffer = await normalizeOrientedImageWithSharp(
        rawBuffer,
        'image/jpeg',
        maxBytes,
        1,
        false,
        true,
      );
      orientationNormalized = true;
    }
  } else if (initial.mimeType === 'image/png') {
    const parsed = stripPngMetadataLossless(rawBuffer);
    if (parsed.orientation === 1) {
      sanitizedBuffer = parsed.stripped;
    } else if (parsed.isAnimated) {
      throw new ImageValidationError(
        'Animated PNG images with EXIF rotation metadata cannot be safely normalized',
      );
    } else {
      sanitizedBuffer = await normalizeOrientedImageWithSharp(
        parsed.stripped,
        'image/png',
        maxBytes,
        parsed.orientation,
        false,
        false,
      );
      orientationNormalized = true;
    }
  } else {
    // image/webp
    const parsed = stripWebpMetadataLossless(rawBuffer);
    if (parsed.orientation === 1) {
      sanitizedBuffer = parsed.stripped;
    } else {
      sanitizedBuffer = await normalizeOrientedImageWithSharp(
        parsed.stripped,
        'image/webp',
        maxBytes,
        parsed.orientation,
        parsed.isAnimated,
        false,
      );
      orientationNormalized = true;
    }
  }

  if (sanitizedBuffer.length > maxBytes) {
    throw new ImageTooLargeError(
      'Image exceeds maximum allowed size after metadata sanitization',
    );
  }

  // 2. Fail-closed verification: zero sensitive metadata & valid post-sanitization dimensions/hash
  assertMetadataStripped(sanitizedBuffer, initial.mimeType);
  const finalMeta = validateImageBuffer(sanitizedBuffer, maxBytes);

  return {
    ...finalMeta,
    buffer: sanitizedBuffer,
    orientationNormalized,
  };
}
