import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltPaneServer } from '../src/app.js';
import {
  assertMetadataStripped,
  parseExifOrientation,
} from '../src/security/image-sanitizer.js';

function buildMultipart(
  filename: string,
  contentType: string,
  content: Buffer,
): { payload: Buffer; boundary: string } {
  const boundary = `----PaneF03Boundary${crypto.randomBytes(6).toString('hex')}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { payload: Buffer.concat([header, content, footer]), boundary };
}

/**
 * Builds a minimal valid little-endian TIFF/EXIF payload with Orientation tag (0x0112)
 * plus realistic sensitive strings (GPS coordinates + camera model).
 */
function buildTiffExifWithOrientationAndGps(orientation: number): Buffer {
  // Header (8) + IFD0 count (2) + 2 entries (24) + nextIFD (4) = 38 bytes
  // Entry 1: Make (0x010F, ASCII) pointing to offset 38
  // Entry 2: Orientation (0x0112, SHORT, count 1, value = orientation)
  const makeStr = Buffer.from('Apple iPhone 16 Pro GPS:59.3293N,18.0686E\0', 'ascii');
  const buf = Buffer.alloc(38 + makeStr.length);
  buf.write('II', 0, 'ascii');
  buf.writeUInt16LE(0x002a, 2);
  buf.writeUInt32LE(8, 4); // IFD0 at offset 8
  buf.writeUInt16LE(2, 8); // 2 entries

  // Entry 0: Tag 0x010F (Make)
  buf.writeUInt16LE(0x010f, 10);
  buf.writeUInt16LE(2, 12); // ASCII
  buf.writeUInt32LE(makeStr.length, 14);
  buf.writeUInt32LE(38, 18);

  // Entry 1: Tag 0x0112 (Orientation)
  buf.writeUInt16LE(0x0112, 22);
  buf.writeUInt16LE(3, 24); // SHORT
  buf.writeUInt32LE(1, 26);
  buf.writeUInt16LE(orientation, 30);

  // Next IFD = 0
  buf.writeUInt32LE(0, 34);
  makeStr.copy(buf, 38);
  return buf;
}

/**
 * Creates a JPEG segment buffer: [0xFF, marker, lenHi, lenLo, ...payload]
 */
function makeJpegSegment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

/**
 * Injects extra JPEG segments right after SOI (0xFF 0xD8) and optional trailing bytes after EOI.
 */
function injectJpegSegments(
  baseJpeg: Buffer,
  segments: Buffer[],
  trailingBytes?: Buffer,
): Buffer {
  const parts = [baseJpeg.subarray(0, 2), ...segments, baseJpeg.subarray(2)];
  if (trailingBytes) parts.push(trailingBytes);
  return Buffer.concat(parts);
}

/**
 * Creates a PNG chunk with valid CRC-32 so standard decoders (incl. sharp/libpng) accept it.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function injectPngChunksBeforeIend(
  basePng: Buffer,
  extraChunks: Buffer[],
  trailingBytes?: Buffer,
): Buffer {
  // Find IEND chunk (always last 12 bytes of a valid standard PNG)
  const iendStart = basePng.length - 12;
  expect(basePng.toString('ascii', iendStart + 4, iendStart + 8)).toBe('IEND');
  const parts = [
    basePng.subarray(0, iendStart),
    ...extraChunks,
    basePng.subarray(iendStart),
  ];
  if (trailingBytes) parts.push(trailingBytes);
  return Buffer.concat(parts);
}

/**
 * Builds an asymmetric 40x20 RGBA image where the top-left 10x10 quadrant is bright RED
 * and all other pixels are bright BLUE, letting tests verify exact pixel rotation after auto-orient.
 */
function makeAsymmetric40x20Raw(includeAlphaGradient = false): Buffer {
  const width = 40;
  const height = 20;
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const isTopLeft = x < 10 && y < 10;
      raw[idx] = isTopLeft ? 250 : 10; // R
      raw[idx + 1] = 15; // G
      raw[idx + 2] = isTopLeft ? 10 : 250; // B
      raw[idx + 3] = includeAlphaGradient
        ? x < 5
          ? 0
          : x < 10
            ? 128
            : 255
        : 255;
    }
  }
  return raw;
}

/**
 * Appends EXIF and/or XMP chunks into a WebP container and updates the VP8X header & RIFF length.
 */
function injectWebpMetadata(
  baseWebp: Buffer,
  opts: { exif?: Buffer; xmp?: Buffer },
): Buffer {
  const riffSize = baseWebp.readUInt32LE(4);
  const end = 8 + riffSize;
  const chunks: Array<{ fourcc: string; data: Buffer }> = [];
  let offset = 12;
  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let hasIcc = false;
  let hasAnim = false;

  while (offset + 8 <= end) {
    const fourcc = baseWebp.toString('ascii', offset, offset + 4);
    const size = baseWebp.readUInt32LE(offset + 4);
    const data = Buffer.from(baseWebp.subarray(offset + 8, offset + 8 + size));
    if (fourcc === 'VP8X') {
      hasIcc = (data[0]! & 0x20) !== 0;
      hasAlpha = (data[0]! & 0x10) !== 0;
      hasAnim = (data[0]! & 0x02) !== 0;
      width = 1 + (data[4]! | (data[5]! << 8) | (data[6]! << 16));
      height = 1 + (data[7]! | (data[8]! << 8) | (data[9]! << 16));
    } else {
      if (fourcc === 'ALPH') hasAlpha = true;
      if (fourcc === 'ICCP') hasIcc = true;
      if (fourcc === 'ANIM' || fourcc === 'ANMF') hasAnim = true;
      if (fourcc === 'VP8L' && width === 0) {
        const bits = data.readUInt32LE(1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
        hasAlpha = ((bits >> 28) & 1) === 1;
      } else if (fourcc === 'VP8 ' && width === 0) {
        width = data.readUInt16LE(6) & 0x3fff;
        height = data.readUInt16LE(8) & 0x3fff;
      }
      chunks.push({ fourcc, data });
    }
    offset += 8 + size + (size & 1);
  }

  const vp8x = Buffer.alloc(10);
  let flags = 0;
  if (hasIcc) flags |= 0x20;
  if (hasAlpha) flags |= 0x10;
  if (opts.exif) flags |= 0x08;
  if (opts.xmp) flags |= 0x04;
  if (hasAnim) flags |= 0x02;
  vp8x[0] = flags;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  vp8x[4] = wMinus1 & 0xff;
  vp8x[5] = (wMinus1 >> 8) & 0xff;
  vp8x[6] = (wMinus1 >> 16) & 0xff;
  vp8x[7] = hMinus1 & 0xff;
  vp8x[8] = (hMinus1 >> 8) & 0xff;
  vp8x[9] = (hMinus1 >> 16) & 0xff;

  const outChunks: Array<{ fourcc: string; data: Buffer }> = [
    { fourcc: 'VP8X', data: vp8x },
    ...chunks,
  ];
  if (opts.exif) outChunks.push({ fourcc: 'EXIF', data: opts.exif });
  if (opts.xmp) outChunks.push({ fourcc: 'XMP ', data: opts.xmp });

  const parts: Buffer[] = [];
  let totalPayload = 4; // 'WEBP'
  for (const c of outChunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(c.fourcc, 0, 4, 'ascii');
    hdr.writeUInt32LE(c.data.length, 4);
    parts.push(hdr, c.data);
    totalPayload += 8 + c.data.length;
    if ((c.data.length & 1) === 1) {
      parts.push(Buffer.from([0x00]));
      totalPayload += 1;
    }
  }

  const riffHdr = Buffer.alloc(12);
  riffHdr.write('RIFF', 0, 4, 'ascii');
  riffHdr.writeUInt32LE(totalPayload, 4);
  riffHdr.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([riffHdr, ...parts]);
}

interface AuthResult {
  user: { id: string; username: string };
  tokens: { accessToken: string; refreshToken: string };
}

describe('F-03 — EXIF, GPS, XMP, IPTC & Personal Metadata Sanitization + Orientation & Alpha Preservation', () => {
  const servers: BuiltPaneServer[] = [];
  const tempDirs: string[] = [];

  async function createTestServer(): Promise<{
    server: BuiltPaneServer;
    uploadsDir: string;
  }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-f03-'));
    tempDirs.push(dir);
    const uploadsDir = path.join(dir, 'uploads');
    const server = await buildApp({
      dataDir: dir,
      dbPath: path.join(dir, 'pane.db'),
      uploadsDir,
      authRateLimitMax: 200,
      assetUploadBurstMax: 50,
      avatarUploadRateLimitMax: 50,
    });
    servers.push(server);
    return { server, uploadsDir };
  }

  async function registerUser(
    server: BuiltPaneServer,
    username: string,
  ): Promise<AuthResult> {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username,
        email: `${username}@pane.test`,
        password: 'super-strong-password-123',
        displayName: username,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as AuthResult;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d && fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('strips EXIF, GPS, XMP, IPTC, COM comments, and trailing bytes losslessly from JPEG uploads on both /api/assets and /api/profile/avatar', async () => {
    const { server, uploadsDir } = await createTestServer();
    const alice = await registerUser(server, 'alice');

    const baseJpeg = await sharp(makeAsymmetric40x20Raw(), {
      raw: { width: 40, height: 20, channels: 4 },
    })
      .jpeg({ quality: 92 })
      .toBuffer();

    const exifPayload = Buffer.concat([
      Buffer.from('Exif\0\0', 'ascii'),
      buildTiffExifWithOrientationAndGps(1),
    ]);
    const xmpPayload = Buffer.from(
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><exif:GPSLatitude>59,19.76N</exif:GPSLatitude><dc:creator>SecretOwner</dc:creator></x:xmpmeta>',
      'utf8',
    );
    const iptcPayload = Buffer.from('Photoshop 3.0\0SecretIptcCityStockholm', 'utf8');
    const comPayload = Buffer.from('SecretCameraComment123', 'utf8');
    const trailing = Buffer.from('TRAILING_POLYGLOT_PAYLOAD', 'utf8');

    const dirtyJpeg = injectJpegSegments(
      baseJpeg,
      [
        makeJpegSegment(0xe1, exifPayload),
        makeJpegSegment(0xe1, xmpPayload),
        makeJpegSegment(0xed, iptcPayload),
        makeJpegSegment(0xfe, comPayload),
      ],
      trailing,
    );

    // Confirm dirty JPEG really contains the sensitive strings before upload
    expect(dirtyJpeg.toString('latin1')).toContain('GPS:59.3293N');
    expect(dirtyJpeg.toString('latin1')).toContain('SecretOwner');
    expect(dirtyJpeg.toString('latin1')).toContain('SecretIptcCityStockholm');
    expect(dirtyJpeg.toString('latin1')).toContain('SecretCameraComment123');
    expect(dirtyJpeg.toString('latin1')).toContain('TRAILING_POLYGLOT_PAYLOAD');

    // 1. Upload via POST /api/assets?kind=wallpaper
    const assetMp = buildMultipart('photo.jpg', 'image/jpeg', dirtyJpeg);
    const assetRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${assetMp.boundary}`,
      },
      payload: assetMp.payload,
    });
    expect(assetRes.statusCode).toBe(201);
    const assetId = assetRes.json().asset.id as string;

    const dlAsset = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(dlAsset.statusCode).toBe(200);
    const cleanAssetBytes = dlAsset.rawPayload;

    // 2. Upload via POST /api/profile/avatar
    const avatarMp = buildMultipart('avatar.jpg', 'image/jpeg', dirtyJpeg);
    const avatarRes = await server.app.inject({
      method: 'POST',
      url: '/api/profile/avatar',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${avatarMp.boundary}`,
      },
      payload: avatarMp.payload,
    });
    expect(avatarRes.statusCode).toBe(200);
    const avatarAssetId = avatarRes.json().user.avatarAssetId as string;

    const dlAvatar = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${avatarAssetId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(dlAvatar.statusCode).toBe(200);
    const cleanAvatarBytes = dlAvatar.rawPayload;

    // Verify BOTH stored & downloaded files have ZERO sensitive metadata and preserve exact image pixels
    for (const cleanBytes of [cleanAssetBytes, cleanAvatarBytes]) {
      assertMetadataStripped(cleanBytes, 'image/jpeg');
      const text = cleanBytes.toString('latin1');
      expect(text).not.toContain('iPhone');
      expect(text).not.toContain('GPS:59.3293N');
      expect(text).not.toContain('SecretOwner');
      expect(text).not.toContain('SecretIptcCityStockholm');
      expect(text).not.toContain('SecretCameraComment123');
      expect(text).not.toContain('TRAILING_POLYGLOT_PAYLOAD');

      const meta = await sharp(cleanBytes).metadata();
      expect(meta.width).toBe(40);
      expect(meta.height).toBe(20);
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.iptc).toBeUndefined();
      expect(meta.orientation).toBeUndefined();

      // Lossless JPEG segment stripping -> decoded pixels match original baseJpeg bit-for-bit!
      const origPixels = await sharp(baseJpeg).raw().toBuffer();
      const cleanPixels = await sharp(cleanBytes).raw().toBuffer();
      expect(cleanPixels.equals(origPixels)).toBe(true);
    }

    // Verify NO unstripped copy exists anywhere in uploadsDir
    const diskFiles = fs.readdirSync(uploadsDir);
    expect(diskFiles.length).toBe(2);
    for (const f of diskFiles) {
      const diskText = fs.readFileSync(path.join(uploadsDir, f)).toString('latin1');
      expect(diskText).not.toContain('GPS:59.3293N');
      expect(diskText).not.toContain('SecretOwner');
    }
  });

  it('physically auto-orients mobile camera JPEGs (Orientation 6, 3, 8) upright while stripping all EXIF and GPS', async () => {
    const { server } = await createTestServer();
    const alice = await registerUser(server, 'alice');

    const baseJpeg = await sharp(makeAsymmetric40x20Raw(), {
      raw: { width: 40, height: 20, channels: 4 },
    })
      .jpeg({ quality: 95 })
      .toBuffer();

    const cases: Array<{
      orientation: number;
      expectedW: number;
      expectedH: number;
      redSample: { x: number; y: number };
      blueSample: { x: number; y: number };
    }> = [
      // Orientation 6 = 90° CW: 40x20 becomes 20x40, top-left red moves to top-right
      {
        orientation: 6,
        expectedW: 20,
        expectedH: 40,
        redSample: { x: 15, y: 4 },
        blueSample: { x: 4, y: 4 },
      },
      // Orientation 3 = 180°: 40x20 stays 40x20, top-left red moves to bottom-right
      {
        orientation: 3,
        expectedW: 40,
        expectedH: 20,
        redSample: { x: 35, y: 15 },
        blueSample: { x: 4, y: 4 },
      },
      // Orientation 8 = 270° CW (90° CCW): 40x20 becomes 20x40, top-left red moves to bottom-left
      {
        orientation: 8,
        expectedW: 20,
        expectedH: 40,
        redSample: { x: 4, y: 35 },
        blueSample: { x: 15, y: 4 },
      },
    ];

    for (const tc of cases) {
      const exif = Buffer.concat([
        Buffer.from('Exif\0\0', 'ascii'),
        buildTiffExifWithOrientationAndGps(tc.orientation),
      ]);
      expect(parseExifOrientation(exif)).toBe(tc.orientation);

      const mobilePhoto = injectJpegSegments(baseJpeg, [
        makeJpegSegment(0xe1, exif),
      ]);

      const mp = buildMultipart(`mobile-o${tc.orientation}.jpg`, 'image/jpeg', mobilePhoto);
      const upRes = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(upRes.statusCode).toBe(201);
      const asset = upRes.json().asset as { id: string; width: number; height: number };
      expect(asset.width).toBe(tc.expectedW);
      expect(asset.height).toBe(tc.expectedH);

      const dl = await server.app.inject({
        method: 'GET',
        url: `/api/assets/${asset.id}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      expect(dl.statusCode).toBe(200);
      const bytes = dl.rawPayload;

      // Zero EXIF / GPS / Orientation tag remaining
      assertMetadataStripped(bytes, 'image/jpeg');
      expect(bytes.toString('latin1')).not.toContain('GPS:59.3293N');
      const meta = await sharp(bytes).metadata();
      expect(meta.width).toBe(tc.expectedW);
      expect(meta.height).toBe(tc.expectedH);
      expect(meta.exif).toBeUndefined();
      expect(meta.orientation).toBeUndefined();

      // Verify raw pixels without applying any orientation transform (exact behavior of Android BitmapFactory!)
      const { data, info } = await sharp(bytes)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const getPixel = (x: number, y: number) => {
        const idx = (y * info.width + x) * info.channels;
        return { r: data[idx]!, g: data[idx + 1]!, b: data[idx + 2]! };
      };
      const redPx = getPixel(tc.redSample.x, tc.redSample.y);
      const bluePx = getPixel(tc.blueSample.x, tc.blueSample.y);
      expect(redPx.r).toBeGreaterThan(200);
      expect(redPx.b).toBeLessThan(60);
      expect(bluePx.b).toBeGreaterThan(200);
      expect(bluePx.r).toBeLessThan(60);
    }
  });

  it('strips PNG eXIf/tEXt/iTXt/tIME metadata while preserving alpha transparency losslessly and supporting rotated PNGs', async () => {
    const { server } = await createTestServer();
    const alice = await registerUser(server, 'alice');

    const rawRgba = makeAsymmetric40x20Raw(true);
    const basePng = await sharp(rawRgba, {
      raw: { width: 40, height: 20, channels: 4 },
    })
      .png()
      .toBuffer();

    // 1. Static transparent PNG with eXIf (GPS), tEXt, iTXt (XMP), tIME, and trailing data
    const dirtyPng = injectPngChunksBeforeIend(
      basePng,
      [
        makePngChunk('eXIf', buildTiffExifWithOrientationAndGps(1)),
        makePngChunk('tEXt', Buffer.from('Author\0SecretPngAuthor', 'latin1')),
        makePngChunk(
          'iTXt',
          Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>SecretPngXmp</x:xmpmeta>', 'utf8'),
        ),
        makePngChunk('tIME', Buffer.from([0x07, 0xea, 12, 5, 10, 0, 0])),
      ],
      Buffer.from('PNG_TRAILING_DATA', 'ascii'),
    );

    const mp = buildMultipart('sticker.png', 'image/png', dirtyPng);
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticker',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${mp.boundary}`,
      },
      payload: mp.payload,
    });
    expect(res.statusCode).toBe(201);

    const dl = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${res.json().asset.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(dl.statusCode).toBe(200);
    const cleanPng = dl.rawPayload;

    assertMetadataStripped(cleanPng, 'image/png');
    const pngText = cleanPng.toString('latin1');
    expect(pngText).not.toContain('GPS:59.3293N');
    expect(pngText).not.toContain('SecretPngAuthor');
    expect(pngText).not.toContain('SecretPngXmp');
    expect(pngText).not.toContain('PNG_TRAILING_DATA');

    // Exact bit-for-bit RGBA transparency preserved losslessly
    const meta = await sharp(cleanPng).metadata();
    expect(meta.hasAlpha).toBe(true);
    expect(meta.exif).toBeUndefined();
    const decodedPixels = await sharp(cleanPng).ensureAlpha().raw().toBuffer();
    expect(decodedPixels.equals(rawRgba)).toBe(true);

    // 2. Rotated transparent PNG (eXIf Orientation = 6) -> physically upright 20x40 with alpha intact
    const rotatedPng = injectPngChunksBeforeIend(basePng, [
      makePngChunk('eXIf', buildTiffExifWithOrientationAndGps(6)),
    ]);
    const rotMp = buildMultipart('rot.png', 'image/png', rotatedPng);
    const rotRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticky_preview',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${rotMp.boundary}`,
      },
      payload: rotMp.payload,
    });
    expect(rotRes.statusCode).toBe(201);
    expect(rotRes.json().asset.width).toBe(20);
    expect(rotRes.json().asset.height).toBe(40);

    const rotDl = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${rotRes.json().asset.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    assertMetadataStripped(rotDl.rawPayload, 'image/png');
    const rotMeta = await sharp(rotDl.rawPayload).metadata();
    expect(rotMeta.width).toBe(20);
    expect(rotMeta.height).toBe(40);
    expect(rotMeta.hasAlpha).toBe(true);
    expect(rotMeta.exif).toBeUndefined();
    expect(rotMeta.orientation).toBeUndefined();
  });

  it('strips EXIF and XMP from static transparent WebP, rotated WebP, and animated WebP while preserving alpha and animation frames', async () => {
    const { server } = await createTestServer();
    const alice = await registerUser(server, 'alice');

    const rawRgba = makeAsymmetric40x20Raw(true);

    // 1. Static transparent lossless WebP with EXIF (GPS) + XMP
    const baseWebp = await sharp(rawRgba, {
      raw: { width: 40, height: 20, channels: 4 },
    })
      .webp({ lossless: true })
      .toBuffer();

    const dirtyWebp = injectWebpMetadata(baseWebp, {
      exif: buildTiffExifWithOrientationAndGps(1),
      xmp: Buffer.from('<x:xmpmeta>SecretWebpXmpGPS</x:xmpmeta>', 'utf8'),
    });

    const mp1 = buildMultipart('sticker.webp', 'image/webp', dirtyWebp);
    const res1 = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticker',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${mp1.boundary}`,
      },
      payload: mp1.payload,
    });
    expect(res1.statusCode).toBe(201);

    const dl1 = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${res1.json().asset.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    assertMetadataStripped(dl1.rawPayload, 'image/webp');
    expect(dl1.rawPayload.toString('latin1')).not.toContain('GPS:59.3293N');
    expect(dl1.rawPayload.toString('latin1')).not.toContain('SecretWebpXmpGPS');
    const meta1 = await sharp(dl1.rawPayload).metadata();
    expect(meta1.hasAlpha).toBe(true);
    expect(meta1.exif).toBeUndefined();
    expect(meta1.xmp).toBeUndefined();
    const baseWebpPixels = await sharp(baseWebp).ensureAlpha().raw().toBuffer();
    const pixels1 = await sharp(dl1.rawPayload).ensureAlpha().raw().toBuffer();
    expect(pixels1.equals(baseWebpPixels)).toBe(true);
    // Explicitly confirm transparent (alpha=0), semi-transparent (alpha=128), and opaque (alpha=255) pixels
    expect(pixels1[3]).toBe(0); // (x=0, y=0)
    expect(pixels1[6 * 4 + 3]).toBe(128); // (x=6, y=0)
    expect(pixels1[15 * 4 + 3]).toBe(255); // (x=15, y=0)

    // 2. Rotated transparent WebP (Orientation = 6) -> physically rotated to 20x40, alpha intact, EXIF stripped
    const rotatedWebp = injectWebpMetadata(baseWebp, {
      exif: buildTiffExifWithOrientationAndGps(6),
    });
    const mp2 = buildMultipart('rot.webp', 'image/webp', rotatedWebp);
    const res2 = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=wallpaper',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${mp2.boundary}`,
      },
      payload: mp2.payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.json().asset.width).toBe(20);
    expect(res2.json().asset.height).toBe(40);

    const dl2 = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${res2.json().asset.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    assertMetadataStripped(dl2.rawPayload, 'image/webp');
    const meta2 = await sharp(dl2.rawPayload).metadata();
    expect(meta2.width).toBe(20);
    expect(meta2.height).toBe(40);
    expect(meta2.hasAlpha).toBe(true);
    expect(meta2.exif).toBeUndefined();
    expect(meta2.orientation).toBeUndefined();

    // 3. Animated 2-frame WebP with EXIF + XMP -> preserves both frames while stripping EXIF + XMP
    const frame2Raw = Buffer.alloc(40 * 20 * 4, 25);
    for (let i = 3; i < frame2Raw.length; i += 4) frame2Raw[i] = 255;
    const twoFramesRaw = Buffer.concat([rawRgba, frame2Raw]);
    const baseAnimWebp = await sharp(twoFramesRaw, {
      raw: { width: 40, height: 40, channels: 4, pageHeight: 20 },
    })
      .webp({ loop: 0, delay: [100, 100] })
      .toBuffer();
    expect((await sharp(baseAnimWebp, { animated: true }).metadata()).pages).toBe(2);

    const dirtyAnimWebp = injectWebpMetadata(baseAnimWebp, {
      exif: buildTiffExifWithOrientationAndGps(1),
      xmp: Buffer.from('<x:xmpmeta>SecretAnimWebpXmp</x:xmpmeta>', 'utf8'),
    });

    const mp3 = buildMultipart('anim.webp', 'image/webp', dirtyAnimWebp);
    const res3 = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticker',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${mp3.boundary}`,
      },
      payload: mp3.payload,
    });
    expect(res3.statusCode).toBe(201);

    const dl3 = await server.app.inject({
      method: 'GET',
      url: `/api/assets/${res3.json().asset.id}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    assertMetadataStripped(dl3.rawPayload, 'image/webp');
    expect(dl3.rawPayload.toString('latin1')).not.toContain('GPS:59.3293N');
    expect(dl3.rawPayload.toString('latin1')).not.toContain('SecretAnimWebpXmp');
    const animMeta = await sharp(dl3.rawPayload, { animated: true }).metadata();
    expect(animMeta.pages).toBe(2);
    expect(animMeta.exif).toBeUndefined();
    expect(animMeta.xmp).toBeUndefined();
  });

  it('rejects unsupported formats (GIF, SVG, HEIC, TIFF, BMP) and unrotatable APNG with EXIF orientation, storing zero files on disk', async () => {
    const { server, uploadsDir } = await createTestServer();
    const alice = await registerUser(server, 'alice');

    const unsupportedSamples: Array<{ name: string; mime: string; bytes: Buffer }> = [
      { name: 'anim.gif', mime: 'image/gif', bytes: Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary') },
      { name: 'vec.svg', mime: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
      { name: 'iphone.heic', mime: 'image/heic', bytes: Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00heicmif1', 'binary') },
      { name: 'scan.tif', mime: 'image/tiff', bytes: Buffer.from('II*\x00\x08\x00\x00\x00', 'binary') },
      { name: 'old.bmp', mime: 'image/bmp', bytes: Buffer.from('BM\x36\x00\x00\x00\x00\x00\x00\x00', 'binary') },
    ];

    for (const sample of unsupportedSamples) {
      const mp = buildMultipart(sample.name, sample.mime, sample.bytes);
      const res = await server.app.inject({
        method: 'POST',
        url: '/api/assets?kind=wallpaper',
        headers: {
          authorization: `Bearer ${alice.tokens.accessToken}`,
          'content-type': `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(400);
    }

    // Animated PNG (acTL) combined with EXIF Orientation != 1 cannot be safely auto-oriented -> rejected 400
    const basePng = await sharp(makeAsymmetric40x20Raw(), {
      raw: { width: 40, height: 20, channels: 4 },
    })
      .png()
      .toBuffer();
    const acTlData = Buffer.alloc(8);
    acTlData.writeUInt32BE(2, 0); // num_frames = 2
    acTlData.writeUInt32BE(0, 4); // num_plays = 0
    const apngWithRotation = injectPngChunksBeforeIend(basePng, [
      makePngChunk('acTL', acTlData),
      makePngChunk('eXIf', buildTiffExifWithOrientationAndGps(6)),
    ]);

    const apngMp = buildMultipart('rot-apng.png', 'image/png', apngWithRotation);
    const apngRes = await server.app.inject({
      method: 'POST',
      url: '/api/assets?kind=sticker',
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'content-type': `multipart/form-data; boundary=${apngMp.boundary}`,
      },
      payload: apngMp.payload,
    });
    expect(apngRes.statusCode).toBe(400);

    // Zero files stored on disk and zero asset rows committed
    const diskFiles = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
    expect(diskFiles.length).toBe(0);
    const countRow = server.db.sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM assets WHERE owner_id = ?')
      .get(alice.user.id) as { cnt: number };
    expect(countRow.cnt).toBe(0);
  });
});
