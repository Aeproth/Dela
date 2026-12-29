//! Native Windows headless Canvas/Surface renderer (no WebView2 or browser required).
//!
//! Decodes JPEG/PNG/WebP/BMP assets natively via Windows Imaging Component (WIC),
//! renders canonical `SurfaceRenderDocument` layers (background crop/rotate/flipX/filters/
//! optical Fisheye + strokes + shapes + images + ClearType GDI text + emoji/stickers +
//! sticky notes) at exact Windows monitor resolution, and encodes PNG output via `png`.

use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::File;
use std::io::BufWriter;
use std::path::Path;
use std::ptr;

use serde_json::Value;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, RECT, RPC_E_CHANGED_MODE};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW,
    SelectObject, SetBkMode, SetTextColor, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CLEARTYPE_QUALITY,
    CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_LEFT,
    DT_NOPREFIX, DT_RIGHT, DT_WORDBREAK, FF_DONTCARE, OUT_TT_PRECIS, TRANSPARENT,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppRGBA, IWICImagingFactory,
    WICBitmapDitherTypeNone, WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnLoad,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};

const FISHEYE_POWER_FACTOR: f32 = 2.4;
const LUT_SIZE: usize = 1024;

#[derive(Debug, Clone)]
pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

impl RgbaImage {
    pub fn filled(width: u32, height: u32, color: [u8; 4]) -> Self {
        let count = (width as usize).saturating_mul(height as usize);
        let mut pixels = Vec::with_capacity(count * 4);
        for _ in 0..count {
            pixels.extend_from_slice(&color);
        }
        Self {
            width,
            height,
            pixels,
        }
    }

    #[inline]
    pub fn blend_pixel(&mut self, x: i32, y: i32, r: u8, g: u8, b: u8, a: u8) {
        if a == 0 || x < 0 || y < 0 || x >= self.width as i32 || y >= self.height as i32 {
            return;
        }
        let idx = ((y as usize) * (self.width as usize) + (x as usize)) * 4;
        if a == 255 {
            self.pixels[idx] = r;
            self.pixels[idx + 1] = g;
            self.pixels[idx + 2] = b;
            self.pixels[idx + 3] = 255;
            return;
        }
        let sa = (a as u32) * 257;
        let inv = 65535 - sa;
        let dr = self.pixels[idx] as u32;
        let dg = self.pixels[idx + 1] as u32;
        let db = self.pixels[idx + 2] as u32;
        self.pixels[idx] = (((r as u32) * sa + dr * inv) >> 16) as u8;
        self.pixels[idx + 1] = (((g as u32) * sa + dg * inv) >> 16) as u8;
        self.pixels[idx + 2] = (((b as u32) * sa + db * inv) >> 16) as u8;
        self.pixels[idx + 3] = 255;
    }

    #[inline]
    fn sample_bilinear(&self, fx: f32, fy: f32) -> [f32; 4] {
        let max_x = (self.width.saturating_sub(1)) as f32;
        let max_y = (self.height.saturating_sub(1)) as f32;
        let cx = fx.clamp(0.0, max_x);
        let cy = fy.clamp(0.0, max_y);
        let x0 = cx.floor() as u32;
        let y0 = cy.floor() as u32;
        let x1 = (x0 + 1).min(self.width.saturating_sub(1));
        let y1 = (y0 + 1).min(self.height.saturating_sub(1));
        let tx = cx - x0 as f32;
        let ty = cy - y0 as f32;
        let itx = 1.0 - tx;
        let ity = 1.0 - ty;
        let w00 = itx * ity;
        let w10 = tx * ity;
        let w01 = itx * ty;
        let w11 = tx * ty;

        let stride = self.width as usize;
        let i00 = ((y0 as usize) * stride + (x0 as usize)) * 4;
        let i10 = ((y0 as usize) * stride + (x1 as usize)) * 4;
        let i01 = ((y1 as usize) * stride + (x0 as usize)) * 4;
        let i11 = ((y1 as usize) * stride + (x1 as usize)) * 4;

        let p = &self.pixels;
        [
            p[i00] as f32 * w00 + p[i10] as f32 * w10 + p[i01] as f32 * w01 + p[i11] as f32 * w11,
            p[i00 + 1] as f32 * w00
                + p[i10 + 1] as f32 * w10
                + p[i01 + 1] as f32 * w01
                + p[i11 + 1] as f32 * w11,
            p[i00 + 2] as f32 * w00
                + p[i10 + 2] as f32 * w10
                + p[i01 + 2] as f32 * w01
                + p[i11 + 2] as f32 * w11,
            p[i00 + 3] as f32 * w00
                + p[i10 + 3] as f32 * w10
                + p[i01 + 3] as f32 * w01
                + p[i11 + 3] as f32 * w11,
        ]
    }
}

struct ComInitGuard(bool);

impl ComInitGuard {
    fn init() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr.is_ok() && hr != RPC_E_CHANGED_MODE)
    }
}

impl Drop for ComInitGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/// Decodes PNG, JPEG, WebP, BMP, or GIF image bytes into 32-bit RGBA using Windows WIC,
/// with pure-Rust `png` decoder fallback.
pub fn decode_image_rgba(bytes: &[u8]) -> Result<RgbaImage, String> {
    if bytes.is_empty() {
        return Err("Empty image payload".into());
    }
    if let Ok(img) = decode_via_wic(bytes) {
        return Ok(img);
    }
    decode_via_png_crate(bytes)
}

fn decode_via_wic(bytes: &[u8]) -> Result<RgbaImage, String> {
    let _com = ComInitGuard::init();
    unsafe {
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("WIC factory creation failed: {e}"))?;
        let stream = factory
            .CreateStream()
            .map_err(|e| format!("WIC CreateStream failed: {e}"))?;
        stream
            .InitializeFromMemory(bytes)
            .map_err(|e| format!("WIC InitializeFromMemory failed: {e}"))?;
        let decoder = factory
            .CreateDecoderFromStream(&stream, ptr::null(), WICDecodeMetadataCacheOnLoad)
            .map_err(|e| format!("WIC CreateDecoderFromStream failed: {e}"))?;
        let frame = decoder
            .GetFrame(0)
            .map_err(|e| format!("WIC GetFrame(0) failed: {e}"))?;
        let mut width: u32 = 0;
        let mut height: u32 = 0;
        frame
            .GetSize(&mut width, &mut height)
            .map_err(|e| format!("WIC GetSize failed: {e}"))?;
        if width == 0 || height == 0 || width > 12000 || height > 12000 {
            return Err(format!("Unsupported decoded dimensions: {width}x{height}"));
        }
        let converter = factory
            .CreateFormatConverter()
            .map_err(|e| format!("WIC CreateFormatConverter failed: {e}"))?;
        converter
            .Initialize(
                &frame,
                &GUID_WICPixelFormat32bppRGBA,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
            .map_err(|e| format!("WIC FormatConverter Initialize failed: {e}"))?;

        let stride = width.checked_mul(4).ok_or("Stride overflow")?;
        let total = (stride as usize)
            .checked_mul(height as usize)
            .ok_or("Buffer size overflow")?;
        let mut pixels = vec![0u8; total];
        converter
            .CopyPixels(ptr::null(), stride, &mut pixels)
            .map_err(|e| format!("WIC CopyPixels failed: {e}"))?;

        Ok(RgbaImage {
            width,
            height,
            pixels,
        })
    }
}

