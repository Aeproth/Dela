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

function encodeRgbaPng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function blendPixel(buf, width, height, x, y, r, g, b, alpha) {
  if (x < 0 || y < 0 || x >= width || y >= height || alpha <= 0) return;
  const idx = (y * width + x) * 4;
  const a = Math.min(1, alpha);
  const dstA = buf[idx + 3] / 255;
  const outA = a + dstA * (1 - a);
  if (outA <= 0) return;
  buf[idx] = clampByte((r * a + buf[idx] * dstA * (1 - a)) / outA);
  buf[idx + 1] = clampByte((g * a + buf[idx + 1] * dstA * (1 - a)) / outA);
  buf[idx + 2] = clampByte((b * a + buf[idx + 2] * dstA * (1 - a)) / outA);
  buf[idx + 3] = clampByte(outA * 255);
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function drawRoundedCard(buf, width, height, cx, cy, w, h, r, color, alpha, borderColor = null, borderWidth = 0) {
  const hw = w / 2;
  const hh = h / 2;
  const x0 = Math.max(0, Math.floor(cx - hw - 3));
  const x1 = Math.min(width - 1, Math.ceil(cx + hw + 3));
  const y0 = Math.max(0, Math.floor(cy - hh - 3));
  const y1 = Math.min(height - 1, Math.ceil(cy + hh + 3));

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const d = sdRoundedBox(x + 0.5, y + 0.5, cx, cy, hw, hh, r);
      if (d < 0.75) {
        const cov = Math.max(0, Math.min(1, 0.5 - d));
        blendPixel(buf, width, height, x, y, color[0], color[1], color[2], alpha * cov);
        if (borderColor && borderWidth > 0 && d > -borderWidth) {
          const bCov = Math.max(0, Math.min(1, 1 - Math.abs(d + borderWidth * 0.5) / (borderWidth * 0.6 + 0.5)));
          blendPixel(buf, width, height, x, y, borderColor[0], borderColor[1], borderColor[2], borderColor[3] * cov * bCov);
        }
      }
    }
  }
}

function drawSoftGlow(buf, width, height, cx, cy, radius, color, peakAlpha) {
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / radius;
      if (dist < 1) {
        const falloff = (1 - dist) * (1 - dist);
        blendPixel(buf, width, height, x, y, color[0], color[1], color[2], peakAlpha * falloff);
      }
    }
  }
}

function drawPaneEmblem(buf, width, height, cx, cy, boxSize) {
  // Back frosted glass pane
  const s = boxSize;
  drawRoundedCard(
    buf,
    width,
    height,
    cx - s * 0.11,
    cy - s * 0.11,
    s * 0.52,
    s * 0.52,
    s * 0.10,
    [255, 255, 255],
    0.34,
    [255, 255, 255, 0.55],
    Math.max(1.5, s * 0.008),
  );
  // Subtle drop shadow under front pane
  drawSoftGlow(buf, width, height, cx + s * 0.11, cy + s * 0.14, s * 0.42, [0, 0, 0], 0.34);
  // Crisp white front pane
  drawRoundedCard(
    buf,
    width,
    height,
    cx + s * 0.11,
    cy + s * 0.11,
    s * 0.52,
    s * 0.52,
    s * 0.10,
    [250, 250, 252],
    0.98,
    [255, 255, 255, 0.9],
    Math.max(1.5, s * 0.008),
  );
  // Accent butter sticky dot inside front pane (signature playful touch)
  drawRoundedCard(
    buf,
    width,
    height,
    cx + s * 0.21,
    cy + s * 0.01,
    s * 0.16,
    s * 0.16,
    s * 0.036,
    [255, 232, 133],
    0.98,
    [235, 200, 90, 0.85],
    Math.max(1.2, s * 0.006),
  );
  // Signature accent blue dot
  drawSoftGlow(buf, width, height, cx + s * 0.02, cy + s * 0.21, s * 0.07, [0, 113, 227], 0.95);
}

