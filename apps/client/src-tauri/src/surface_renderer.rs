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
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG output buffer size unavailable".to_string())?;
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
        "vivid" => {
            out.contrast = 1.12;
            out.saturation = 1.38;
        }
        "warm" => {
            out.warmth = 0.25;
            out.saturation = 1.1;
        }
        "cool" => {
            out.warmth = -0.25;
            out.contrast = 1.06;
        }
        "bw" | "mono" => {
            out.saturation = 0.0;
            out.contrast = 1.14;
        }
        "vintage" => {
            out.sepia = 0.42;
            out.contrast = 0.94;
            out.warmth = 0.15;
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
    let mut r = px[0] * f.brightness;
    let mut g = px[1] * f.brightness;
    let mut b = px[2] * f.brightness;

    // Contrast around 128
    r = (r - 128.0) * f.contrast + 128.0;
    g = (g - 128.0) * f.contrast + 128.0;
    b = (b - 128.0) * f.contrast + 128.0;

    // Saturation
    let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = luma + (r - luma) * f.saturation;
    g = luma + (g - luma) * f.saturation;
    b = luma + (b - luma) * f.saturation;

    // Warmth
    if f.warmth.abs() > 0.001 {
        r += f.warmth * 26.0;
        b -= f.warmth * 26.0;
    }

    // Sepia blend
    if f.sepia > 0.001 {
        let sr = r * 0.393 + g * 0.769 + b * 0.189;
        let sg = r * 0.349 + g * 0.686 + b * 0.168;
        let sb = r * 0.272 + g * 0.534 + b * 0.131;
        r = r * (1.0 - f.sepia) + sr * f.sepia;
        g = g * (1.0 - f.sepia) + sg * f.sepia;
        b = b * (1.0 - f.sepia) + sb * f.sepia;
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

fn draw_background_photo(
    canvas: &mut RgbaImage,
    photo: &RgbaImage,
    crop: Option<&Value>,
    filter: &FilterParams,
) {
    let warped = if filter.fisheye > 0.005 {
        Some(apply_fisheye_rgba(photo, filter.fisheye))
    } else {
        None
    };
    let src = warped.as_ref().unwrap_or(photo);

    let scale = crop
        .and_then(|c| c.get("scale"))
        .and_then(|v| v.as_f64())
        .unwrap_or(1.0)
        .clamp(0.25, 6.0) as f32;
    let offset_x = crop
        .and_then(|c| c.get("offsetX"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as f32;
    let offset_y = crop
        .and_then(|c| c.get("offsetY"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as f32;
    let rot_deg = crop
        .and_then(|c| c.get("rotation"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as f32;
    let flip_x = crop
        .and_then(|c| c.get("flipX"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let cw = canvas.width as f32;
    let ch = canvas.height as f32;
    let sw = src.width as f32;
    let sh = src.height as f32;

    // Cover-fit scaling matching Studio & Android wallpaper rendering
    let base_scale = (cw / sw).max(ch / sh) * scale;
    let inv_scale = 1.0 / base_scale.max(1e-5);
    let rad = (-rot_deg).to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let dst_cx = cw * 0.5 + offset_x * cw;
    let dst_cy = ch * 0.5 + offset_y * ch;
    let src_cx = sw * 0.5;
    let src_cy = sh * 0.5;

    for y in 0..canvas.height {
        let dy = y as f32 - dst_cy;
        for x in 0..canvas.width {
            let dx = x as f32 - dst_cx;
            let mut rx = (dx * cos_r - dy * sin_r) * inv_scale;
            let ry = (dx * sin_r + dy * cos_r) * inv_scale;
            if flip_x {
                rx = -rx;
            }
            let sx = src_cx + rx;
            let sy = src_cy + ry;
            if sx >= 0.0 && sy >= 0.0 && sx < sw && sy < sh {
                let sampled = src.sample_bilinear(sx, sy);
                let filtered = apply_color_filter(sampled, filter);
                canvas.blend_pixel(
                    x as i32,
                    y as i32,
                    filtered[0],
                    filtered[1],
                    filtered[2],
                    filtered[3],
                );
            }
        }
    }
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

fn draw_image_object(
    canvas: &mut RgbaImage,
    photo: &RgbaImage,
    obj: &Value,
) {
    let cx = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * canvas.width as f32;
    let cy = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * canvas.height as f32;
    let w = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.35) as f32 * canvas.width as f32;
    let h = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.35) as f32 * canvas.height as f32;
    let opacity = obj.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.0, 1.0) as f32;
    let rot_deg = obj.get("rotation").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
    let filter = parse_filter(obj.get("filter"));

    let warped = if filter.fisheye > 0.005 {
        Some(apply_fisheye_rgba(photo, filter.fisheye))
    } else {
        None
    };
    let src = warped.as_ref().unwrap_or(photo);

    let rad = (-rot_deg).to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    let bound = (w.hypot(h) * 0.55).ceil() as i32;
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
                let u = (lx / w + 0.5) * (src.width.saturating_sub(1) as f32);
                let v = (ly / h + 0.5) * (src.height.saturating_sub(1) as f32);
                let sampled = src.sample_bilinear(u, v);
                let filtered = apply_color_filter(sampled, &filter);
                let a = (filtered[3] as f32 * opacity) as u8;
                canvas.blend_pixel(x, y, filtered[0], filtered[1], filtered[2], a);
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

/// Renders a canonical `SurfaceRenderDocument` JSON into a monitor-sized RGBA image.
pub fn render_surface_document_to_rgba(
    doc: &Value,
    assets: &HashMap<String, RgbaImage>,
    width: u32,
    height: u32,
) -> RgbaImage {
    let bg = doc.get("background");
    let fill_hex = bg
        .and_then(|b| b.get("fillColor"))
        .and_then(|v| v.as_str())
        .unwrap_or("#000000");
    let fill_rgba = parse_hex_color(fill_hex, [0, 0, 0, 255]);
    let mut canvas = RgbaImage::filled(width, height, fill_rgba);

    // 1. Background photograph (with crop, rotation, flipX, filters, and optical Fisheye)
    if let Some(bg_asset_id) = bg
        .and_then(|b| b.get("assetId"))
        .and_then(|v| v.as_str())
    {
        if let Some(photo) = assets.get(bg_asset_id) {
            let filter = parse_filter(bg.and_then(|b| b.get("filter")));
            draw_background_photo(&mut canvas, photo, bg.and_then(|b| b.get("crop")), &filter);
        }
    }

    // 2. Objects in canonical z-order
    let min_dim = width.min(height) as f32;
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
                        draw_image_object(&mut canvas, img, obj);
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
                let eff_opacity = if brush == "highlighter" {
                    (opacity * 0.45).min(0.55)
                } else {
                    opacity
                };
                color[3] = (color[3] as f32 * eff_opacity) as u8;
                let size_norm = obj.get("size").and_then(|v| v.as_f64()).unwrap_or(0.012) as f32;
                let radius = (size_norm * min_dim * 0.5).max(1.5);
                let off_x = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                let off_y = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;

                if let Some(pts) = obj.get("points").and_then(|v| v.as_array()) {
                    let mapped: Vec<(f32, f32)> = pts
                        .iter()
                        .filter_map(|p| {
                            let x = p.get("x")?.as_f64()? as f32;
                            let y = p.get("y")?.as_f64()? as f32;
                            Some(((x + off_x) * width as f32, (y + off_y) * height as f32))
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
                    }
                }
            }
            "shape" => {
                let shape_kind = obj
                    .get("shapeKind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("rectangle");
                let stroke_color = parse_hex_color(
                    obj.get("color").and_then(|v| v.as_str()).unwrap_or("#ffffff"),
                    [255, 255, 255, 255],
                );
                let fill_color = obj
                    .get("fillColor")
                    .and_then(|v| v.as_str())
                    .map(|h| parse_hex_color(h, [0, 0, 0, 0]));
                let sw = obj
                    .get("strokeWidth")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.008) as f32
                    * min_dim
                    * 0.5;
                let x = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * width as f32;
                let y = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32 * height as f32;
                let w = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.2) as f32 * width as f32;
                let h = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.2) as f32 * height as f32;

                match shape_kind {
                    "line" | "arrow" => {
                        let x2 = x + w;
                        let y2 = y + h;
                        draw_capsule_segment(&mut canvas, x, y, x2, y2, sw.max(2.0), stroke_color);
                        if shape_kind == "arrow" {
                            let angle = (y2 - y).atan2(x2 - x);
                            let head_len = (sw * 6.0).clamp(16.0, 56.0);
                            for delta in [-0.45f32, 0.45f32] {
                                let hx = x2 - head_len * (angle + delta).cos();
                                let hy = y2 - head_len * (angle + delta).sin();
                                draw_capsule_segment(
                                    &mut canvas,
                                    x2,
                                    y2,
                                    hx,
                                    hy,
                                    sw.max(2.0),
                                    stroke_color,
                                );
                            }
                        }
                    }
                    "circle" => {
                        let left = x.min(x + w);
                        let top = y.min(y + h);
                        let rw = w.abs();
                        let rh = h.abs();
                        let cx = left + rw * 0.5;
                        let cy = top + rh * 0.5;
                        let r = rw.min(rh) * 0.5;
                        if let Some(fc) = fill_color {
                            draw_filled_circle(&mut canvas, cx, cy, r, fc);
                        }
                        let steps = 72;
                        for i in 0..steps {
                            let a0 = (i as f32) * std::f32::consts::TAU / (steps as f32);
                            let a1 = ((i + 1) as f32) * std::f32::consts::TAU / (steps as f32);
                            draw_capsule_segment(
                                &mut canvas,
                                cx + rw * 0.5 * a0.cos(),
                                cy + rh * 0.5 * a0.sin(),
                                cx + rw * 0.5 * a1.cos(),
                                cy + rh * 0.5 * a1.sin(),
                                sw.max(2.0),
                                stroke_color,
                            );
                        }
                    }
                    _ => {
                        let left = x.min(x + w);
                        let top = y.min(y + h);
                        let rw = w.abs();
                        let rh = h.abs();
                        if let Some(fc) = fill_color {
                            draw_rounded_rect_filled(&mut canvas, left, top, rw, rh, 6.0, fc);
                        }
                        let r = sw.max(2.0);
                        draw_capsule_segment(&mut canvas, left, top, left + rw, top, r, stroke_color);
                        draw_capsule_segment(
                            &mut canvas,
                            left + rw,
                            top,
                            left + rw,
                            top + rh,
                            r,
                            stroke_color,
                        );
                        draw_capsule_segment(
                            &mut canvas,
                            left + rw,
                            top + rh,
                            left,
                            top + rh,
                            r,
                            stroke_color,
                        );
                        draw_capsule_segment(&mut canvas, left, top + rh, left, top, r, stroke_color);
                    }
                }
            }
            "text" => {
                let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
                if content.trim().is_empty() {
                    continue;
                }
                let x = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * width as f32;
                let y = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.45) as f32 * height as f32;
                let scale = obj.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
                let font_size =
                    obj.get("fontSize").and_then(|v| v.as_f64()).unwrap_or(0.068) as f32;
                let font_px = (font_size * min_dim * scale).clamp(16.0, 220.0);
                let font_family = obj
                    .get("fontFamily")
                    .and_then(|v| v.as_str())
                    .unwrap_or("sans");
                let align = obj.get("align").and_then(|v| v.as_str()).unwrap_or("center");
                let fg = parse_hex_color(
                    obj.get("color").and_then(|v| v.as_str()).unwrap_or("#ffffff"),
                    [255, 255, 255, 255],
                );
                let line_count = content.lines().count().max(1) as f32;
                let est_chars = content
                    .lines()
                    .map(|l| l.chars().count())
                    .max()
                    .unwrap_or(1)
                    .max(1) as f32;
                let box_w = (est_chars * font_px * 0.68 + font_px * 1.4)
                    .clamp(font_px * 2.5, width as f32 * 0.9);
                let box_h = (line_count * font_px * 1.35 + font_px * 0.7)
                    .clamp(font_px * 1.6, height as f32 * 0.8);
                let left = (x - box_w * 0.5).clamp(8.0, (width as f32 - box_w - 8.0).max(8.0));
                let top = (y - box_h * 0.5).clamp(8.0, (height as f32 - box_h - 8.0).max(8.0));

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
                    font_family == "sans",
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
                let x = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * width as f32;
                let y = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * height as f32;
                let scale = obj.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
                let size_norm = obj.get("size").and_then(|v| v.as_f64()).unwrap_or(0.11) as f32;
                let px = (size_norm * min_dim * scale).clamp(24.0, 260.0);

                let (label, pill_bg) = if let Some(slug) = raw_val.strip_prefix("sticker:") {
                    let text = match slug {
                        "gm" => "GOOD MORNING",
                        "gn" => "GOOD NIGHT",
                        "love" => "MISS YOU",
                        "coffee" => "COFFEE TIME",
                        "vibes" => "GOOD VIBES",
                        _ => slug,
                    };
                    (text, Some([20u8, 21, 23, 235]))
                } else {
                    (raw_val, None)
                };

                let box_w = if pill_bg.is_some() {
                    (label.len() as f32 * px * 0.42 + px).clamp(px * 2.0, width as f32 * 0.85)
                } else {
                    px * 1.6
                };
                let box_h = px * 1.4;
                let left = (x - box_w * 0.5).clamp(4.0, (width as f32 - box_w - 4.0).max(4.0));
                let top = (y - box_h * 0.5).clamp(4.0, (height as f32 - box_h - 4.0).max(4.0));
                if let Some(bg_col) = pill_bg {
                    draw_rounded_rect_filled(&mut canvas, left, top, box_w, box_h, box_h * 0.4, bg_col);
                }
                draw_gdi_text_box(
                    &mut canvas,
                    label,
                    if pill_bg.is_some() { "sans" } else { "emoji" },
                    if pill_bg.is_some() {
                        (px * 0.48) as i32
                    } else {
                        px as i32
                    },
                    false,
                    true,
                    [255, 255, 255, 255],
                    "center",
                    left as i32,
                    top as i32,
                    box_w as i32,
                    box_h as i32,
                );
            }
            "sticky_note" => {
                let cx = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * width as f32;
                let cy = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.5) as f32 * height as f32;
                let bw = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.32) as f32 * width as f32;
                let bh = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.24) as f32 * height as f32;
                let theme = obj
                    .get("colorTheme")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cream");
                let (bg_col, border_col, ink_col) = sticky_theme_colors(theme);
                let left = cx - bw * 0.5;
                let top = cy - bh * 0.5;
                draw_rounded_rect_filled(&mut canvas, left - 2.0, top - 2.0, bw + 4.0, bh + 4.0, 18.0, border_col);
                draw_rounded_rect_filled(&mut canvas, left, top, bw, bh, 16.0, bg_col);

                let title = obj.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let body = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let combined = if !title.trim().is_empty() && !body.trim().is_empty() {
                    format!("{title}\n\n{body}")
                } else if !title.trim().is_empty() {
                    title.to_string()
                } else {
                    body.to_string()
                };
                draw_gdi_text_box(
                    &mut canvas,
                    &combined,
                    "sans",
                    (bh * 0.14).clamp(16.0, 44.0) as i32,
                    false,
                    false,
                    ink_col,
                    "left",
                    (left + 12.0) as i32,
                    (top + 12.0) as i32,
                    (bw - 24.0).max(20.0) as i32,
                    (bh - 24.0).max(20.0) as i32,
                );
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

    #[test]
    fn renders_surface_document_with_photo_fisheye_stroke_and_text_to_valid_png() {
        // Synthesize a 64x64 two-tone test photo
        let mut photo_px = vec![0u8; 64 * 64 * 4];
        for y in 0..64 {
            for x in 0..64 {
                let off = (y * 64 + x) * 4;
                photo_px[off] = if x < 32 { 40 } else { 220 };
                photo_px[off + 1] = if y < 32 { 120 } else { 80 };
                photo_px[off + 2] = 200;
                photo_px[off + 3] = 255;
            }
        }
        let photo = RgbaImage {
            width: 64,
            height: 64,
            pixels: photo_px,
        };
        let mut assets = HashMap::new();
        assets.insert("asset-bg-1".to_string(), photo);

        let doc = json!({
            "specVersion": 1,
            "paneId": "pane-test-1",
            "seq": 3,
            "aspectRatio": "16:9",
            "target": "desktop_wallpaper",
            "background": {
                "assetId": "asset-bg-1",
                "crop": { "scale": 1.0, "offsetX": 0.0, "offsetY": 0.0, "rotation": 0.0, "flipX": false },
                "filter": { "preset": "fisheye", "fisheye": 0.65 },
                "fillColor": "#000000"
            },
            "objects": [
                {
                    "id": "s1",
                    "type": "stroke",
                    "color": "#ff3b30",
                    "size": 0.04,
                    "opacity": 1.0,
                    "brush": "pen",
                    "points": [{"x": 0.1, "y": 0.2}, {"x": 0.9, "y": 0.8}]
                },
                {
                    "id": "t1",
                    "type": "text",
                    "content": "Hello Windows!",
                    "color": "#ffffff",
                    "backgroundColor": "#141517",
                    "fontFamily": "sans",
                    "fontSize": 0.08,
                    "align": "center",
                    "x": 0.5,
                    "y": 0.5,
                    "scale": 1.0
                }
            ],
            "referencedAssetIds": ["asset-bg-1"]
        });

        let rendered = render_surface_document_to_rgba(&doc, &assets, 320, 180);
        assert_eq!(rendered.width, 320);
        assert_eq!(rendered.height, 180);

        let out_path = std::env::temp_dir().join(format!(
            "pane-surface-render-test-{}.png",
            std::process::id()
        ));
        encode_rgba_to_png(&rendered, &out_path).expect("encode PNG");
        let bytes = std::fs::read(&out_path).expect("read PNG");
        assert!(bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]));

        let decoded = decode_image_rgba(&bytes).expect("decode PNG via WIC/png");
        assert_eq!(decoded.width, 320);
        assert_eq!(decoded.height, 180);
        let _ = std::fs::remove_file(&out_path);
    }
}