fn decode_via_png_crate(bytes: &[u8]) -> Result<RgbaImage, String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("PNG decode failed: {e}"))?;
    let header_info = reader.info();
    if header_info.width == 0
        || header_info.height == 0
        || header_info.width > 12000
        || header_info.height > 12000
    {
        return Err(format!(
            "Unsupported PNG dimensions: {}x{}",
            header_info.width, header_info.height
        ));
    }
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG output buffer size unavailable".to_string())?;
    if buf_size > 12000usize * 12000usize * 4 {
        return Err("PNG output buffer exceeds safety limit".into());
    }
    let mut buf = vec![0u8; buf_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("PNG frame read failed: {e}"))?;
    let raw = &buf[..info.buffer_size()];
    let mut rgba = Vec::with_capacity((info.width as usize) * (info.height as usize) * 4);
    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(raw),
        png::ColorType::Rgb => {
            for chunk in raw.chunks_exact(3) {
                rgba.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for chunk in raw.chunks_exact(2) {
                rgba.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
        }
        png::ColorType::Grayscale => {
            for &g in raw {
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
        }
        png::ColorType::Indexed => {
            return Err("Unexpected unexpanded indexed PNG".into());
        }
    }
    Ok(RgbaImage {
        width: info.width,
        height: info.height,
        pixels: rgba,
    })
}

pub fn encode_rgba_to_png(img: &RgbaImage, out_path: &Path) -> Result<(), String> {
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating wallpaper directory: {e}"))?;
    }
    let file = File::create(out_path)
        .map_err(|e| format!("Failed creating PNG file {}: {e}", out_path.display()))?;
    let writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(writer, img.width, img.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut png_writer = encoder
        .write_header()
        .map_err(|e| format!("PNG header write failed: {e}"))?;
    png_writer
        .write_image_data(&img.pixels)
        .map_err(|e| format!("PNG image data write failed: {e}"))?;
    Ok(())
}

pub fn parse_hex_color(raw: &str, fallback: [u8; 4]) -> [u8; 4] {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix('#') {
        if hex.len() == 6 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                u8::from_str_radix(&hex[0..2], 16),
                u8::from_str_radix(&hex[2..4], 16),
                u8::from_str_radix(&hex[4..6], 16),
            ) {
                return [r, g, b, 255];
            }
        } else if hex.len() == 8 {
            if let (Ok(r), Ok(g), Ok(b), Ok(a)) = (
                u8::from_str_radix(&hex[0..2], 16),
                u8::from_str_radix(&hex[2..4], 16),
                u8::from_str_radix(&hex[4..6], 16),
                u8::from_str_radix(&hex[6..8], 16),
            ) {
                return [r, g, b, a];
            }
        } else if hex.len() == 3 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                u8::from_str_radix(&hex[0..1], 16),
                u8::from_str_radix(&hex[1..2], 16),
                u8::from_str_radix(&hex[2..3], 16),
            ) {
                return [r * 17, g * 17, b * 17, 255];
            }
        }
    } else if let Some(inner) = s
        .strip_prefix("rgba(")
        .or_else(|| s.strip_prefix("rgb("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        // R-08: Support CSS rgb(...) and rgba(...) colors matching Web & Android
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() == 3 || parts.len() == 4 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                parts[0].parse::<f32>(),
                parts[1].parse::<f32>(),
                parts[2].parse::<f32>(),
            ) {
                let a_norm = if parts.len() == 4 {
                    parts[3].parse::<f32>().unwrap_or(1.0).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                return [
                    r.clamp(0.0, 255.0) as u8,
                    g.clamp(0.0, 255.0) as u8,
                    b.clamp(0.0, 255.0) as u8,
                    (a_norm * 255.0).round().clamp(0.0, 255.0) as u8,
                ];
            }
        }
    }
    fallback
}

#[derive(Debug, Clone)]
struct FilterParams {
    brightness: f32,
    contrast: f32,
    saturation: f32,
    warmth: f32,
    fisheye: f32,
    sepia: f32,
}

impl Default for FilterParams {
    fn default() -> Self {
        Self {
            brightness: 1.0,
            contrast: 1.0,
            saturation: 1.0,
            warmth: 0.0,
            fisheye: 0.0,
            sepia: 0.0,
        }
    }
}

fn parse_filter(val: Option<&Value>) -> FilterParams {
    let mut out = FilterParams::default();
    let Some(obj) = val.and_then(|v| v.as_object()) else {
        return out;
    };
    let preset = obj
        .get("preset")
        .and_then(|v| v.as_str())
        .unwrap_or("none");
    match preset {
        "bw" | "mono" => {
            out.saturation = 0.0;
            out.contrast = 1.08;
        }
        "sepia" => {
            out.sepia = 0.88;
            out.contrast = 1.04;
            out.brightness = 1.02;
        }
        "warm" => {
            out.sepia = 0.18;
            out.saturation = 1.18;
            out.brightness = 1.03;
            out.warmth = 0.35;
        }
        "cool" => {
            out.saturation = 0.92;
            out.contrast = 1.04;
            out.warmth = -0.40;
        }
        "fade" | "vintage" => {
            out.contrast = 0.86;
            out.brightness = 1.08;
            out.saturation = 0.78;
        }
        "vivid" => {
            out.contrast = 1.12;
            out.saturation = 1.38;
        }
        "dramatic" => {
            out.contrast = 1.32;
            out.saturation = 0.82;
            out.brightness = 0.94;
        }
        "fisheye" => {
            out.fisheye = 0.65;
        }
        _ => {}
    }

    if let Some(b) = obj.get("brightness").and_then(|v| v.as_f64()) {
        out.brightness *= (b as f32).clamp(0.3, 2.0);
    }
    if let Some(c) = obj.get("contrast").and_then(|v| v.as_f64()) {
        out.contrast *= (c as f32).clamp(0.3, 2.5);
    }
    if let Some(s) = obj.get("saturation").and_then(|v| v.as_f64()) {
        out.saturation *= (s as f32).clamp(0.0, 2.5);
    }
    if let Some(w) = obj.get("warmth").and_then(|v| v.as_f64()) {
        out.warmth = (out.warmth + w as f32).clamp(-1.0, 1.0);
    }
    if let Some(f) = obj.get("fisheye").and_then(|v| v.as_f64()) {
        out.fisheye = (f as f32).clamp(0.0, 1.0);
    }
    out
}

#[inline]
fn apply_color_filter(px: [f32; 4], f: &FilterParams) -> [u8; 4] {
    let mut r = px[0];
    let mut g = px[1];
    let mut b = px[2];

    // Sepia blend FIRST (matches Web CSS ctx.filter order: sepia -> brightness -> contrast -> saturate -> warmth)
    if f.sepia > 0.001 {
        let sr = r * 0.393 + g * 0.769 + b * 0.189;
        let sg = r * 0.349 + g * 0.686 + b * 0.168;
        let sb = r * 0.272 + g * 0.534 + b * 0.131;
        r = r * (1.0 - f.sepia) + sr * f.sepia;
        g = g * (1.0 - f.sepia) + sg * f.sepia;
        b = b * (1.0 - f.sepia) + sb * f.sepia;
    }

    r *= f.brightness;
    g *= f.brightness;
    b *= f.brightness;

    // Contrast around 128
    r = (r - 128.0) * f.contrast + 128.0;
    g = (g - 128.0) * f.contrast + 128.0;
    b = (b - 128.0) * f.contrast + 128.0;

    // Saturation (Rec. 709 luma: 0.2126 R + 0.7152 G + 0.0722 B)
    let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = luma + (r - luma) * f.saturation;
    g = luma + (g - luma) * f.saturation;
    b = luma + (b - luma) * f.saturation;

    // Warmth tint overlay matching Web canvas-renderer.ts: rgba(255,152,56,w*0.22) / rgba(72,160,255,|w|*0.22)
    if f.warmth.abs() > 0.005 {
        let a = (f.warmth.abs() * 0.22).clamp(0.0, 0.45);
        let (tr, tg, tb) = if f.warmth > 0.0 {
            (255.0, 152.0, 56.0)
        } else {
            (72.0, 160.0, 255.0)
        };
        r = r * (1.0 - a) + tr * a;
        g = g * (1.0 - a) + tg * a;
        b = b * (1.0 - a) + tb * a;
    }

    [
        r.clamp(0.0, 255.0) as u8,
        g.clamp(0.0, 255.0) as u8,
        b.clamp(0.0, 255.0) as u8,
        px[3].clamp(0.0, 255.0) as u8,
    ]
}

