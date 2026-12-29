import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createDelaIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = size * 0.24;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter: None

    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;

      // Signed distance for rounded square
      const cx = Math.abs(x + 0.5 - size / 2) - (size / 2 - radius);
      const cy = Math.abs(y + 0.5 - size / 2) - (size / 2 - radius);
      const outside = Math.hypot(Math.max(cx, 0), Math.max(cy, 0)) - radius;

      if (outside > 0.5) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const alpha = outside > -0.5 ? Math.round((0.5 - outside) * 255) : 255;

      // Soft graphite vertical gradient background
      const t = y / size;
      let r = Math.round(24 + t * 28);
      let g = Math.round(25 + t * 30);
      let b = Math.round(30 + t * 36);

      // Minimalist overlapping white glass dela frames
      const nx = x / size;
      const ny = y / size;
      const inBackDela = nx >= 0.24 && nx <= 0.64 && ny >= 0.24 && ny <= 0.64;
      const inFrontDela = nx >= 0.36 && nx <= 0.76 && ny >= 0.36 && ny <= 0.76;

      if (inBackDela && !inFrontDela) {
        r = Math.round(r * 0.55 + 255 * 0.45);
        g = Math.round(g * 0.55 + 255 * 0.45);
        b = Math.round(b * 0.55 + 255 * 0.45);
      } else if (inFrontDela) {
        r = 248;
        g = 248;
        b = 250;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = alpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createIcoFromPng(pngBuf, size) {
  // ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes) + PNG data
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: ICO
  header.writeUInt16LE(1, 4); // count: 1
  header[6] = size >= 256 ? 0 : size; // width
  header[7] = size >= 256 ? 0 : size; // height
  header[8] = 0; // palette
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bpp
  header.writeUInt32LE(pngBuf.length, 14); // image bytes
  header.writeUInt32LE(22, 18); // offset
  return Buffer.concat([header, pngBuf]);
}

const outDir = path.resolve(import.meta.dirname, '../apps/client/src-tauri/icons');
fs.mkdirSync(outDir, { recursive: true });

const png32 = createDelaIconPng(32);
const png128 = createDelaIconPng(128);
const ico = createIcoFromPng(png128, 128);

fs.writeFileSync(path.join(outDir, '32x32.png'), png32);
fs.writeFileSync(path.join(outDir, '128x128.png'), png128);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log('Generated Dela icons in', outDir);