// 1. Generate 512x512 Google Play Hi-Res App Icon (full-bleed square; Play masks corners dynamically)
function buildPlayIcon512() {
  const w = 512;
  const h = 512;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const t = y / h;
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      buf[idx] = clampByte(20 + t * 24 + (x / w) * 8);
      buf[idx + 1] = clampByte(22 + t * 26 + (x / w) * 8);
      buf[idx + 2] = clampByte(28 + t * 34 + (x / w) * 14);
      buf[idx + 3] = 255;
    }
  }
  drawSoftGlow(buf, w, h, 140, 120, 320, [0, 113, 227], 0.24);
  drawSoftGlow(buf, w, h, 400, 410, 290, [175, 82, 222], 0.16);
  drawPaneEmblem(buf, w, h, w / 2, h / 2, 340);
  return encodeRgbaPng(w, h, buf);
}

// 2. Generate 1024x500 Google Play Feature Graphic (clean minimalist composition)
function buildFeatureGraphic1024x500() {
  const w = 1024;
  const h = 500;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const ty = y / h;
    for (let x = 0; x < w; x += 1) {
      const tx = x / w;
      const idx = (y * w + x) * 4;
      buf[idx] = clampByte(18 + ty * 20 + tx * 14);
      buf[idx + 1] = clampByte(20 + ty * 22 + tx * 16);
      buf[idx + 2] = clampByte(26 + ty * 30 + tx * 24);
      buf[idx + 3] = 255;
    }
  }
  drawSoftGlow(buf, w, h, 260, 240, 340, [0, 113, 227], 0.26);
  drawSoftGlow(buf, w, h, 780, 190, 300, [255, 204, 0], 0.14);
  drawSoftGlow(buf, w, h, 720, 380, 280, [175, 82, 222], 0.18);

  // Left: Pane icon tile
  drawRoundedCard(buf, w, h, 250, 250, 248, 248, 56, [30, 33, 42], 0.92, [255, 255, 255, 0.22], 2);
  drawPaneEmblem(buf, w, h, 250, 250, 200);

  // Right: Stylized abstract shared screen & sticky-note cards (visual motif without fake screenshots)
  drawRoundedCard(buf, w, h, 645, 250, 178, 308, 30, [248, 248, 251], 0.96, [255, 255, 255, 0.85], 2);
  drawRoundedCard(buf, w, h, 645, 198, 134, 108, 18, [0, 113, 227], 0.14);
  drawRoundedCard(buf, w, h, 616, 294, 78, 66, 14, [255, 247, 204], 0.98, [235, 217, 138, 0.9], 1.5);
  drawRoundedCard(buf, w, h, 682, 316, 72, 62, 14, [223, 240, 255], 0.98, [168, 209, 247, 0.9], 1.5);

  // Overlapping desktop screen card behind right
  drawRoundedCard(buf, w, h, 835, 255, 216, 150, 22, [255, 255, 255], 0.14, [255, 255, 255, 0.34], 2);
  drawRoundedCard(buf, w, h, 835, 255, 186, 120, 14, [239, 229, 255], 0.22);
  drawRoundedCard(buf, w, h, 868, 232, 68, 54, 12, [255, 227, 236], 0.96, [247, 181, 201, 0.9], 1.5);

  return encodeRgbaPng(w, h, buf);
}

const outDir = path.resolve(import.meta.dirname, '../docs/play-store-assets');
fs.mkdirSync(outDir, { recursive: true });

const iconPath = path.join(outDir, 'pane-app-icon-512x512.png');
const featurePath = path.join(outDir, 'pane-feature-graphic-1024x500.png');
const iconBuf = buildPlayIcon512();
const featureBuf = buildFeatureGraphic1024x500();

fs.writeFileSync(iconPath, iconBuf);
fs.writeFileSync(featurePath, featureBuf);
console.log(`ICON_OK|${iconPath}|${iconBuf.length}B|${iconBuf.readUInt32BE(16)}x${iconBuf.readUInt32BE(20)}`);
console.log(`FEATURE_OK|${featurePath}|${featureBuf.length}B|${featureBuf.readUInt32BE(16)}x${featureBuf.readUInt32BE(20)}`);