fn apply_fisheye_rgba(src: &RgbaImage, strength: f32) -> RgbaImage {
    let s = strength.clamp(0.0, 1.0);
    if s <= 0.005 || src.width <= 1 || src.height <= 1 {
        return src.clone();
    }
    let w = src.width;
    let h = src.height;
    let cx = (w - 1) as f32 * 0.5;
    let cy = (h - 1) as f32 * 0.5;
    let max_r = cx.hypot(cy).max(1.0);
    let inv_max_r = 1.0 / max_r;
    let power = FISHEYE_POWER_FACTOR * s;

    let mut scale_lut = [1.0f32; LUT_SIZE + 1];
    let mut vig_lut = [1.0f32; LUT_SIZE + 1];
    for i in 0..=LUT_SIZE {
        let r = (i as f32) / (LUT_SIZE as f32);
        scale_lut[i] = if r > 1e-6 { r.powf(power) } else { 0.0 };
        if s > 0.35 && r > 0.72 {
            let rim = (r - 0.72) / 0.28;
            vig_lut[i] = 1.0 - ((s - 0.35) * 0.62 * rim * rim).min(0.42);
        }
    }

    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..h {
        let dy = y as f32 - cy;
        let dy2 = dy * dy;
        let row_off = (y as usize) * (w as usize) * 4;
        for x in 0..w {
            let dx = x as f32 - cx;
            let r_norm = (dx * dx + dy2).sqrt() * inv_max_r;
            let lut_idx = if r_norm >= 1.0 {
                LUT_SIZE
            } else {
                (r_norm * LUT_SIZE as f32) as usize
            };
            let sc = scale_lut[lut_idx];
            let vig = vig_lut[lut_idx];
            let sample = src.sample_bilinear(cx + dx * sc, cy + dy * sc);
            let idx = row_off + (x as usize) * 4;
            out[idx] = (sample[0] * vig).clamp(0.0, 255.0) as u8;
            out[idx + 1] = (sample[1] * vig).clamp(0.0, 255.0) as u8;
            out[idx + 2] = (sample[2] * vig).clamp(0.0, 255.0) as u8;
            out[idx + 3] = sample[3].clamp(0.0, 255.0) as u8;
        }
    }
    RgbaImage {
        width: w,
        height: h,
        pixels: out,
    }
}

#[derive(Debug, Clone, Copy)]
struct ContainedRect {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
}

fn compute_contained_rect(src_w: f32, src_h: f32, dst_w: f32, dst_h: f32) -> ContainedRect {
    if src_w <= 0.0 || src_h <= 0.0 || dst_w <= 0.0 || dst_h <= 0.0 {
        return ContainedRect {
            x: 0.0,
            y: 0.0,
            w: dst_w,
            h: dst_h,
        };
    }
    let scale = (dst_w / src_w).min(dst_h / src_h);
    let w = src_w * scale;
    let h = src_h * scale;
    ContainedRect {
        x: (dst_w - w) * 0.5,
        y: (dst_h - h) * 0.5,
        w,
        h,
    }
}

/// R-02: Draws background photo using canonical `@dela/shared` `BackgroundCrop` (`x,y,width,height,rotation,flipX`),
/// proportion-locked contain-fit framing, correct `flipX`+`rotation` inverse order, and post-crop optical Fisheye.
/// Returns the contained overlay frame so strokes/text/shapes/images/sticky notes stay pixel-aligned to the photo!
fn draw_background_photo(
    canvas: &mut RgbaImage,
    photo: &RgbaImage,
    crop: Option<&Value>,
    filter: &FilterParams,
) -> ContainedRect {
    let crop_x = crop
        .and_then(|c| c.get("x"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        .clamp(0.0, 0.99) as f32;
    let crop_y = crop
        .and_then(|c| c.get("y"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        .clamp(0.0, 0.99) as f32;
    let crop_w = crop
        .and_then(|c| c.get("width"))
        .and_then(|v| v.as_f64())
        .unwrap_or(1.0)
        .clamp(0.01, 1.0 - crop_x as f64) as f32;
    let crop_h = crop
        .and_then(|c| c.get("height"))
        .and_then(|v| v.as_f64())
        .unwrap_or(1.0)
        .clamp(0.01, 1.0 - crop_y as f64) as f32;
    let rot_deg = crop
        .and_then(|c| c.get("rotation"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as f32;
    let flip_x = crop
        .and_then(|c| c.get("flipX"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let sx0 = crop_x * photo.width as f32;
    let sy0 = crop_y * photo.height as f32;
    let sw = (crop_w * photo.width as f32).max(1.0);
    let sh = (crop_h * photo.height as f32).max(1.0);

    let rot_norm = ((rot_deg % 360.0) + 360.0) % 360.0;
    let swap_axes = (rot_norm - 90.0).abs() < 45.0 || (rot_norm - 270.0).abs() < 45.0;
    let eff_w = if swap_axes { sh } else { sw };
    let eff_h = if swap_axes { sw } else { sh };

    let frame = compute_contained_rect(eff_w, eff_h, canvas.width as f32, canvas.height as f32);
    let dst_w = (frame.w.round() as u32).max(1);
    let dst_h = (frame.h.round() as u32).max(1);

    // 1. Sample cropped + oriented photo into fitted buffer first
    let mut fitted = RgbaImage::filled(dst_w, dst_h, [0, 0, 0, 0]);
    let dst_cx = (dst_w as f32) * 0.5;
    let dst_cy = (dst_h as f32) * 0.5;
    let src_cx = sx0 + sw * 0.5;
    let src_cy = sy0 + sh * 0.5;
    let rad = (-rot_deg).to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let scale_x = sw / (if swap_axes { dst_h as f32 } else { dst_w as f32 }).max(1.0);
    let scale_y = sh / (if swap_axes { dst_w as f32 } else { dst_h as f32 }).max(1.0);

    for y in 0..dst_h {
        let dy = y as f32 + 0.5 - dst_cy;
        for x in 0..dst_w {
            // Forward transform in Web/Android: scale(-1, 1) then rotate(+deg).
            // Inverse transform: un-flip horizontally FIRST, then rotate(-deg)!
            let mut dx = x as f32 + 0.5 - dst_cx;
            if flip_x {
                dx = -dx;
            }
            let rx = dx * cos_r - dy * sin_r;
            let ry = dx * sin_r + dy * cos_r;
            let sx = src_cx + rx * scale_x;
            let sy = src_cy + ry * scale_y;
            if sx >= sx0 - 0.5 && sy >= sy0 - 0.5 && sx <= sx0 + sw + 0.5 && sy <= sy0 + sh + 0.5 {
                let sampled = photo.sample_bilinear(
                    sx.clamp(0.0, (photo.width.saturating_sub(1)) as f32),
                    sy.clamp(0.0, (photo.height.saturating_sub(1)) as f32),
                );
                let filtered = apply_color_filter(sampled, filter);
                let idx = ((y as usize) * (dst_w as usize) + (x as usize)) * 4;
                fitted.pixels[idx] = filtered[0];
                fitted.pixels[idx + 1] = filtered[1];
                fitted.pixels[idx + 2] = filtered[2];
                fitted.pixels[idx + 3] = filtered[3];
            }
        }
    }

    // 2. Apply optical Fisheye POST-crop (matching Web canvas-renderer.ts & Android DelaCanvasRenderer.kt)
    let final_buf = if filter.fisheye > 0.005 {
        apply_fisheye_rgba(&fitted, filter.fisheye)
    } else {
        fitted
    };

    let ox = frame.x.round() as i32;
    let oy = frame.y.round() as i32;
    for y in 0..final_buf.height {
        let ty = oy + y as i32;
        if ty < 0 || ty >= canvas.height as i32 {
            continue;
        }
        for x in 0..final_buf.width {
            let tx = ox + x as i32;
            if tx < 0 || tx >= canvas.width as i32 {
                continue;
            }
            let idx = ((y as usize) * (final_buf.width as usize) + (x as usize)) * 4;
            canvas.blend_pixel(
                tx,
                ty,
                final_buf.pixels[idx],
                final_buf.pixels[idx + 1],
                final_buf.pixels[idx + 2],
                final_buf.pixels[idx + 3],
            );
        }
    }
    frame
}

fn draw_filled_circle(canvas: &mut RgbaImage, cx: f32, cy: f32, radius: f32, color: [u8; 4]) {
    let r = radius.max(0.5);
    let min_x = (cx - r - 1.0).floor() as i32;
    let max_x = (cx + r + 1.0).ceil() as i32;
    let min_y = (cy - r - 1.0).floor() as i32;
    let max_y = (cy + r + 1.0).ceil() as i32;
    for y in min_y..=max_y {
        let dy = y as f32 - cy;
        for x in min_x..=max_x {
            let dx = x as f32 - cx;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist <= r + 0.75 {
                let cov = (r + 0.75 - dist).clamp(0.0, 1.0);
                let a = ((color[3] as f32) * cov) as u8;
                canvas.blend_pixel(x, y, color[0], color[1], color[2], a);
            }
        }
    }
}

fn draw_capsule_segment(
    canvas: &mut RgbaImage,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    radius: f32,
    color: [u8; 4],
) {
    let r = radius.max(0.75);
    let min_x = (x0.min(x1) - r - 1.0).floor() as i32;
    let max_x = (x0.max(x1) + r + 1.0).ceil() as i32;
    let min_y = (y0.min(y1) - r - 1.0).floor() as i32;
    let max_y = (y0.max(y1) + r + 1.0).ceil() as i32;
    let vx = x1 - x0;
    let vy = y1 - y0;
    let len_sq = vx * vx + vy * vy;

    for y in min_y..=max_y {
        let py = y as f32;
        for x in min_x..=max_x {
            let px = x as f32;
            let t = if len_sq > 1e-6 {
                (((px - x0) * vx + (py - y0) * vy) / len_sq).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let proj_x = x0 + t * vx;
            let proj_y = y0 + t * vy;
            let dist = ((px - proj_x).powi(2) + (py - proj_y).powi(2)).sqrt();
            if dist <= r + 0.75 {
                let cov = (r + 0.75 - dist).clamp(0.0, 1.0);
                let a = ((color[3] as f32) * cov) as u8;
                canvas.blend_pixel(x, y, color[0], color[1], color[2], a);
            }
        }
    }
}

fn draw_rounded_rect_filled(
    canvas: &mut RgbaImage,
    left: f32,
    top: f32,
    width: f32,
    height: f32,
    radius: f32,
    color: [u8; 4],
) {
    if width <= 0.0 || height <= 0.0 || color[3] == 0 {
        return;
    }
    let r = radius.min(width * 0.5).min(height * 0.5).max(0.0);
    let min_x = left.floor() as i32;
    let max_x = (left + width).ceil() as i32;
    let min_y = top.floor() as i32;
    let max_y = (top + height).ceil() as i32;

    for y in min_y..=max_y {
        let py = y as f32 + 0.5;
        for x in min_x..=max_x {
            let px = x as f32 + 0.5;
            if px < left || px > left + width || py < top || py > top + height {
                continue;
            }
            let cx = if px < left + r {
                left + r
            } else if px > left + width - r {
                left + width - r
            } else {
                px
            };
            let cy = if py < top + r {
                top + r
            } else if py > top + height - r {
                top + height - r
            } else {
                py
            };
            let d = ((px - cx).powi(2) + (py - cy).powi(2)).sqrt();
            if d <= r + 0.6 {
                let cov = if r > 0.0 {
                    (r + 0.6 - d).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                canvas.blend_pixel(x, y, color[0], color[1], color[2], (color[3] as f32 * cov) as u8);
            }
        }
    }
}

fn draw_gdi_text_box(
    canvas: &mut RgbaImage,
    text: &str,
    font_family: &str,
    font_px: i32,
    italic: bool,
    bold: bool,
    color: [u8; 4],
    align: &str,
    box_x: i32,
    box_y: i32,
    box_w: i32,
    box_h: i32,
) {
    if text.trim().is_empty() || box_w <= 2 || box_h <= 2 {
        return;
    }
    let face = match font_family {
        "serif" => "Georgia",
        "mono" => "Consolas",
        "handwritten" => "Segoe Script",
        "emoji" => "Segoe UI Emoji",
        _ => "Segoe UI",
    };

    let w_u16: Vec<u16> = text.encode_utf16().collect();
    let face_w: Vec<u16> = face.encode_utf16().chain(std::iter::once(0)).collect();

    unsafe {
        let hdc = CreateCompatibleDC(None);
        if hdc.is_invalid() {
            return;
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: box_w,
                biHeight: -box_h, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits_ptr: *mut c_void = ptr::null_mut();
        let hbm = match CreateDIBSection(Some(hdc), &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) {
            Ok(b) if !b.is_invalid() && !bits_ptr.is_null() => b,
            _ => {
                let _ = DeleteDC(hdc);
                return;
            }
        };

        let byte_len = (box_w as usize) * (box_h as usize) * 4;
        std::ptr::write_bytes(bits_ptr as *mut u8, 0, byte_len);

        let old_bm = SelectObject(hdc, hbm.into());
        let weight = if bold { 700 } else { 500 };
        let hfont = CreateFontW(
            -font_px.max(12),
            0,
            0,
            0,
            weight,
            if italic { 1 } else { 0 },
            0,
            0,
            DEFAULT_CHARSET,
            OUT_TT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
            PCWSTR(face_w.as_ptr()),
        );
        let old_font = SelectObject(hdc, hfont.into());
        SetBkMode(hdc, TRANSPARENT);
        // Render pure white text on black DIB so luminance gives clean anti-aliased glyph alpha!
        SetTextColor(hdc, COLORREF(0x00FF_FFFF));

        let mut rect = RECT {
            left: 4,
            top: 4,
            right: box_w - 4,
            bottom: box_h - 4,
        };
        let mut flags = DT_WORDBREAK | DT_NOPREFIX;
        flags |= match align {
            "left" => DT_LEFT,
            "right" => DT_RIGHT,
            _ => DT_CENTER,
        };
        let mut text_buf = w_u16;
        DrawTextW(hdc, &mut text_buf, &mut rect, flags);

        let dib = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
        for y in 0..box_h {
            for x in 0..box_w {
                let off = ((y as usize) * (box_w as usize) + (x as usize)) * 4;
                // Max channel of BGRA on black background = crisp anti-aliased coverage
                let cov = dib[off].max(dib[off + 1]).max(dib[off + 2]);
                if cov > 0 {
                    let alpha = ((cov as u32 * color[3] as u32) / 255) as u8;
                    canvas.blend_pixel(box_x + x, box_y + y, color[0], color[1], color[2], alpha);
                }
            }
        }

        SelectObject(hdc, old_font);
        SelectObject(hdc, old_bm);
        let _ = DeleteObject(hfont.into());
        let _ = DeleteObject(hbm.into());
        let _ = DeleteDC(hdc);
    }
}

fn draw_filled_ellipse_rotated(
    canvas: &mut RgbaImage,
    cx: f32,
    cy: f32,
    rx: f32,
    ry: f32,
    rot_deg: f32,
    color: [u8; 4],
) {
    if rx <= 0.5 || ry <= 0.5 || color[3] == 0 {
        return;
    }
    let rad = (-rot_deg).to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let bound = rx.hypot(ry).ceil() as i32 + 2;
    let min_x = (cx as i32 - bound).max(0);
    let max_x = (cx as i32 + bound).min(canvas.width as i32 - 1);
    let min_y = (cy as i32 - bound).max(0);
    let max_y = (cy as i32 + bound).min(canvas.height as i32 - 1);
    for y in min_y..=max_y {
        let dy = y as f32 - cy;
        for x in min_x..=max_x {
            let dx = x as f32 - cx;
            let lx = dx * cos_r - dy * sin_r;
            let ly = dx * sin_r + dy * cos_r;
            let norm = ((lx / rx).powi(2) + (ly / ry).powi(2)).sqrt();
            if norm <= 1.0 {
                canvas.blend_pixel(x, y, color[0], color[1], color[2], color[3]);
            }
        }
    }
}

fn rotate_point_around(px: f32, py: f32, cx: f32, cy: f32, rot_deg: f32) -> (f32, f32) {
    if rot_deg.abs() < 0.01 {
        return (px, py);
    }
    let rad = rot_deg.to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let dx = px - cx;
    let dy = py - cy;
    (cx + dx * cos_r - dy * sin_r, cy + dx * sin_r + dy * cos_r)
}

fn draw_image_object(
    canvas: &mut RgbaImage,
    photo: &RgbaImage,
    obj: &Value,
    frame: ContainedRect,
) {
    // R-03: Canonical `(x, y)` on `image` objects is TOP-LEFT (matching Web & Android!), not center!
    let left = frame.x + obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.32) as f32 * frame.w;
    let top = frame.y + obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.32) as f32 * frame.h;
    let w = (obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.35) as f32 * frame.w).max(2.0);
    let h = (obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.35) as f32 * frame.h).max(2.0);
    let cx = left + w * 0.5;
    let cy = top + h * 0.5;
    let opacity = obj.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.0, 1.0) as f32;
    let rot_deg = obj.get("rotation").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
    let fit = obj.get("fit").and_then(|v| v.as_str()).unwrap_or("cover");
    let br_norm = obj.get("borderRadius").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
    let corner_r = (br_norm * w.min(h)).clamp(0.0, w.min(h) * 0.5);
    let filter = parse_filter(obj.get("filter"));

    let warped = if filter.fisheye > 0.005 {
        Some(apply_fisheye_rgba(photo, filter.fisheye))
    } else {
        None
    };
    let src = warped.as_ref().unwrap_or(photo);
    let sw = src.width.max(1) as f32;
    let sh = src.height.max(1) as f32;
    let img_scale = if fit == "contain" {
        (w / sw).min(h / sh)
    } else {
        (w / sw).max(h / sh)
    };
    let inv_scale = 1.0 / img_scale.max(1e-5);

    let rad = (-rot_deg).to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let bound = (w.hypot(h) * 0.55).ceil() as i32 + 2;
    let min_x = (cx as i32 - bound).max(0);
    let max_x = (cx as i32 + bound).min(canvas.width as i32 - 1);
    let min_y = (cy as i32 - bound).max(0);
    let max_y = (cy as i32 + bound).min(canvas.height as i32 - 1);

    for y in min_y..=max_y {
        let dy = y as f32 - cy;
        for x in min_x..=max_x {
            let dx = x as f32 - cx;
            let lx = dx * cos_r - dy * sin_r;
            let ly = dx * sin_r + dy * cos_r;
            if lx.abs() <= w * 0.5 && ly.abs() <= h * 0.5 {
                if corner_r > 0.5 {
                    let qx = lx.abs() - (w * 0.5 - corner_r);
                    let qy = ly.abs() - (h * 0.5 - corner_r);
                    if qx > 0.0 && qy > 0.0 && qx.hypot(qy) > corner_r {
                        continue;
                    }
                }
                let u = sw * 0.5 + lx * inv_scale;
                let v = sh * 0.5 + ly * inv_scale;
                if u >= 0.0 && v >= 0.0 && u < sw && v < sh {
                    let sampled = src.sample_bilinear(u, v);
                    let filtered = apply_color_filter(sampled, &filter);
                    let a = (filtered[3] as f32 * opacity) as u8;
                    canvas.blend_pixel(x, y, filtered[0], filtered[1], filtered[2], a);
                }
            }
        }
    }
}

fn sticky_theme_colors(theme: &str) -> ([u8; 4], [u8; 4], [u8; 4]) {
    match theme {
        "sky" => ([0xdf, 0xf0, 0xff, 255], [0xa8, 0xd1, 0xf7, 255], [0x0f, 0x29, 0x42, 255]),
        "rose" => ([0xff, 0xe3, 0xec, 255], [0xf7, 0xb5, 0xc9, 255], [0x42, 0x12, 0x22, 255]),
        "mint" => ([0xdf, 0xf8, 0xe8, 255], [0xa4, 0xdf, 0xb9, 255], [0x12, 0x38, 0x22, 255]),
        "lavender" => ([0xef, 0xe5, 0xff, 255], [0xcb, 0xb5, 0xf7, 255], [0x29, 0x15, 0x47, 255]),
        "charcoal" => ([0x23, 0x24, 0x28, 255], [0x3f, 0x41, 0x4a, 255], [0xf5, 0xf5, 0xf7, 255]),
        _ => ([0xff, 0xf7, 0xcc, 255], [0xeb, 0xd9, 0x8a, 255], [0x2d, 0x24, 0x0b, 255]),
    }
}

/// Renders a canonical `SurfaceRenderDocument` JSON (raw or `{ "surface": ... }` wrapped)
/// into a monitor-sized RGBA image matching Web Studio & Android `DelaCanvasRenderer`.
pub fn render_surface_document_to_rgba(
    raw_doc: &Value,
    assets: &HashMap<String, RgbaImage>,
    width: u32,
    height: u32,
) -> RgbaImage {
    // R-01: Always unwrap `{ "surface": ... }` envelope returned by GET /api/delas/:id/surface
    let doc = raw_doc.get("surface").unwrap_or(raw_doc);
    let bg = doc.get("background");
    let fill_hex = bg
        .and_then(|b| b.get("fillColor"))
        .and_then(|v| v.as_str())
        .unwrap_or("#000000");
    let fill_rgba = parse_hex_color(fill_hex, [0, 0, 0, 255]);
    let mut canvas = RgbaImage::filled(width, height, fill_rgba);

    // 1. Background photograph (with crop, rotation, flipX, filters, and post-crop optical Fisheye)
    let mut frame = ContainedRect {
        x: 0.0,
        y: 0.0,
        w: width as f32,
        h: height as f32,
    };
    if let Some(bg_asset_id) = bg
        .and_then(|b| b.get("assetId"))
        .and_then(|v| v.as_str())
    {
        if let Some(photo) = assets.get(bg_asset_id) {
            let filter = parse_filter(bg.and_then(|b| b.get("filter")));
            frame = draw_background_photo(&mut canvas, photo, bg.and_then(|b| b.get("crop")), &filter);
        }
    }

    // 2. Objects in canonical z-order mapped through the contained photo frame
    let Some(objects) = doc.get("objects").and_then(|v| v.as_array()) else {
        return canvas;
    };

    for obj in objects {
        if obj.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let kind = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "image" => {
                if let Some(aid) = obj.get("assetId").and_then(|v| v.as_str()) {
                    if let Some(img) = assets.get(aid) {
                        draw_image_object(&mut canvas, img, obj, frame);
                    }
                }
            }
            "stroke" => {
                let mut color = parse_hex_color(
                    obj.get("color").and_then(|v| v.as_str()).unwrap_or("#ffffff"),
                    [255, 255, 255, 255],
                );
                let opacity = obj
                    .get("opacity")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1.0)
                    .clamp(0.05, 1.0) as f32;
                let brush = obj.get("brush").and_then(|v| v.as_str()).unwrap_or("pen");
                let stroke_scale = obj.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
                let (width_mult, eff_opacity) = match brush {
                    "highlighter" => (2.5, opacity.min(0.34)),
                    "marker" => (1.45, opacity.min(0.84)),
                    _ => (1.0, opacity),
                };
                color[3] = (color[3] as f32 * eff_opacity) as u8;
                let size_norm = obj.get("size").and_then(|v| v.as_f64()).unwrap_or(0.012) as f32;
                let radius = (size_norm * frame.w * stroke_scale * width_mult * 0.5).max(1.5);
                let off_x = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                let off_y = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;

                if let Some(pts) = obj.get("points").and_then(|v| v.as_array()) {
                    let mapped: Vec<(f32, f32)> = pts
                        .iter()
                        .filter_map(|p| {
                            let x = p.get("x")?.as_f64()? as f32;
                            let y = p.get("y")?.as_f64()? as f32;
                            Some((frame.x + (x + off_x) * frame.w, frame.y + (y + off_y) * frame.h))
                        })
                        .collect();
                    if mapped.len() == 1 {
                        draw_filled_circle(&mut canvas, mapped[0].0, mapped[0].1, radius, color);
                    } else {
                        if brush == "neon" {
                            let glow = [color[0], color[1], color[2], (color[3] / 4).max(24)];
                            for w_pair in mapped.windows(2) {
                                draw_capsule_segment(
                                    &mut canvas,
                                    w_pair[0].0,
                                    w_pair[0].1,
                                    w_pair[1].0,
                                    w_pair[1].1,
                                    radius * 2.2,
                                    glow,
                                );
                            }
                        }
                        for w_pair in mapped.windows(2) {
                            draw_capsule_segment(
                                &mut canvas,
                                w_pair[0].0,
                                w_pair[0].1,
                                w_pair[1].0,
                                w_pair[1].1,
                                radius,
                                color,
                            );
                        }
                        if brush == "neon" {
                            let core = [255u8, 255, 255, (color[3] as f32 * 0.85) as u8];
                            for w_pair in mapped.windows(2) {
                                draw_capsule_segment(
                                    &mut canvas,
                                    w_pair[0].0,
                                    w_pair[0].1,
                                    w_pair[1].0,
                                    w_pair[1].1,
                                    (radius * 0.42).max(1.0),
                                    core,
                                );
                            }
                        }
                    }
                }
            }
            "shape" => {
                let shape_kind = obj
                    .get("shapeKind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("rect");
                let opacity = obj.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.0, 1.0) as f32;
                let rot_deg = obj.get("rotation").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                let mut stroke_color = parse_hex_color(
                    obj.get("color").and_then(|v| v.as_str()).unwrap_or("#ffffff"),
                    [255, 255, 255, 255],
                );
                stroke_color[3] = (stroke_color[3] as f32 * opacity) as u8;
                let fill_color = obj
                    .get("fillColor")
                    .and_then(|v| v.as_str())
                    .map(|h| {
                        let mut c = parse_hex_color(h, [0, 0, 0, 0]);
                        c[3] = (c[3] as f32 * opacity) as u8;
                        c
                    });
                let sw = obj
                    .get("strokeWidth")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.008) as f32
                    * frame.w
                    * 0.5;
                let x = frame.x + obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * frame.w;
                let y = frame.y + obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * frame.h;
                let w = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.2) as f32 * frame.w;
                let h = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.2) as f32 * frame.h;
                let cx = x + w * 0.5;
                let cy = y + h * 0.5;

                match shape_kind {
                    "line" | "arrow" => {
                        let (p1x, p1y) = rotate_point_around(x, y, cx, cy, rot_deg);
                        let (p2x, p2y) = rotate_point_around(x + w, y + h, cx, cy, rot_deg);
                        draw_capsule_segment(&mut canvas, p1x, p1y, p2x, p2y, sw.max(2.0), stroke_color);
                        if shape_kind == "arrow" {
                            let angle = (p2y - p1y).atan2(p2x - p1x);
                            let head_len = (sw * 6.0).clamp(16.0, 56.0);
                            for delta in [-0.45f32, 0.45f32] {
                                let hx = p2x - head_len * (angle + delta).cos();
                                let hy = p2y - head_len * (angle + delta).sin();
                                draw_capsule_segment(
                                    &mut canvas,
                                    p2x,
                                    p2y,
                                    hx,
                                    hy,
                                    sw.max(2.0),
                                    stroke_color,
                                );
                            }
                        }
                    }
                    // R-03: Match canonical `@dela/shared` `"ellipse"` (and legacy `"circle"`) with true ellipse rasterization!
                    "ellipse" | "circle" => {
                        let left = x.min(x + w);
                        let top = y.min(y + h);
                        let rw = w.abs();
                        let rh = h.abs();
                        let ecx = left + rw * 0.5;
                        let ecy = top + rh * 0.5;
                        if let Some(fc) = fill_color {
                            draw_filled_ellipse_rotated(&mut canvas, ecx, ecy, rw * 0.5, rh * 0.5, rot_deg, fc);
                        }
                        let steps = 72;
                        for i in 0..steps {
                            let a0 = (i as f32) * std::f32::consts::TAU / (steps as f32);
                            let a1 = ((i + 1) as f32) * std::f32::consts::TAU / (steps as f32);
                            let (x0, y0) = rotate_point_around(
                                ecx + rw * 0.5 * a0.cos(),
                                ecy + rh * 0.5 * a0.sin(),
                                ecx,
                                ecy,
                                rot_deg,
                            );
                            let (x1, y1) = rotate_point_around(
                                ecx + rw * 0.5 * a1.cos(),
                                ecy + rh * 0.5 * a1.sin(),
                                ecx,
                                ecy,
                                rot_deg,
                            );
                            draw_capsule_segment(&mut canvas, x0, y0, x1, y1, sw.max(2.0), stroke_color);
                        }
                    }
                    _ => {
                        let left = x.min(x + w);
                        let top = y.min(y + h);
                        let rw = w.abs();
                        let rh = h.abs();
                        let rcx = left + rw * 0.5;
                        let rcy = top + rh * 0.5;
                        if let Some(fc) = fill_color {
                            if rot_deg.abs() < 0.01 {
                                let cr = (rw.min(rh) * 0.08).clamp(2.0, 24.0);
                                draw_rounded_rect_filled(&mut canvas, left, top, rw, rh, cr, fc);
                            } else {
                                let rad = (-rot_deg).to_radians();
                                let cos_r = rad.cos();
                                let sin_r = rad.sin();
                                let bound = (rw.hypot(rh) * 0.55).ceil() as i32 + 2;
                                for py in (rcy as i32 - bound).max(0)..=(rcy as i32 + bound).min(canvas.height as i32 - 1) {
                                    for px in (rcx as i32 - bound).max(0)..=(rcx as i32 + bound).min(canvas.width as i32 - 1) {
                                        let dx = px as f32 - rcx;
                                        let dy = py as f32 - rcy;
                                        let lx = dx * cos_r - dy * sin_r;
                                        let ly = dx * sin_r + dy * cos_r;
                                        if lx.abs() <= rw * 0.5 && ly.abs() <= rh * 0.5 {
                                            canvas.blend_pixel(px, py, fc[0], fc[1], fc[2], fc[3]);
                                        }
                                    }
                                }
                            }
                        }
                        let r = sw.max(2.0);
                        let corners = [
                            rotate_point_around(left, top, rcx, rcy, rot_deg),
                            rotate_point_around(left + rw, top, rcx, rcy, rot_deg),
                            rotate_point_around(left + rw, top + rh, rcx, rcy, rot_deg),
                            rotate_point_around(left, top + rh, rcx, rcy, rot_deg),
                        ];
                        for i in 0..4 {
                            let (ax, ay) = corners[i];
                            let (bx, by) = corners[(i + 1) % 4];
                            draw_capsule_segment(&mut canvas, ax, ay, bx, by, r, stroke_color);
                        }
                    }
                }
            }
            "text" => {
                let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
                if content.trim().is_empty() {
                    continue;
                }
                let x = frame.x + obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * frame.w;
                let y = frame.y + obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.45) as f32 * frame.h;
                let scale = obj.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
                let font_size =
                    obj.get("fontSize").and_then(|v| v.as_f64()).unwrap_or(0.068) as f32;
                let font_px = (font_size * frame.w * scale).clamp(16.0, 220.0);
                let font_family = obj
                    .get("fontFamily")
                    .and_then(|v| v.as_str())
                    .unwrap_or("sans");
                let align = obj.get("align").and_then(|v| v.as_str()).unwrap_or("center");
                let fg = parse_hex_color(
                    obj.get("color").and_then(|v| v.as_str()).unwrap_or("#ffffff"),
                    [255, 255, 255, 255],
                );
                let max_box_w = frame.w * 0.9;
                let char_w = (font_px * 0.62).max(1.0);
                let chars_per_line = ((max_box_w - font_px * 1.4).max(char_w * 4.0) / char_w).floor().max(4.0);
                let mut wrapped_lines: f32 = 0.0;
                let mut longest_line_chars: f32 = 1.0;
                for raw_line in content.lines() {
                    let len = raw_line.chars().count().max(1) as f32;
                    longest_line_chars = longest_line_chars.max(len);
                    wrapped_lines += (len / chars_per_line).ceil().max(1.0);
                }
                let line_count = wrapped_lines.max(1.0);
                let box_w = (longest_line_chars * font_px * 0.68 + font_px * 1.4)
                    .clamp(font_px * 2.5, max_box_w);
                let box_h = (line_count * font_px * 1.38 + font_px * 0.85)
                    .clamp(font_px * 1.6, frame.h * 0.85);
                let left = (x - box_w * 0.5).clamp(4.0, (width as f32 - box_w - 4.0).max(4.0));
                let top = (y - box_h * 0.5).clamp(4.0, (height as f32 - box_h - 4.0).max(4.0));

                if let Some(bg_hex) = obj.get("backgroundColor").and_then(|v| v.as_str()) {
                    let bg_col = parse_hex_color(bg_hex, [20, 21, 23, 220]);
                    draw_rounded_rect_filled(&mut canvas, left, top, box_w, box_h, 18.0, bg_col);
                }

                draw_gdi_text_box(
                    &mut canvas,
                    content,
                    font_family,
                    font_px as i32,
                    font_family == "handwritten",
                    font_family == "sans" || font_family == "serif",
                    fg,
                    align,
                    left as i32,
                    top as i32,
                    box_w as i32,
                    box_h as i32,
                );
            }
            "emoji" | "sticker" => {
                let raw_val = obj.get("value").and_then(|v| v.as_str()).unwrap_or("");
                if raw_val.is_empty() {
                    continue;
                }
                let x = frame.x + obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * frame.w;
                let y = frame.y + obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * frame.h;
                let scale = obj.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
                let size_norm = obj.get("size").and_then(|v| v.as_f64()).unwrap_or(0.11) as f32;
                let px = (size_norm * frame.w * scale).clamp(24.0, 260.0);

                // R-03 + WIN-H9: Sync full sticker catalog labels & colors with canvas-renderer.ts
                let (label, pill_style) = if let Some(slug) = raw_val.strip_prefix("sticker:") {
                    let (text, bg_c, fg_c, border_c) = match slug {
                        "love" => ("LOVE THIS", [0xff, 0xf0, 0xf3, 245], [0xc9, 0x2a, 0x5c, 255], [0xff, 0xc2, 0xd1, 255]),
                        "coffee" => ("COFFEE?", [0xff, 0xf7, 0xe8, 245], [0x8c, 0x51, 0x16, 255], [0xf4, 0xd5, 0xa8, 255]),
                        "miss" => ("MISS YOU", [0xee, 0xf2, 0xff, 245], [0x3b, 0x4f, 0xcc, 255], [0xc7, 0xd2, 0xfe, 255]),
                        "gm" => ("GOOD MORNING", [0xff, 0xfa, 0xeb, 245], [0x9a, 0x5b, 0x13, 255], [0xfe, 0xdf, 0x89, 255]),
                        "vibes" => ("GOOD VIBES", [0xf3, 0xe8, 0xff, 245], [0x6b, 0x21, 0xa8, 255], [0xd8, 0xb4, 0xfe, 255]),
                        "doodle" => ("DRAW BACK", [0x18, 0x18, 0x1b, 245], [0xff, 0xff, 0xff, 255], [0x3f, 0x3f, 0x46, 255]),
                        "star" => ("FAVORITE", [0xff, 0xfa, 0xeb, 245], [0x9a, 0x5b, 0x13, 255], [0xfe, 0xdf, 0x89, 255]),
                        "pin" => ("PINNED", [0xe7, 0xf8, 0xec, 245], [0x14, 0x6c, 0x43, 255], [0xab, 0xef, 0xc6, 255]),
                        _ => (slug, [20u8, 21, 23, 235], [255, 255, 255, 255], [70, 74, 84, 255]),
                    };
                    (text, Some((bg_c, fg_c, border_c)))
                } else {
                    (raw_val, None)
                };

                let box_w = if pill_style.is_some() {
                    (label.len() as f32 * px * 0.42 + px).clamp(px * 2.0, frame.w * 0.85)
                } else {
                    px * 1.6
                };
                let box_h = px * 1.4;
                let left = (x - box_w * 0.5).clamp(4.0, (width as f32 - box_w - 4.0).max(4.0));
                let top = (y - box_h * 0.5).clamp(4.0, (height as f32 - box_h - 4.0).max(4.0));
                let fg_col = if let Some((bg_col, text_col, border_col)) = pill_style {
                    draw_rounded_rect_filled(&mut canvas, left - 2.0, top - 2.0, box_w + 4.0, box_h + 4.0, box_h * 0.42, border_col);
                    draw_rounded_rect_filled(&mut canvas, left, top, box_w, box_h, box_h * 0.4, bg_col);
                    text_col
                } else {
                    [255, 255, 255, 255]
                };
                draw_gdi_text_box(
                    &mut canvas,
                    label,
                    if pill_style.is_some() { "sans" } else { "emoji" },
                    if pill_style.is_some() {
                        (px * 0.48) as i32
                    } else {
                        px as i32
                    },
                    false,
                    true,
                    fg_col,
                    "center",
                    left as i32,
                    top as i32,
                    box_w as i32,
                    box_h as i32,
                );
            }
            "sticky_note" => {
                // R-03: Canonical `(x, y)` on `sticky_note` is TOP-LEFT (matching Web & Android!), not center!
                let left = frame.x + obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * frame.w;
                let top = frame.y + obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * frame.h;
                let bw = (obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.32) as f32 * frame.w).max(24.0);
                let bh = (obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.24) as f32 * frame.h).max(24.0);
                let theme = obj
                    .get("colorTheme")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cream");
                let (default_bg, border_col, default_ink) = sticky_theme_colors(theme);
                let bg_col = obj
                    .get("backgroundColor")
                    .and_then(|v| v.as_str())
                    .map(|c| parse_hex_color(c, default_bg))
                    .unwrap_or(default_bg);
                let ink_col = obj
                    .get("textColor")
                    .and_then(|v| v.as_str())
                    .map(|c| parse_hex_color(c, default_ink))
                    .unwrap_or(default_ink);
                draw_rounded_rect_filled(&mut canvas, left - 2.0, top - 2.0, bw + 4.0, bh + 4.0, 18.0, border_col);
                draw_rounded_rect_filled(&mut canvas, left, top, bw, bh, 16.0, bg_col);

                if obj.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false) {
                    draw_filled_circle(&mut canvas, left + bw * 0.5, top + 10.0, 5.0, [224, 62, 62, 255]);
                }

                let title = obj.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let body = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let combined = if !title.trim().is_empty() && !body.trim().is_empty() {
                    format!("{title}\n\n{body}")
                } else if !title.trim().is_empty() {
                    title.to_string()
                } else {
                    body.to_string()
                };
                let sticky_font = obj.get("fontFamily").and_then(|v| v.as_str()).unwrap_or("sans");
                let sticky_align = obj.get("align").and_then(|v| v.as_str()).unwrap_or("left");
                draw_gdi_text_box(
                    &mut canvas,
                    &combined,
                    sticky_font,
                    (bh * 0.14).clamp(16.0, 44.0) as i32,
                    sticky_font == "handwritten",
                    true,
                    ink_col,
                    sticky_align,
                    (left + 12.0) as i32,
                    (top + 16.0) as i32,
                    (bw - 24.0).max(20.0) as i32,
                    (bh - 28.0).max(20.0) as i32,
                );

                // Render sticky note doodle strokes ON TOP of text, skipping deleted/undone strokes!
                if let Some(doodles) = obj.get("doodleStrokes").and_then(|v| v.as_array()) {
                    for ds in doodles {
                        if ds.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
                            continue;
                        }
                        let dcol = parse_hex_color(
                            ds.get("color").and_then(|v| v.as_str()).unwrap_or("#141517"),
                            ink_col,
                        );
                        let drad = (ds.get("size").and_then(|v| v.as_f64()).unwrap_or(0.012) as f32 * bw * 0.5).max(1.2);
                        if let Some(pts) = ds.get("points").and_then(|v| v.as_array()) {
                            let mapped: Vec<(f32, f32)> = pts
                                .iter()
                                .filter_map(|p| {
                                    Some((
                                        left + 10.0 + p.get("x")?.as_f64()? as f32 * (bw - 20.0),
                                        top + 10.0 + p.get("y")?.as_f64()? as f32 * (bh - 20.0),
                                    ))
                                })
                                .collect();
                            if mapped.len() == 1 {
                                draw_filled_circle(&mut canvas, mapped[0].0, mapped[0].1, drad, dcol);
                            } else {
                                for pair in mapped.windows(2) {
                                    draw_capsule_segment(&mut canvas, pair[0].0, pair[0].1, pair[1].0, pair[1].1, drad, dcol);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    canvas
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_rgba(img: &RgbaImage, x: u32, y: u32) -> [u8; 4] {
        let off = ((y * img.width + x) * 4) as usize;
        [
            img.pixels[off],
            img.pixels[off + 1],
            img.pixels[off + 2],
            img.pixels[off + 3],
        ]
    }

    #[test]
    fn unwraps_server_surface_envelope_and_renders_canonical_crop_flip_sepia_ellipse_and_top_left_objects() {
        // 64x64 4-quadrant color photo:
        // Top-Left = RED (220, 30, 30), Top-Right = GREEN (30, 210, 40)
        // Bottom-Left = BLUE (30, 60, 230), Bottom-Right = YELLOW (230, 220, 40)
        let mut photo_px = vec![0u8; 64 * 64 * 4];
        for y in 0..64 {
            for x in 0..64 {
                let off = (y * 64 + x) * 4;
                let col = match (x < 32, y < 32) {
                    (true, true) => [220u8, 30, 30, 255],
                    (false, true) => [30, 210, 40, 255],
                    (true, false) => [30, 60, 230, 255],
                    (false, false) => [230, 220, 40, 255],
                };
                photo_px[off..off + 4].copy_from_slice(&col);
            }
        }
        let photo = RgbaImage {
            width: 64,
            height: 64,
            pixels: photo_px,
        };
        let badge_px = vec![20u8, 220, 220, 255].repeat(16 * 16);
        let badge = RgbaImage {
            width: 16,
            height: 16,
            pixels: badge_px,
        };
        let mut assets = HashMap::new();
        assets.insert("asset-bg-1".to_string(), photo);
        assets.insert("asset-badge-1".to_string(), badge);

        // R-01: Wrapped inside `{ "surface": ... }` EXACTLY as GET /api/delas/:id/surface returns!
        // R-02: Canonical crop { x: 0.0, y: 0.0, width: 0.5, height: 0.5, rotation: 0, flipX: false }
        // selects ONLY the Top-Left RED quadrant!
        let wrapped_crop_doc = json!({
            "surface": {
                "specVersion": 1,
                "delaId": "dela-test-crop",
                "seq": 3,
                "aspectRatio": "1:1",
                "target": "desktop_wallpaper",
                "background": {
                    "assetId": "asset-bg-1",
                    "crop": { "x": 0.0, "y": 0.0, "width": 0.5, "height": 0.5, "rotation": 0.0, "flipX": false },
                    "filter": { "preset": "none" },
                    "fillColor": "#000000"
                },
                "objects": [
                    {
                        "id": "sh-ellipse",
                        "type": "shape",
                        "shapeKind": "ellipse",
                        "color": "rgba(255, 255, 255, 1.0)",
                        "fillColor": "rgba(10, 240, 20, 1.0)",
                        "strokeWidth": 0.01,
                        "x": 0.6,
                        "y": 0.6,
                        "width": 0.3,
                        "height": 0.3,
                        "rotation": 0
                    },
                    {
                        "id": "img-tl",
                        "type": "image",
                        "assetId": "asset-badge-1",
                        "fit": "cover",
                        "x": 0.05,
                        "y": 0.05,
                        "width": 0.2,
                        "height": 0.2,
                        "rotation": 0
                    }
                ],
                "referencedAssetIds": ["asset-bg-1", "asset-badge-1"]
            }
        });

        let rendered = render_surface_document_to_rgba(&wrapped_crop_doc, &assets, 200, 200);
        // Center pixel MUST be RED from the cropped TL quadrant (NOT solid black from unwrapped failure!)
        let center_px = sample_rgba(&rendered, 100, 100);
        assert!(center_px[0] > 180 && center_px[1] < 60 && center_px[2] < 60, "expected red bg, got {:?}", center_px);

        // R-03: Top-left `image` object at (0.05..0.25, 0.05..0.25) -> pixel (30, 30) MUST be cyan badge!
        let img_px = sample_rgba(&rendered, 30, 30);
        assert!(img_px[1] > 180 && img_px[2] > 180 && img_px[0] < 60, "expected top-left cyan image, got {:?}", img_px);

        // R-03 & R-08: Ellipse at (0.6..0.9, 0.6..0.9) -> center (150, 150) is GREEN, bounding-box corner (121, 121) stays RED!
        let ell_center = sample_rgba(&rendered, 150, 150);
        let ell_corner = sample_rgba(&rendered, 121, 121);
        assert!(ell_center[1] > 200 && ell_center[0] < 50, "expected green ellipse center, got {:?}", ell_center);
        assert!(ell_corner[0] > 180 && ell_corner[1] < 60, "expected red outside ellipse corner, got {:?}", ell_corner);

        // R-02: flipX=true swaps full image horizontally so Top-Left becomes GREEN and Top-Right becomes RED!
        let flipped_doc = json!({
            "surface": {
                "specVersion": 1,
                "delaId": "dela-test-flip",
                "seq": 4,
                "aspectRatio": "1:1",
                "target": "desktop_wallpaper",
                "background": {
                    "assetId": "asset-bg-1",
                    "crop": { "x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0, "rotation": 0.0, "flipX": true },
                    "filter": { "preset": "none" },
                    "fillColor": "#000000"
                },
                "objects": []
            }
        });
        let flipped = render_surface_document_to_rgba(&flipped_doc, &assets, 200, 200);
        let tl_flipped = sample_rgba(&flipped, 40, 40);
        let tr_flipped = sample_rgba(&flipped, 160, 40);
        assert!(tl_flipped[1] > 170 && tl_flipped[0] < 60, "expected flipped TL green, got {:?}", tl_flipped);
        assert!(tr_flipped[0] > 180 && tr_flipped[1] < 60, "expected flipped TR red, got {:?}", tr_flipped);

        // R-04: Sepia preset transforms pure blue into warm brownish sepia (R > B)!
        let sepia_doc = json!({
            "surface": {
                "specVersion": 1,
                "delaId": "dela-test-sepia",
                "seq": 5,
                "aspectRatio": "1:1",
                "target": "desktop_wallpaper",
                "background": {
                    "assetId": "asset-bg-1",
                    "crop": { "x": 0.0, "y": 0.5, "width": 0.5, "height": 0.5, "rotation": 0.0, "flipX": false },
                    "filter": { "preset": "sepia" },
                    "fillColor": "#000000"
                },
                "objects": []
            }
        });
        let sepia_img = render_surface_document_to_rgba(&sepia_doc, &assets, 100, 100);
        let sepia_px = sample_rgba(&sepia_img, 50, 50);
        assert!(sepia_px[0] > sepia_px[2], "expected sepia warm R>B, got {:?}", sepia_px);

        // PNG encode & round-trip decode check
        let out_path = std::env::temp_dir().join(format!(
            "dela-surface-render-test-{}.png",
            std::process::id()
        ));
        encode_rgba_to_png(&rendered, &out_path).expect("encode PNG");
        let bytes = std::fs::read(&out_path).expect("read PNG");
        assert!(bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]));
        let decoded = decode_image_rgba(&bytes).expect("decode PNG via WIC/png");
        assert_eq!(decoded.width, 200);
        assert_eq!(decoded.height, 200);
        let _ = std::fs::remove_file(&out_path);

        // Self-Audit H7: Rec. 709 B&W blue luma MUST use 0.0722 (NOT 0.722 which blew out pure blue to ~184!)
        let bw_doc = json!({
            "surface": {
                "specVersion": 1,
                "delaId": "dela-test-bw",
                "seq": 6,
                "aspectRatio": "1:1",
                "target": "desktop_wallpaper",
                "background": {
                    "assetId": "asset-bg-1",
                    "crop": { "x": 0.0, "y": 0.5, "width": 0.5, "height": 0.5, "rotation": 0.0, "flipX": false },
                    "filter": { "preset": "bw" },
                    "fillColor": "#000000"
                },
                "objects": []
            }
        });
        let bw_img = render_surface_document_to_rgba(&bw_doc, &assets, 40, 40);
        let bw_px = sample_rgba(&bw_img, 20, 20);
        // Bottom-left quadrant is (30, 60, 230). Under Rec. 709 luma (0.2126R + 0.7152G + 0.0722B)
        // with contrast 1.08, exact expected grayscale is ~60 (the old 0.722*B bug blew it out to ~215!).
        assert!(
            bw_px[0] >= 55 && bw_px[0] <= 65 && bw_px[0] == bw_px[1] && bw_px[1] == bw_px[2],
            "Expected Rec. 709 luma (~60) for blue quadrant in B&W, got {:?}",
            bw_px
        );

        // Self-Audit H7: PNG dimension bomb (>12000x12000) MUST be rejected before allocation in decode_via_png_crate
        let mut bomb = bytes.clone();
        // Patch PNG IHDR width/height bytes (offsets 16..24) to 20000 x 20000 with valid IHDR CRC
        bomb[16..20].copy_from_slice(&20000u32.to_be_bytes());
        bomb[20..24].copy_from_slice(&20000u32.to_be_bytes());
        let err = decode_via_png_crate(&bomb).expect_err("oversized PNG must be rejected");
        assert!(
            err.contains("Unsupported PNG dimensions") || err.contains("PNG decode failed"),
            "Unexpected error for oversized PNG: {err}"
        );
    }
}
